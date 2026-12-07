package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// 与前端 HISTORY_SECONDS 保持一致：只保留最近 5 分钟帧，供刷新页面或新开标签页立刻恢复曲线。
	historyWindow = 5 * time.Minute
	// 帧数上限按间隔算出来，这里只防 -interval 极小时内存失控：每帧约 3 KB，3000 帧约 9 MB，
	// 对应 100ms 间隔下的完整 5 分钟。
	maxHistoryFramesCap = 3000
	// 与前端 GAP_SECONDS 对应：新帧的 timestamp 比缓冲末尾早出这么多，视为系统时钟被往回调。
	clockJumpBack = 3 * time.Second
)

type event struct {
	name  string
	data  []byte
	frame *sampleFrame // 仅 metrics：写入历史缓冲的精简帧
}

// sampleFrame 存的是去掉 soc 的帧：soc 是不变的芯片信息，每帧约 700 B，回放 300 帧时全是重复；前端从实时帧拿 soc。
// at 是收到帧的本地时间，只用于按窗口裁剪；ts 是帧里的 timestamp，和前端传来的 since 是同一个来源，按它筛选增量。
type sampleFrame struct {
	at   time.Time
	ts   time.Time
	data []byte
}

// Sampler 按需运行 `macmon pipe`：有订阅者时才采样，最后一个订阅者离开 idle 时长后停止，
// 这样没人看页面时不占 CPU 和内存。
type Sampler struct {
	bin       string
	interval  time.Duration
	idle      time.Duration
	maxFrames int

	mu        sync.Mutex
	wg        sync.WaitGroup
	subs      map[chan event]struct{}
	ring      []sampleFrame
	latest    []byte
	lastErr   []byte
	stop      context.CancelFunc
	idleTimer *time.Timer
	// 历史帧建不出来时只记一次日志：原因通常是 macmon 输出格式变了，会每帧都出错。
	// 停止后旧一轮的 runOnce 可能和新一轮并发跑，所以用原子量。
	frameWarned atomic.Bool
}

func NewSampler(bin string, interval, idle time.Duration) *Sampler {
	// 多留 10% 余量：macmon 的实际间隔会略有抖动，刚好卡满时最老的几帧会被按数量裁掉。
	frames := maxHistoryFramesCap
	if interval > 0 {
		frames = min(int(historyWindow/interval)*11/10+1, maxHistoryFramesCap)
	}
	return &Sampler{
		bin:       bin,
		interval:  interval,
		idle:      idle,
		maxFrames: frames,
		subs:      make(map[chan event]struct{}),
	}
}

// Subscribe 返回事件通道和取消函数。通道只缓冲 1 帧：慢客户端只会丢旧帧，不会拖住其他人。
func (s *Sampler) Subscribe() (<-chan event, func()) {
	ch := make(chan event, 1)

	s.mu.Lock()
	s.subs[ch] = struct{}{}
	if s.idleTimer != nil {
		s.idleTimer.Stop()
		s.idleTimer = nil
	}
	if s.stop == nil {
		// 上次运行留下的数据已过期，不能当作当前值推给新客户端。
		s.latest = nil
		s.lastErr = nil
		ctx, cancel := context.WithCancel(context.Background())
		s.stop = cancel
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			s.loop(ctx)
		}()
		slog.Info("sampler started")
	} else if s.latest != nil {
		ch <- event{name: "metrics", data: s.latest}
	} else if s.lastErr != nil {
		ch <- event{name: "status", data: s.lastErr}
	}
	s.mu.Unlock()

	var once sync.Once
	return ch, func() { once.Do(func() { s.unsubscribe(ch) }) }
}

func (s *Sampler) unsubscribe(ch chan event) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.subs, ch)
	if len(s.subs) > 0 || s.stop == nil {
		return
	}
	var t *time.Timer
	t = time.AfterFunc(s.idle, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		// 已触发的旧定时器可能在等锁期间被新一轮订阅/退订取代，Stop() 拦不住它，只能在这里核对身份。
		if s.idleTimer != t || len(s.subs) > 0 || s.stop == nil {
			return
		}
		s.stop()
		s.stop = nil
		s.idleTimer = nil
		// 停止后不再有 broadcast 触发裁剪，不清空的话上一轮的帧会一直占着内存。
		s.ring = nil
		slog.Info("sampler stopped (idle)")
	})
	s.idleTimer = t
}

// Shutdown 结束子进程并等待退出，供进程退出时调用，避免留下孤儿 macmon。
func (s *Sampler) Shutdown() {
	s.mu.Lock()
	if s.idleTimer != nil {
		s.idleTimer.Stop()
		s.idleTimer = nil
	}
	if s.stop != nil {
		s.stop()
		s.stop = nil
	}
	s.mu.Unlock()
	s.wg.Wait()
}

// History 返回最近 historyWindow 内、时间戳晚于 since 的缓存帧（since 为零值时返回全部），供新连上的 SSE 客户端回放曲线。
// 返回的数据不会替代实时帧：前端仅用它填充历史曲线，当前数值仍等待真正的实时 metrics 事件。
func (s *Sampler) History(since time.Time) []json.RawMessage {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneRingLocked(time.Now())
	var out []json.RawMessage
	for _, f := range s.ring {
		// 按毫秒截断后再比：macmon 的 timestamp 带微秒，而前端 Date.parse 只留毫秒，避免重连时重复回放最后 1 帧。
		if since.IsZero() || f.ts.Truncate(time.Millisecond).After(since) {
			out = append(out, json.RawMessage(f.data))
		}
	}
	return out
}

