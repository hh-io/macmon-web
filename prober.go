package main

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"math"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	// 单次探测只看一次 connect 会把偶发抖动当成网络变差，所以每轮连测几次取中位数。
	probeCount   = 5
	probeGap     = 200 * time.Millisecond
	probeTimeout = 2 * time.Second
	// netstat / scutil / ipconfig 偶尔会卡在 configd 上（网络切换、睡眠唤醒时），不设上限整个探测循环就停了。
	linkTimeout = 2 * time.Second
	// 每轮最坏耗时 = 找网卡 + 解析 + count*(timeout+gap)，间隔不能比它短，否则轮次会重叠。
	minProbeInterval = 15 * time.Second
	compactEvery     = 24 * time.Hour
)

// 两种模式对应两种"真实延迟"：
//   - direct：socket 绑定物理网卡绕过 TUN 代理，测宽带线路本身的 TCP 握手 RTT。
//     TUN 代理会在本地直接完成握手，不绑网卡测到的只是本机到代理进程的耗时。
//   - tls：照常走系统路由（经过代理），计时到 TLS 握手完成，反映实际上网体验，含代理节点耗时。
const (
	modeDirect = "direct"
	modeTLS    = "tls"
)

type probeTarget struct {
	ID   string // [tls:]host:port，作为历史数据的键：改显示名不丢历史，换模式则是另一条曲线
	Name string
	Mode string
	Host string
	Port string
}

// probeResult 中 P50/Min/Max 单位为毫秒；全部失败时为 nil，前端据此断开曲线而不是画 0。
type probeResult struct {
	P50  *float64 `json:"p50"`
	Min  *float64 `json:"min"`
	Max  *float64 `json:"max"`
	Lost int      `json:"lost"`
	N    int      `json:"n"`
}

// probeCycle 是一轮探测：所有目标共用同一个时间戳，图表才能共享 x 轴。
type probeCycle struct {
	T int64                  `json:"t"`
	R map[string]probeResult `json:"r"`
}

// probeHistory 按列存放保留期内的历史：t 是共享的时间轴，每个目标一列、与 t 等长。
// 不存 []probeCycle：每轮一个 map 加六个 *float64 约 650 B，30 天要 28 MB 常驻堆，列式不到十分之一。
// 已从配置里删掉的目标也留着列，compact 照样写回，改回原配置还能看到这段历史。
type probeHistory struct {
	t    []int64
	cols map[string]*probeColumn
}

// probeColumn 里 NaN 对应 JSON 的 null（该轮全部失败）；has 为 false 表示这一轮没有该目标（后加的、已删的），其余字段无意义。
type probeColumn struct {
	p50, min, max []float64
	lost, n       []uint8
	has           []bool
	// has 为 true 的个数：裁剪到 0 说明该目标已整段过期，删掉整列，否则删掉的目标会留下一列全空的切片。
	count int
}

// insert 按时间插入，同一时间戳排在已有数据之后：加载时文件里乱序的行（时钟回拨）也靠它保持稳定的时间顺序。
func (h *probeHistory) insert(c probeCycle) {
	i, _ := slices.BinarySearchFunc(h.t, c.T, func(e, t int64) int {
		if e <= t {
			return -1
		}
		return 1
	})
	if h.cols == nil {
		h.cols = map[string]*probeColumn{}
	}
	for id := range c.R {
		if h.cols[id] == nil {
			n := len(h.t)
			h.cols[id] = &probeColumn{
				p50: make([]float64, n), min: make([]float64, n), max: make([]float64, n),
				lost: make([]uint8, n), n: make([]uint8, n), has: make([]bool, n),
			}
		}
	}
	h.t = slices.Insert(h.t, i, c.T)
	for id, col := range h.cols {
		r, ok := c.R[id]
		var p50, lo, hi float64
		if ok {
			p50, lo, hi = nanIfNil(r.P50), nanIfNil(r.Min), nanIfNil(r.Max)
			col.count++
		}
		col.p50 = slices.Insert(col.p50, i, p50)
		col.min = slices.Insert(col.min, i, lo)
		col.max = slices.Insert(col.max, i, hi)
		col.lost = slices.Insert(col.lost, i, uint8(r.Lost))
		col.n = slices.Insert(col.n, i, uint8(r.N))
		col.has = slices.Insert(col.has, i, ok)
	}
}

// prune 删掉 cutoff 之前的数据。切片原地前移、容量不变，稳态下每轮追加不会再分配。
func (h *probeHistory) prune(cutoff int64) {
	i := sort.Search(len(h.t), func(i int) bool { return h.t[i] >= cutoff })
	if i == 0 {
		return
	}
	h.t = slices.Delete(h.t, 0, i)
	for id, col := range h.cols {
		for _, ok := range col.has[:i] {
			if ok {
				col.count--
			}
		}
		if col.count == 0 {
			delete(h.cols, id)
			continue
		}
		col.p50 = slices.Delete(col.p50, 0, i)
		col.min = slices.Delete(col.min, 0, i)
		col.max = slices.Delete(col.max, 0, i)
		col.lost = slices.Delete(col.lost, 0, i)
		col.n = slices.Delete(col.n, 0, i)
		col.has = slices.Delete(col.has, 0, i)
	}
}

