package main

import (
	"math"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

func ptr[T any](v T) *T { return &v }

func TestParseProbeTargets(t *testing.T) {
	targets, err := parseProbeTargets("网关=192.168.1.1:80, tls:Google=google.com:443, 1.1.1.1:443")
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if len(targets) != 3 {
		t.Fatalf("len = %d, want 3", len(targets))
	}
	if targets[0].ID != "192.168.1.1:80" || targets[0].Name != "网关" || targets[0].Mode != modeDirect {
		t.Fatalf("unexpected target[0]: %+v", targets[0])
	}
	if targets[1].ID != "tls:google.com:443" || targets[1].Name != "Google" || targets[1].Mode != modeTLS {
		t.Fatalf("unexpected target[1]: %+v", targets[1])
	}
	if targets[2].ID != "1.1.1.1:443" || targets[2].Name != "1.1.1.1:443" {
		t.Fatalf("unexpected target[2]: %+v", targets[2])
	}

	bad := []string{
		"",
		" , ",
		"no-port",
		"[2606:4700:4700::1111]:443", // direct 不支持 IPv6
		"1.1.1.1:443, dup=1.1.1.1:443",
	}
	for _, spec := range bad {
		if _, err := parseProbeTargets(spec); err == nil {
			t.Errorf("parseProbeTargets(%q) expected error", spec)
		}
	}

	// tls 模式允许 IPv6
	if _, err := parseProbeTargets("tls:[2606:4700:4700::1111]:443"); err != nil {
		t.Fatalf("tls IPv6 should succeed: %v", err)
	}
}

func TestProbeHistoryInsertAndPrune(t *testing.T) {
	var h probeHistory
	h.insert(probeCycle{T: 200, R: map[string]probeResult{"a": {P50: ptr(10.0), Min: ptr(9.0), Max: ptr(12.0), Lost: 0, N: 5}}})
	// 乱序插入更早的时间戳
	h.insert(probeCycle{T: 100, R: map[string]probeResult{"a": {P50: ptr(20.0), Min: ptr(18.0), Max: ptr(22.0), Lost: 1, N: 5}, "old": {P50: ptr(5.0), Min: ptr(4.0), Max: ptr(6.0), N: 5}}})
	// 后加入的新目标
	h.insert(probeCycle{T: 300, R: map[string]probeResult{"a": {Lost: 5, N: 5}, "b": {P50: ptr(3.0), Min: ptr(2.0), Max: ptr(4.0), N: 5}}})

	if len(h.t) != 3 || h.t[0] != 100 || h.t[1] != 200 || h.t[2] != 300 {
		t.Fatalf("timestamps not sorted: %v", h.t)
	}
	if !math.IsNaN(h.cols["a"].p50[2]) {
		t.Fatalf("expected NaN for all-lost cycle, got %v", h.cols["a"].p50[2])
	}
	if h.cols["b"].has[0] || h.cols["b"].has[1] || !h.cols["b"].has[2] {
		t.Fatalf("unexpected has flags for b: %v", h.cols["b"].has)
	}

	// 裁剪掉 T=100 后，只出现在 T=100 的 "old" 列应被整体删除。
	h.prune(200)
	if len(h.t) != 2 || h.t[0] != 200 || h.t[1] != 300 {
		t.Fatalf("after prune: %v", h.t)
	}
	if _, exists := h.cols["old"]; exists {
		t.Fatalf("expired column 'old' should be deleted")
	}
	if h.cols["a"].count != 2 || h.cols["b"].count != 1 {
		t.Fatalf("unexpected counts: a=%d b=%d", h.cols["a"].count, h.cols["b"].count)
	}
}

func TestChartStep(t *testing.T) {
	if got := chartStep(24*time.Hour, time.Minute); got != time.Minute {
		t.Fatalf("24h step = %v, want 1m", got)
	}
	if got := chartStep(24*time.Hour+30*time.Second, time.Minute); got != time.Minute {
		t.Fatalf("24h+30s should still be raw 1m, got %v", got)
	}
	if got := chartStep(7*24*time.Hour, time.Minute); got != 10*time.Minute {
		t.Fatalf("7d step = %v, want 10m", got)
	}
	if got := chartStep(30*24*time.Hour, time.Minute); got != 30*time.Minute {
		t.Fatalf("30d step = %v, want 30m", got)
	}
}

func TestSeriesStatsAndBuckets(t *testing.T) {
	var h probeHistory
	base := int64(1_700_000_400) // 对齐 300s 桶
	// 连续 3 轮（60s 间隔），再跳一个大断档（600s）来测抖动不跨断档
	vals := []struct {
		dt   int64
		p50  *float64
		min  *float64
		max  *float64
		lost int
	}{
		{0, ptr(10.0), ptr(8.0), ptr(15.0), 0},
		{60, ptr(14.0), ptr(12.0), ptr(20.0), 1},
		{120, ptr(12.0), ptr(11.0), ptr(18.0), 0},
		{720, ptr(100.0), ptr(90.0), ptr(120.0), 0},
	}
	for _, v := range vals {
		h.insert(probeCycle{T: base + v.dt, R: map[string]probeResult{
			"t1": {P50: v.p50, Min: v.min, Max: v.max, Lost: v.lost, N: 5},
		}})
	}

	st := seriesStats(h.t, h.cols["t1"], time.Minute)
	// 相邻差只有 |14-10|=4 和 |12-14|=2，跨断档的 |100-12| 不计入抖动
	if st.Jitter == nil || math.Abs(*st.Jitter-3.0) > 1e-9 {
		t.Fatalf("jitter = %v, want 3.0", st.Jitter)
	}
	if st.Loss == nil || math.Abs(*st.Loss-1.0/20.0) > 1e-9 {
		t.Fatalf("loss = %v, want 0.05", st.Loss)
	}
	if st.Last == nil || *st.Last != 100.0 {
		t.Fatalf("last = %v, want 100.0", st.Last)
	}

	resp := latencyResponse{
		T:      []int64{},
		Series: []latencySeries{{ID: "t1", P50: []*float64{}, Min: []*float64{}, Max: []*float64{}, Lost: []*int{}, N: []*int{}}},
	}
	appendBuckets(&resp, h.t, []*probeColumn{h.cols["t1"]}, 300)
	if len(resp.T) != 2 {
		t.Fatalf("buckets = %d, want 2", len(resp.T))
	}
	// 第一桶中位数 median(10,14,12)=12，最小值 8，最大值 20，丢包 1/15
	if *resp.Series[0].P50[0] != 12.0 || *resp.Series[0].Min[0] != 8.0 || *resp.Series[0].Max[0] != 20.0 || *resp.Series[0].Lost[0] != 1 || *resp.Series[0].N[0] != 15 {
		t.Fatalf("unexpected bucket[0]: p50=%v min=%v max=%v lost=%v n=%v",
			*resp.Series[0].P50[0], *resp.Series[0].Min[0], *resp.Series[0].Max[0], *resp.Series[0].Lost[0], *resp.Series[0].N[0])
	}
}

func TestProberLoadAndCompact(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "latency.jsonl")
	now := time.Now().Unix()

	// 写入：一条过期、一条有效、一条损坏行
	content := "{\"t\":100,\"r\":{\"a\":{\"p50\":1,\"min\":1,\"max\":1,\"lost\":0,\"n\":5}}}\n" +
		"{broken json\n" +
		"{\"t\":" + strconv.FormatInt(now-60, 10) + ",\"r\":{\"a\":{\"p50\":5.5,\"min\":5,\"max\":7,\"lost\":0,\"n\":5}}}\n"
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}

	targets := []probeTarget{{ID: "a", Name: "A", Mode: modeDirect, Host: "1.1.1.1", Port: "80"}}
	p, err := NewProber(targets, time.Minute, time.Hour, path)
	if err != nil {
		t.Fatal(err)
	}
	if err := p.load(); err != nil {
		t.Fatalf("load: %v", err)
	}
	if len(p.hist.t) != 1 {
		t.Fatalf("loaded len = %d, want 1 (expired & corrupt skipped)", len(p.hist.t))
	}
	if err := p.compact(); err != nil {
		t.Fatalf("compact: %v", err)
	}
	defer p.closeFile()

	// 重新加载整理后的文件，确认无损坏行且数据一致
	p2, _ := NewProber(targets, time.Minute, time.Hour, path)
	if err := p2.load(); err != nil {
		t.Fatalf("reload: %v", err)
	}
	if len(p2.hist.t) != 1 || p2.hist.cols["a"].p50[0] != 5.5 {
		t.Fatalf("reloaded mismatch: t=%v", p2.hist.t)
	}
}