func (s *Sampler) pruneRingLocked(now time.Time) {
	cutoff := now.Add(-historyWindow)
	drop := 0
	for drop < len(s.ring) && (s.ring[drop].at.Before(cutoff) || len(s.ring)-drop > s.maxFrames) {
		drop++
	}
	if drop == 0 {
		return
	}
	copy(s.ring, s.ring[drop:])
	clear(s.ring[len(s.ring)-drop:])
	s.ring = s.ring[:len(s.ring)-drop]
}

// broadcast 在锁内检查 ctx：stop() 也在锁内调用，因此已停止的旧一轮采样不会再写入数据。
func (s *Sampler) broadcast(ctx context.Context, e event) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if ctx.Err() != nil {
		return
	}
	switch e.name {
	case "metrics":
		s.latest = e.data
		s.lastErr = nil
		if e.frame != nil {
			now := time.Now()
			f := *e.frame
			f.at = now
			if f.ts.IsZero() {
				f.ts = now
			}
			// 时钟回拨后，缓冲里旧帧的 ts 反而更晚，回放时会先画出一段「未来」的曲线，再被前端当成回拨清掉。
			if n := len(s.ring); n > 0 && f.ts.Before(s.ring[n-1].ts.Add(-clockJumpBack)) {
				clear(s.ring)
				s.ring = s.ring[:0]
			}
			s.ring = append(s.ring, f)
			s.pruneRingLocked(now)
		}
	case "status":
		s.lastErr = e.data
	}
	for ch := range s.subs {
		select {
		case ch <- e:
		default:
			select {
			case <-ch:
			default:
			}
			select {
			case ch <- e:
			default:
			}
		}
	}
}

func (s *Sampler) loop(ctx context.Context) {
	const maxBackoff = 30 * time.Second
	backoff := time.Second
	for {
		started := time.Now()
		err := s.runOnce(ctx)
		if ctx.Err() != nil {
			return
		}
		// 跑过一段时间才挂的，视为偶发故障，退避从头算。
		if time.Since(started) > 10*time.Second {
			backoff = time.Second
		}
		slog.Error("macmon exited", "err", err, "retry_in", backoff)
		msg, mErr := json.Marshal(map[string]string{"state": "error", "message": err.Error()})
		if mErr != nil {
			slog.Error("marshal status", "err", mErr)
		} else {
			s.broadcast(ctx, event{name: "status", data: msg})
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		backoff = min(backoff*2, maxBackoff)
	}
}

func (s *Sampler) runOnce(ctx context.Context) error {
	ms := strconv.FormatInt(s.interval.Milliseconds(), 10)
	cmd := exec.CommandContext(ctx, s.bin, "pipe", "--soc-info", "-i", ms)
	cmd.WaitDelay = 2 * time.Second
	var stderr bytes.Buffer
	cmd.Stderr = &stderr

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return fmt.Errorf("stdout pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start %s: %w", s.bin, err)
	}

	sc := bufio.NewScanner(stdout)
	sc.Buffer(make([]byte, 64*1024), 1024*1024)
	for sc.Scan() {
		line := bytes.TrimSpace(sc.Bytes())
		if len(line) == 0 {
			continue
		}
		if !json.Valid(line) {
			slog.Warn("skip invalid json line from macmon", "len", len(line))
			continue
		}
		data := bytes.Clone(line)
		frame, err := historyFrame(data)
		if err != nil && s.frameWarned.CompareAndSwap(false, true) {
			// 只影响回放，实时帧照常推送。
			slog.Warn("build history frame, further errors suppressed", "err", err)
		}
		s.broadcast(ctx, event{name: "metrics", data: data, frame: frame})
	}
	scanErr := sc.Err()
	if scanErr != nil {
		// Scanner 出错后没人再读 stdout，macmon 会阻塞在写满的管道上，Wait 永远等不到它退出。
		if err := cmd.Process.Kill(); err != nil && !errors.Is(err, os.ErrProcessDone) {
			slog.Warn("kill macmon", "err", err)
		}
	}
	waitErr := cmd.Wait()

	if ctx.Err() != nil {
		return ctx.Err()
	}
	detail := strings.TrimSpace(stderr.String())
	err = errors.Join(scanErr, waitErr)
	if err == nil {
		err = errors.New("macmon pipe exited unexpectedly")
	}
	if detail != "" {
		err = fmt.Errorf("%w: %s", err, detail)
	}
	return err
}

// historyFrame 去掉 soc 并取出帧里的时间戳，供历史缓冲保存。
// 时间戳缺失、为 null 或格式不认时仍返回帧（ts 为零值，broadcast 改用收帧时间），连同错误一起返回：回放不能因此失效。
func historyFrame(data []byte) (*sampleFrame, error) {
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(data, &obj); err != nil {
		return nil, err
	}
	raw := obj["timestamp"]
	delete(obj, "soc")
	b, err := json.Marshal(obj)
	if err != nil {
		return nil, err
	}
	f := &sampleFrame{data: b}
	if len(raw) == 0 {
		return f, errors.New("missing timestamp")
	}
	if err := json.Unmarshal(raw, &f.ts); err != nil {
		f.ts = time.Time{}
		return f, fmt.Errorf("timestamp: %w", err)
	}
	if f.ts.IsZero() {
		// JSON null 解码不报错，只留下零值。
		return f, errors.New("null timestamp")
	}
	return f, nil
}