// cycle 把第 i 行还原成落盘格式；只在 compact 时用，平时不为每行分配 map。
func (h *probeHistory) cycle(i int) probeCycle {
	c := probeCycle{T: h.t[i], R: make(map[string]probeResult, len(h.cols))}
	for id, col := range h.cols {
		if col.has[i] {
			c.R[id] = probeResult{
				P50: floatPtr(col.p50[i]), Min: floatPtr(col.min[i]), Max: floatPtr(col.max[i]),
				Lost: int(col.lost[i]), N: int(col.n[i]),
			}
		}
	}
	return c
}

// view 返回 [lo, hi) 的子切片视图，nil 列（窗口内没有这个目标）原样返回 nil。
func (col *probeColumn) view(lo, hi int) *probeColumn {
	if col == nil {
		return nil
	}
	return &probeColumn{
		p50: col.p50[lo:hi], min: col.min[lo:hi], max: col.max[lo:hi],
		lost: col.lost[lo:hi], n: col.n[lo:hi], has: col.has[lo:hi],
	}
}

func (col *probeColumn) ok(i int) bool { return col != nil && col.has[i] }

// fitsColumns 检查计数能否放进 uint8：正常每轮只有 probeCount 次，超出范围只可能是文件被改坏了。
func fitsColumns(c probeCycle) bool {
	for _, r := range c.R {
		if r.Lost < 0 || r.Lost > math.MaxUint8 || r.N < 0 || r.N > math.MaxUint8 {
			return false
		}
	}
	return true
}

func nanIfNil(v *float64) float64 {
	if v == nil {
		return math.NaN()
	}
	return *v
}

func floatPtr(v float64) *float64 {
	if math.IsNaN(v) {
		return nil
	}
	return &v
}

// probeMeta 只存内存里的最新运行态（不落盘）：用来排查域名是否切换了入口 IP，以及看清图上丢包对应的具体错误。
type probeMeta struct {
	ip string
	// pool 是上一轮解析出的全部候选地址：多 A 记录的域名每次返回的顺序常会轮换，
	// 新选中的 IP 仍在上一轮候选里就不算切换入口，免得每轮记一条日志。
	pool      []netip.Addr
	lastErr   string
	lastErrAt int64
}

// Prober 在后台定时对目标做 TCP connect 计时，不依赖页面是否打开，历史以 JSON Lines 追加落盘。
type Prober struct {
	targets  []probeTarget
	interval time.Duration
	keep     time.Duration
	path     string

	mu        sync.Mutex
	hist      probeHistory
	file      *os.File
	physIface string
	physErr   string
	meta      map[string]probeMeta

	// 以下只在 Run 协程里读写。物理链路和目标的状态每轮都会更新，只在变化时记日志，免得每分钟刷一条。
	lastLink string
	down     map[string]bool
}

// parseProbeTargets 解析 "[tls:][名称=]host:port,..."。
func parseProbeTargets(spec string) ([]probeTarget, error) {
	var out []probeTarget
	seen := map[string]bool{}
	for _, item := range strings.Split(spec, ",") {
		item = strings.TrimSpace(item)
		if item == "" {
			continue
		}
		mode := modeDirect
		rest := item
		if r, ok := strings.CutPrefix(item, "tls:"); ok {
			mode, rest = modeTLS, r
		}
		name, addr, hasName := strings.Cut(rest, "=")
		if !hasName {
			addr = name
		}
		name, addr = strings.TrimSpace(name), strings.TrimSpace(addr)
		host, port, err := net.SplitHostPort(addr)
		if err != nil || host == "" || port == "" {
			return nil, fmt.Errorf("invalid probe target %q: want [tls:][name=]host:port", item)
		}
		// direct 只能绑 IPv4 网卡（IP_BOUND_IF），IPv6 字面量会每轮 100% 丢包且只有 Debug 日志，不如启动时就报错。
		if a, err := netip.ParseAddr(host); err == nil && mode == modeDirect && !a.Unmap().Is4() {
			return nil, fmt.Errorf("invalid probe target %q: direct mode is IPv4 only, use tls: for IPv6", item)
		}
		id := net.JoinHostPort(host, port)
		if mode == modeTLS {
			id = "tls:" + id
		}
		if seen[id] {
			return nil, fmt.Errorf("duplicate probe target %q", id)
		}
		seen[id] = true
		if name == "" {
			name = id
		}
		out = append(out, probeTarget{ID: id, Name: name, Mode: mode, Host: host, Port: port})
	}
	if len(out) == 0 {
		return nil, errors.New("no probe targets")
	}
	return out, nil
}

func NewProber(targets []probeTarget, interval, keep time.Duration, path string) (*Prober, error) {
	if interval < minProbeInterval {
		return nil, fmt.Errorf("probe interval %s is shorter than %s", interval, minProbeInterval)
	}
	if keep < interval {
		return nil, fmt.Errorf("probe keep %s is shorter than probe interval %s", keep, interval)
	}
	return &Prober{
		targets:  targets,
		interval: interval,
		keep:     keep,
		path:     path,
		meta:     map[string]probeMeta{},
		down:     map[string]bool{},
	}, nil
}

// Run 阻塞直到 ctx 结束。落盘失败只记日志并退化为纯内存，不影响探测本身。
func (p *Prober) Run(ctx context.Context) {
	// 读历史失败时不能 compact：内存里是空的，compact 会用空文件把磁盘上的完整历史替换掉。
	if err := p.load(); err != nil {
		slog.Warn("load probe history, starting empty and appending without compaction", "path", p.path, "err", err)
		p.openAppend()
	} else if err := p.compact(); err != nil {
		// 目录暂时不可写时文件本身可能仍可追加，别等到 24h 后下次 compact 才恢复落盘。
		slog.Warn("compact probe history, appending to existing file", "path", p.path, "err", err)
		p.openAppend()
	}
	defer p.closeFile()
	slog.Info("prober started", "targets", len(p.targets), "interval", p.interval, "keep", p.keep, "path", p.path)

	tick := time.NewTicker(p.interval)
	defer tick.Stop()
	lastCompact := time.Now()
	for {
		c := p.probeAll(ctx)
		// 退出时被打断的这一轮全是失败，记下来会在每次重启处留一个假的丢包点。
		if ctx.Err() != nil {
			return
		}
		p.record(c)
		if time.Since(lastCompact) >= compactEvery {
			lastCompact = time.Now()
			if err := p.compact(); err != nil {
				slog.Warn("compact probe history", "err", err)
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

func (p *Prober) probeAll(ctx context.Context) probeCycle {
	var link *physLink
	var linkErr error
	if slices.ContainsFunc(p.targets, func(t probeTarget) bool { return t.Mode == modeDirect }) {
		// 每轮重新查：Wi-Fi 和有线切换、换网络后物理网卡和 DNS 都会变。
		lctx, cancel := context.WithTimeout(ctx, linkTimeout)
		link, linkErr = findPhysLink(lctx)
		cancel()
		var msg string
		if linkErr != nil {
			msg = "err:" + linkErr.Error()
		} else {
			msg = link.name + "/" + link.dns
			if link.rankErr != nil {
				msg += "/rank:" + link.rankErr.Error()
			}
		}
		if msg != p.lastLink {
			switch {
			case linkErr != nil:
				slog.Warn("direct probes disabled: no physical link", "err", linkErr)
			case link.rankErr != nil:
				slog.Warn("direct probes use physical link in route-table order", "iface", link.name, "dns", link.dns, "err", link.rankErr)
			default:
				slog.Info("direct probes use physical link", "iface", link.name, "dns", link.dns)
			}
			p.lastLink = msg
		}
		p.mu.Lock()
		if link != nil {
			p.physIface, p.physErr = link.name, ""
		} else {
			p.physIface = ""
			if linkErr != nil {
				p.physErr = linkErr.Error()
			}
		}
		p.mu.Unlock()
	}

	c := probeCycle{T: time.Now().Unix(), R: make(map[string]probeResult, len(p.targets))}
	ips := make(map[string][]netip.Addr, len(p.targets))
	errs := make(map[string]error, len(p.targets))
	var mu sync.Mutex
	var wg sync.WaitGroup
	for _, t := range p.targets {
		wg.Add(1)
		go func() {
			defer wg.Done()
			var r probeResult
			var ip []netip.Addr
			var err error
			if t.Mode == modeDirect && link == nil {
				r, err = probeResult{Lost: probeCount, N: probeCount}, linkErr
			} else {
				r, ip, err = probeOne(ctx, t, link)
			}
			mu.Lock()
			c.R[t.ID] = r
			ips[t.ID] = ip
			errs[t.ID] = err
			mu.Unlock()
		}()
	}
	wg.Wait()
	if ctx.Err() == nil {
		for _, ch := range p.updateMeta(c.T, ips, errs) {
			if ch.prev == "" {
				slog.Info("probe target resolved", "target", ch.id, "ip", ch.curr)
			} else {
				slog.Info("probe target ip changed", "target", ch.id, "from", ch.prev, "to", ch.curr)
			}
		}
		p.logTransitions(c, errs)
	}
	return c
}

type ipChange struct {
	id, prev, curr string
}

// updateMeta 更新内存中的最新解析 IP 与最近失败原因，返回需要记日志的入口 IP 变化（首次解析，或新 IP 不在上一轮候选里）。
// ips 里每个目标的第一个地址是本轮实际探测的 IP，其余是同一次解析的其他候选。
func (p *Prober) updateMeta(ts int64, ips map[string][]netip.Addr, errs map[string]error) []ipChange {
	var changes []ipChange
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, t := range p.targets {
		m := p.meta[t.ID]
		if pool := ips[t.ID]; len(pool) > 0 && !isIPHost(t.Host) {
			ip := pool[0].String()
			if m.ip == "" || !slices.Contains(m.pool, pool[0]) {
				changes = append(changes, ipChange{id: t.ID, prev: m.ip, curr: ip})
			}
			m.ip, m.pool = ip, pool
		}
		if err := errs[t.ID]; err != nil {
			m.lastErr = err.Error()
			m.lastErrAt = ts
		}
		p.meta[t.ID] = m
	}
	return changes
}

func isIPHost(host string) bool {
	_, err := netip.ParseAddr(host)
	return err == nil
}

// logTransitions 只在目标"全部失败"和"恢复"之间切换时记日志：图上只看得到丢包，看不到原因。
func (p *Prober) logTransitions(c probeCycle, errs map[string]error) {
	for _, t := range p.targets {
		down := c.R[t.ID].Lost == probeCount
		if down == p.down[t.ID] {
			continue
		}
		p.down[t.ID] = down
		if down {
			slog.Warn("probe target unreachable", "target", t.ID, "err", errs[t.ID])
		} else {
			slog.Info("probe target recovered", "target", t.ID)
		}
	}
}

// probeOne 的 error 是最后一次失败的原因，供日志与界面悬停提示使用；结果里的丢包数才是数据。
// 返回的地址列表第一个是实际探测的 IP，其余是同一次解析的其他候选。
func probeOne(ctx context.Context, t probeTarget, link *physLink) (probeResult, []netip.Addr, error) {
	r := probeResult{N: probeCount}
	// 每轮先解析一次再连 IP：否则 DNS 耗时会混进延迟里，而且每次连接都可能落到不同的 IP。
	var ip []netip.Addr
	var err error
	if t.Mode == modeDirect {
		ip, err = resolve(ctx, link.resolver(), "ip4", t.Host)
	} else {
		ip, err = resolve(ctx, net.DefaultResolver, "ip", t.Host)
	}
	if err != nil {
		r.Lost = probeCount
		return r, nil, fmt.Errorf("resolve: %w", err)
	}
	dst := net.JoinHostPort(ip[0].String(), t.Port)
	var rtts []float64
	var lastErr error
	for i := range probeCount {
		if i > 0 {
			select {
			case <-ctx.Done():
				r.Lost += probeCount - i
				return finish(r, rtts), ip, ctx.Err()
			case <-time.After(probeGap):
			}
		}
		var rtt time.Duration
		if t.Mode == modeDirect {
			rtt, err = dialOnce(ctx, link.dialer(), dst)
		} else {
			rtt, err = tlsOnce(ctx, dst, t.Host)
		}
		if err != nil {
			lastErr = err
			r.Lost++
			continue
		}
		rtts = append(rtts, float64(rtt.Microseconds())/1000)
	}
	return finish(r, rtts), ip, lastErr
}

func dialOnce(ctx context.Context, d *net.Dialer, dst string) (time.Duration, error) {
	start := time.Now()
	conn, err := d.DialContext(ctx, "tcp4", dst)
	if err != nil {
		return 0, err
	}
	rtt := time.Since(start)
	// 握手已完成，关闭连接偶发出错不应把这次成功的探测算成丢包。
	if err := conn.Close(); err != nil {
		slog.Debug("close probe conn", "dst", dst, "err", err)
	}
	return rtt, nil
}

func tlsOnce(ctx context.Context, dst, serverName string) (time.Duration, error) {
	ctx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	d := tls.Dialer{Config: &tls.Config{
		ServerName: serverName,
		// 只计时握手、不传任何数据，证书是否可信与延迟无关；校验反而会让 IP 目标或自签证书全算丢包。
		InsecureSkipVerify: true,
		// 不设 ClientSessionCache：每次都完整握手，避免会话复用让后几次明显偏快。
	}}
	start := time.Now()
	conn, err := d.DialContext(ctx, "tcp", dst)
	if err != nil {
		return 0, err
	}
	rtt := time.Since(start)
	// 握手已完成，关闭连接偶发出错不应把这次成功的探测算成丢包。
	if err := conn.Close(); err != nil {
		slog.Debug("close probe conn", "dst", dst, "err", err)
	}
	return rtt, nil
}

// resolve 返回的地址只含一个地址族，第一个是要连的地址。
func resolve(ctx context.Context, res *net.Resolver, network, host string) ([]netip.Addr, error) {
	if a, err := netip.ParseAddr(host); err == nil {
		return []netip.Addr{a.Unmap()}, nil
	}
	ctx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	addrs, err := res.LookupNetIP(ctx, network, host)
	if err != nil {
		return nil, err
	}
	if len(addrs) == 0 {
		return nil, fmt.Errorf("no address for %s", host)
	}
	// 优先 IPv4：不少家庭网络 IPv6 路由质量差或不通，混用会让曲线在两条路径间跳。
	var v4 []netip.Addr
	for _, a := range addrs {
		if a.Unmap().Is4() {
			v4 = append(v4, a.Unmap())
		}
	}
	if len(v4) > 0 {
		return v4, nil
	}
	return addrs, nil
}

// physLink 是绕过 TUN 用的物理网卡及其 DNS。direct 模式只支持 IPv4（IP_BOUND_IF）。
type physLink struct {
	name  string
	index int
	dns   string
	// 有多块物理网卡却拿不到系统排名时非空，此时 name 是按路由表顺序挑的，可能不是用户想要的那块。
	rankErr error
}

// findPhysLink 从路由表里找非 utun 的 interface-scoped default 路由，多条时按系统网卡排名挑。
// 开着 TUN 代理时系统主接口（PrimaryInterface）就是 utun，不能用；物理网卡的 scoped 路由仍在。
// 路由表里的先后跟优先级无关：有线和 Wi-Fi 同时在线时，新连上的 Wi-Fi 可能排在前面。
func findPhysLink(ctx context.Context) (*physLink, error) {
	out, err := exec.CommandContext(ctx, "netstat", "-rn", "-f", "inet").Output()
	if err != nil {
		return nil, fmt.Errorf("netstat: %w", err)
	}
	var names []string
	gws := map[string]netip.Addr{}
	for _, line := range strings.Split(string(out), "\n") {
		f := strings.Fields(line)
		if len(f) < 4 || f[0] != "default" || isTunnelIface(f[3]) {
			continue
		}
		gw, err := netip.ParseAddr(f[1])
		if err != nil || !gw.Is4() {
			continue
		}
		if _, ok := gws[f[3]]; !ok {
			names = append(names, f[3])
			gws[f[3]] = gw
		}
	}
	if len(names) == 0 {
		return nil, errors.New("no non-tunnel default route")
	}
	var rankErr error
	if len(names) > 1 {
		var rank []string
		rank, rankErr = ifaceRank(ctx)
		pos := func(n string) int {
			if i := slices.Index(rank, n); i >= 0 {
				return i
			}
			return len(rank)
		}
		slices.SortStableFunc(names, func(a, b string) int { return cmp.Compare(pos(a), pos(b)) })
	}
	iface, err := net.InterfaceByName(names[0])
	if err != nil {
		return nil, err
	}
	return &physLink{name: iface.Name, index: iface.Index, dns: physDNS(ctx, iface.Name, gws[names[0]]), rankErr: rankErr}, nil
}

// isTunnelIface 排除各类隧道网卡：utun 是 TUN 代理 / WireGuard 等，ppp / ipsec 是系统自带的 L2TP、PPTP、IPSec VPN。
// 它们在系统排名里总在物理网卡前面，不排除的话按排名挑就一定会选中隧道。
func isTunnelIface(name string) bool {
	for _, p := range []string{"utun", "ppp", "ipsec"} {
		if strings.HasPrefix(name, p) {
			return true
		}
	}
	return false
}

// ifaceRank 取系统给网卡的排名（scutil --nwi 的 "Network interfaces:" 行），
// 它遵循「系统设置 → 网络 → 服务顺序」，这样有线排在 Wi-Fi 前面时探测就走有线。
// 出错时调用方退回路由表顺序，错误随 physLink 带回去由 probeAll 去重后记日志。
func ifaceRank(ctx context.Context) ([]string, error) {
	out, err := exec.CommandContext(ctx, "scutil", "--nwi").Output()
	if err != nil {
		return nil, fmt.Errorf("scutil --nwi: %w", err)
	}
	for _, line := range strings.Split(string(out), "\n") {
		if rest, ok := strings.CutPrefix(strings.TrimSpace(line), "Network interfaces:"); ok {
			return strings.Fields(rest), nil
		}
	}
	return nil, errors.New("scutil --nwi: no interface ranking")
}

// physDNS 取该网卡 DHCP 下发的 DNS，没有（手动配置 IP 等）就退回网关。
// 不能用系统 DNS：TUN 代理的 fake-ip 模式会返回 198.18.x.x 这类假地址，绕过代理后连不上。
func physDNS(ctx context.Context, iface string, gw netip.Addr) string {
	out, err := exec.CommandContext(ctx, "ipconfig", "getoption", iface, "domain_name_server").Output()
	if err == nil {
		if a, err := netip.ParseAddr(strings.TrimSpace(string(out))); err == nil {
			return a.String()
		}
	}
	return gw.String()
}

func (l *physLink) dialer() *net.Dialer {
	return &net.Dialer{
		Timeout: probeTimeout,
		Control: func(_, _ string, c syscall.RawConn) error {
			var serr error
			if err := c.Control(func(fd uintptr) {
				serr = syscall.SetsockoptInt(int(fd), syscall.IPPROTO_IP, syscall.IP_BOUND_IF, l.index)
			}); err != nil {
				return err
			}
			return serr
		},
	}
}

func (l *physLink) resolver() *net.Resolver {
	d := l.dialer()
	server := net.JoinHostPort(l.dns, "53")
	return &net.Resolver{
		PreferGo: true,
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return d.DialContext(ctx, network+"4", server)
		},
	}
}

func finish(r probeResult, rtts []float64) probeResult {
	if len(rtts) == 0 {
		return r
	}
	p50 := median(rtts)
	lo, hi := rtts[0], rtts[len(rtts)-1]
	r.P50, r.Min, r.Max = &p50, &lo, &hi
	return r
}

// median 会原地排序 vs，调用方可以顺带拿到最小、最大值。
func median(vs []float64) float64 {
	slices.Sort(vs)
	mid := len(vs) / 2
	if len(vs)%2 == 0 {
		return (vs[mid-1] + vs[mid]) / 2
	}
	return vs[mid]
}

func (p *Prober) record(c probeCycle) {
	if len(c.R) == 0 {
		return
	}
	line, err := json.Marshal(c)
	if err != nil {
		slog.Error("marshal probe cycle", "err", err)
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	// 运行中时钟被回拨时按时间插入，裁剪和 Snapshot 的二分查找都依赖有序。
	p.hist.insert(c)
	p.pruneLocked(time.Now())
	if p.file != nil {
		if _, err := p.file.Write(append(line, '\n')); err != nil {
			slog.Warn("append probe history", "err", err)
		}
	}
}

func (p *Prober) pruneLocked(now time.Time) {
	p.hist.prune(now.Add(-p.keep).Unix())
}

func (p *Prober) load() error {
	f, err := os.Open(p.path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer f.Close()
	// 边读边插入列，不先攒成 []probeCycle：那样启动时堆峰值又回到每轮 650 B，Go 归还内存很慢，常驻占用也跟着高。
	var hist probeHistory
	bad := 0
	// 用 ReadBytes 而不是 Scanner：Scanner 遇到超长的坏行会直接报错，一行损坏就让整份历史读不出来。
	r := bufio.NewReader(f)
	for {
		line, err := r.ReadBytes('\n')
		if len(bytes.TrimSpace(line)) > 0 {
			var c probeCycle
			// 进程被强杀时最后一行可能只写了一半，跳过即可，compact 会把它清掉。
			if jerr := json.Unmarshal(line, &c); jerr != nil || c.T == 0 || !fitsColumns(c) {
				bad++
			} else {
				hist.insert(c)
			}
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
	}
	if bad > 0 {
		slog.Warn("skipped corrupt probe history lines", "count", bad)
	}
	p.mu.Lock()
	p.hist = hist
	p.pruneLocked(time.Now())
	p.mu.Unlock()
	return nil
}

// compact 把内存里保留期内的数据重写成新文件再原子替换，避免追加文件无限增长。
// 新文件写好、替换成功后才切换追加句柄：中途失败时继续往旧文件追加，不会因为一次整理失败就停止落盘。
// 锁内只做裁剪，编码和写盘都在锁外逐行进行：compact 只在 Run 协程里调用，而 Run 协程是 hist 的唯一写者，
// 解锁期间 hist 不会变（Snapshot 只读），既不在磁盘 I/O 时阻塞 Snapshot，也不用把整个保留期先编码进内存
// （30 天、多个目标时能有几十 MB 的瞬时峰值）。
func (p *Prober) compact() error {
	p.mu.Lock()
	p.pruneLocked(time.Now())
	p.mu.Unlock()
	if err := os.MkdirAll(filepath.Dir(p.path), 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(p.path), ".latency-*.tmp")
	if err != nil {
		return err
	}
	w := bufio.NewWriter(tmp)
	enc := json.NewEncoder(w)
	for i := range p.hist.t {
		if err = enc.Encode(p.hist.cycle(i)); err != nil {
			break
		}
	}
	if err == nil {
		err = w.Flush()
	}
	if err == nil {
		err = tmp.Sync()
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(tmp.Name(), p.path)
	}
	if err != nil {
		if rmErr := os.Remove(tmp.Name()); rmErr != nil && !errors.Is(rmErr, fs.ErrNotExist) {
			slog.Warn("remove temp probe history", "err", rmErr)
		}
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	// 旧句柄指向被替换掉的 inode，继续写会丢数据，必须换成新文件。
	if p.file != nil {
		if err := p.file.Close(); err != nil {
			slog.Warn("close probe history", "err", err)
		}
		p.file = nil
	}
	p.file, err = os.OpenFile(p.path, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o644)
	return err
}

// openAppend 在 compact 走不通时退而求其次直接追加；仍失败就只保留内存数据。
func (p *Prober) openAppend() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.file != nil {
		return
	}
	if err := os.MkdirAll(filepath.Dir(p.path), 0o755); err != nil {
		slog.Warn("probe history will not be persisted", "path", p.path, "err", err)
		return
	}
	f, err := os.OpenFile(p.path, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o644)
	if err != nil {
		slog.Warn("probe history will not be persisted", "path", p.path, "err", err)
		return
	}
	p.file = f
}

func (p *Prober) closeFile() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.file == nil {
		return
	}
	if err := p.file.Close(); err != nil {
		slog.Warn("close probe history", "err", err)
	}
	p.file = nil
}

// 图表最多画这么多点：再多屏幕上也分辨不出来，只会让每分钟一次的刷新多拉数据、多画线。
// 取 1440 让 24h 恰好保持每分钟一个点的原始精度。
const maxChartPoints = 1440

// 聚合粒度取整到这些值，悬停时显示的时间段（如 03:00–03:30）才好读。
var chartSteps = []time.Duration{
	time.Minute, 2 * time.Minute, 5 * time.Minute, 10 * time.Minute, 15 * time.Minute, 30 * time.Minute,
	time.Hour, 2 * time.Hour, 3 * time.Hour, 6 * time.Hour, 12 * time.Hour, 24 * time.Hour,
}

// chartStep 返回窗口内每个图表点代表的时长；等于 interval 表示不聚合、直接输出原始数据。
// 多容一个点：前端拖选时把边界取整到秒，刚好 24h 的选区常会多出一两秒，不该因此降成 2 分钟一个点。
func chartStep(window, interval time.Duration) time.Duration {
	if window < interval*(maxChartPoints+1) {
		return interval
	}
	need := (window + maxChartPoints - 1) / maxChartPoints
	for _, s := range chartSteps {
		if s >= need && s >= interval {
			return s
		}
	}
	return chartSteps[len(chartSteps)-1]
}

// latencyStats 是窗口内的汇总，在服务端用原始数据算：聚合后再求 P95 / 抖动会被中位数抹平，比实际好看。
type latencyStats struct {
	Avg      *float64 `json:"avg"`
	P95      *float64 `json:"p95"`
	Jitter   *float64 `json:"jitter"`
	Loss     *float64 `json:"loss"`
	Last     *float64 `json:"last"`
	LastLost *int     `json:"lastLost"`
	LastN    *int     `json:"lastN"`
}

// latencySeries 每个点：P50 是窗口内各轮中位数的中位数，Min/Max 是最小/最大值，Lost / N 是丢包数和总探测次数。
// 不聚合时 N 就是每轮的次数；某个点该目标没有数据（目标后加的、那段时间没测）时五项都是 null。
type latencySeries struct {
	ID        string       `json:"id"`
	Name      string       `json:"name"`
	Mode      string       `json:"mode"`
	IP        string       `json:"ip,omitempty"`
	LastErr   string       `json:"lastErr,omitempty"`
	LastErrAt int64        `json:"lastErrAt,omitempty"`
	P50       []*float64   `json:"p50"`
	Min       []*float64   `json:"min"`
	Max       []*float64   `json:"max"`
	Lost      []*int       `json:"lost"`
	N         []*int       `json:"n"`
	Stats     latencyStats `json:"stats"`
}

type latencyResponse struct {
	Enabled   bool    `json:"enabled"`
	Interval  float64 `json:"interval,omitempty"`
	Count     int     `json:"count,omitempty"`
	Keep      float64 `json:"keep,omitempty"`
	PhysIface string  `json:"physIface,omitempty"`
	PhysErr   string  `json:"physErr,omitempty"`
	// 实际返回的窗口（已裁到保留期和当前时间内）和每个点代表的秒数，前端直接拿来定 x 轴范围。
	From int64   `json:"from,omitempty"`
	To   int64   `json:"to,omitempty"`
	Step float64 `json:"step,omitempty"`
	// 窗口内没有数据时也输出空数组而不是省略字段，客户端不用判断字段是否存在。
	T      []int64         `json:"t"`
	Series []latencySeries `json:"series"`
}

// Snapshot 返回 [from, to] 内的列式数据，直接对应 uPlot 的 data 结构；点数超过 maxChartPoints 时按时间分桶聚合。
// 只输出当前配置的目标：历史文件里已删除的目标不再显示，但数据留到过期自然清掉。
func (p *Prober) Snapshot(from, to time.Time) latencyResponse {
	now := time.Now()
	if to.After(now) {
		to = now
	}
	if oldest := now.Add(-p.keep); from.Before(oldest) {
		from = oldest
	}
	if from.After(to) {
		from = to
	}
	step := chartStep(to.Sub(from), p.interval)
	resp := latencyResponse{
		Enabled:  true,
		Interval: p.interval.Seconds(),
		Count:    probeCount,
		Keep:     p.keep.Seconds(),
		From:     from.Unix(),
		To:       to.Unix(),
		Step:     step.Seconds(),
		T:        []int64{},
		Series:   make([]latencySeries, len(p.targets)),
	}
	for si, t := range p.targets {
		resp.Series[si] = latencySeries{ID: t.ID, Name: t.Name, Mode: t.Mode, P50: []*float64{}, Min: []*float64{}, Max: []*float64{}, Lost: []*int{}, N: []*int{}}
	}

	// 整个计算都在锁内：insert / prune 会原地挪动各列的元素，解锁后再读子切片可能读到错位的数据。
	p.mu.Lock()
	defer p.mu.Unlock()
	resp.PhysIface = p.physIface
	resp.PhysErr = p.physErr
	h := &p.hist
	lo := sort.Search(len(h.t), func(i int) bool { return h.t[i] >= resp.From })
	hi := sort.Search(len(h.t), func(i int) bool { return h.t[i] > resp.To })
	ts := h.t[lo:hi]
	cols := make([]*probeColumn, len(p.targets))
	for si, t := range p.targets {
		cols[si] = h.cols[t.ID].view(lo, hi)
		resp.Series[si].Stats = seriesStats(ts, cols[si], p.interval)
		if m, ok := p.meta[t.ID]; ok {
			resp.Series[si].IP = m.ip
			resp.Series[si].LastErr = m.lastErr
			resp.Series[si].LastErrAt = m.lastErrAt
		}
	}
	if step == p.interval {
		appendRaw(&resp, ts, cols)
	} else {
		appendBuckets(&resp, ts, cols, int64(step.Seconds()))
	}
	return resp
}

// cols 与 resp.Series 一一对应，nil 表示保留期内没有这个目标的数据。
func appendRaw(resp *latencyResponse, ts []int64, cols []*probeColumn) {
	for i, t := range ts {
		resp.T = append(resp.T, t)
		for si, col := range cols {
			s := &resp.Series[si]
			if !col.ok(i) {
				s.P50, s.Min, s.Max, s.Lost, s.N = append(s.P50, nil), append(s.Min, nil), append(s.Max, nil), append(s.Lost, nil), append(s.N, nil)
				continue
			}
			lost, n := int(col.lost[i]), int(col.n[i])
			s.P50, s.Min, s.Max, s.Lost, s.N = append(s.P50, floatPtr(col.p50[i])), append(s.Min, floatPtr(col.min[i])), append(s.Max, floatPtr(col.max[i])), append(s.Lost, &lost), append(s.N, &n)
		}
	}
}

// appendBuckets 按 step 对齐分桶；没有任何一轮的桶直接跳过，前端据间距识别断档。
func appendBuckets(resp *latencyResponse, ts []int64, cols []*probeColumn, step int64) {
	type acc struct {
		vals    []float64
		min     float64
		hasMin  bool
		max     float64
		hasMax  bool
		lost, n int
		seen    bool
	}
	accs := make([]acc, len(cols))
	flush := func(key, first, last int64) {
		// 点画在桶中间，但不超出桶内实际有数据的范围：窗口两端的桶往往只有一部分，否则点会落到窗口外或"未来"。
		resp.T = append(resp.T, min(max(key+step/2, first), last))
		for si := range accs {
			a := &accs[si]
			s := &resp.Series[si]
			if !a.seen {
				s.P50, s.Min, s.Max, s.Lost, s.N = append(s.P50, nil), append(s.Min, nil), append(s.Max, nil), append(s.Lost, nil), append(s.N, nil)
				continue
			}
			var p50, mn, mx *float64
			if len(a.vals) > 0 {
				v := median(a.vals)
				p50 = &v
			}
			if a.hasMin {
				v := a.min
				mn = &v
			}
			if a.hasMax {
				v := a.max
				mx = &v
			}
			lost, n := a.lost, a.n
			s.P50, s.Min, s.Max, s.Lost, s.N = append(s.P50, p50), append(s.Min, mn), append(s.Max, mx), append(s.Lost, &lost), append(s.N, &n)
			*a = acc{vals: a.vals[:0]}
		}
	}
	var key, first, last int64
	for i, t := range ts {
		k := t - t%step
		if i > 0 && k != key {
			flush(key, first, last)
		}
		if i == 0 || k != key {
			key, first = k, t
		}
		last = t
		for si, col := range cols {
			if !col.ok(i) {
				continue
			}
			a := &accs[si]
			a.seen = true
			a.lost += int(col.lost[i])
			a.n += int(col.n[i])
			if v := col.p50[i]; !math.IsNaN(v) {
				a.vals = append(a.vals, v)
			}
			if v := col.min[i]; !math.IsNaN(v) && (!a.hasMin || v < a.min) {
				a.min, a.hasMin = v, true
			}
			if v := col.max[i]; !math.IsNaN(v) && (!a.hasMax || v > a.max) {
				a.max, a.hasMax = v, true
			}
		}
	}
	if len(ts) > 0 {
		flush(key, first, last)
	}
}

// seriesStats 的抖动是相邻两轮中位数之差的平均；中间隔了断档（睡眠、停机）或整轮超时就重新开始算，不把前后两段当成相邻。
func seriesStats(ts []int64, col *probeColumn, interval time.Duration) latencyStats {
	var st latencyStats
	var vals []float64
	var jitterSum float64
	var jitterN, lost, probes int
	var prev float64
	var prevT int64
	hasPrev := false
	lastI := -1
	gap := int64(interval.Seconds() * 2.5)
	for i, t := range ts {
		if !col.ok(i) {
			hasPrev = false
			continue
		}
		lost += int(col.lost[i])
		probes += int(col.n[i])
		v := col.p50[i]
		if !math.IsNaN(v) {
			vals = append(vals, v)
			if hasPrev && t-prevT <= gap {
				jitterSum += abs(v - prev)
				jitterN++
			}
		}
		hasPrev, prev, prevT = !math.IsNaN(v), v, t
		lastI = i
	}
	if lastI >= 0 {
		st.Last = floatPtr(col.p50[lastI])
		lastLost, lastN := int(col.lost[lastI]), int(col.n[lastI])
		st.LastLost, st.LastN = &lastLost, &lastN
	}
	if len(vals) > 0 {
		var sum float64
		for _, v := range vals {
			sum += v
		}
		avg := sum / float64(len(vals))
		slices.Sort(vals)
		p95 := vals[min(len(vals)-1, len(vals)*95/100)]
		st.Avg, st.P95 = &avg, &p95
	}
	if jitterN > 0 {
		j := jitterSum / float64(jitterN)
		st.Jitter = &j
	}
	if probes > 0 {
		l := float64(lost) / float64(probes)
		st.Loss = &l
	}
	return st
}

func abs(v float64) float64 {
	if v < 0 {
		return -v
	}
	return v
}

func defaultProbeDataPath() string {
	dir, err := os.UserConfigDir()
	if err != nil {
		dir = "."
	}
	return filepath.Join(dir, "macmon-web", "latency.jsonl")
}
