package main

import (
	"compress/gzip"
	"context"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

//go:embed web/index.html web/app.js web/icon.svg web/favicon.svg web/favicon-light.svg web/icon-512.png web/manifest.json web/vendor web/dist
var webFS embed.FS

func main() {
	addr := flag.String("addr", "127.0.0.1:8000", "listen address")
	interval := flag.Duration("interval", time.Second, "sampling interval")
	idle := flag.Duration("idle", 30*time.Second, "stop macmon after no clients for this long")
	bin := flag.String("macmon", "macmon", "path to macmon binary")
	probeSpec := flag.String("probe", "", "latency targets, comma-separated [tls:][name=]host:port (default mode: direct TCP bypassing proxies; tls: TLS handshake via system routing); empty disables probing")
	probeInterval := flag.Duration("probe-interval", time.Minute, "latency probe interval")
	probeKeep := flag.Duration("probe-keep", 30*24*time.Hour, "how long to keep latency history")
	probeData := flag.String("probe-data", defaultProbeDataPath(), "latency history file (JSON Lines)")
	flag.Parse()

	// 参数写错直接退出：延迟探测是显式开启的功能，静默忽略会让人以为在记录。
	var prober *Prober
	if *probeSpec != "" {
		targets, err := parseProbeTargets(*probeSpec)
		if err == nil {
			prober, err = NewProber(targets, *probeInterval, *probeKeep, *probeData)
		}
		if err != nil {
			slog.Error("probe config", "err", err)
			os.Exit(2)
		}
	}

	// 找不到 macmon 不退出：错误会通过 SSE 推到页面上，装好后无需重启本服务。
	if _, err := exec.LookPath(*bin); err != nil {
		slog.Warn("macmon not found, page will show an error until it is installed", "bin", *bin, "err", err)
	}

	sampler := NewSampler(*bin, *interval, *idle)
	defer sampler.Shutdown()

	static, err := fs.Sub(webFS, "web")
	if err != nil {
		slog.Error("embed fs", "err", err)
		os.Exit(1)
	}

	hostName := detectHostName()

	mux := http.NewServeMux()
	mux.Handle("GET /", withStaticETag(http.FileServerFS(static), computeFSETag(static)))
	mux.HandleFunc("GET /api/stream", streamHandler(sampler, hostName))
	mux.HandleFunc("GET /api/json", snapshotHandler(sampler))
	mux.HandleFunc("GET /api/latency", latencyHandler(prober))

	// 先监听再启动后台探测：端口被占用时直接退出，避免刚启动 compact 就被 os.Exit 强杀。
	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		slog.Error("listen", "addr", *addr, "err", err)
		sampler.Shutdown()
		os.Exit(1)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// 等探测协程关掉历史文件再退出，免得最后一行写一半。
	var probeWG sync.WaitGroup
	if prober != nil {
		probeWG.Add(1)
		go func() {
			defer probeWG.Done()
			prober.Run(ctx)
		}()
	}

	srv := &http.Server{
		Addr:              *addr,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		// SSE 是长连接，Shutdown 不会打断它们；请求 ctx 继承信号 ctx，收到信号时 handler 自行退出。
		BaseContext: func(net.Listener) context.Context { return ctx },
	}

	shutdownDone := make(chan struct{})
	go func() {
		defer close(shutdownDone)
		<-ctx.Done()
		slog.Info("shutting down")
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if err := srv.Shutdown(shutdownCtx); err != nil {
			slog.Error("http shutdown", "err", err)
		}
	}()
	slog.Info("listening", "url", "http://"+*addr)
	if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		slog.Error("http server", "err", err)
		stop()
		<-shutdownDone
		probeWG.Wait()
		sampler.Shutdown()
		os.Exit(1)
	}
	<-shutdownDone
	probeWG.Wait()
}

func streamHandler(s *Sampler, hostName string) http.HandlerFunc {
	var metaFrame []byte
	if hostName != "" {
		if b, err := json.Marshal(struct {
			Host string `json:"host"`
		}{Host: hostName}); err == nil {
			metaFrame = b
		}
	}
	return func(w http.ResponseWriter, r *http.Request) {
		flusher, ok := w.(http.Flusher)
		if !ok {
			http.Error(w, "streaming unsupported", http.StatusInternalServerError)
			return
		}
		h := w.Header()
		h.Set("Content-Type", "text/event-stream")
		h.Set("Cache-Control", "no-cache")
		h.Set("Connection", "keep-alive")
		// 放在 Nginx 等反向代理后面时禁止缓冲，否则实时帧会攒到缓冲区满才下发。
		h.Set("X-Accel-Buffering", "no")

		ch, unsubscribe := s.Subscribe()
		defer unsubscribe()

		if _, err := fmt.Fprint(w, "retry: 3000\n\n"); err != nil {
			return
		}
		if len(metaFrame) > 0 {
			if _, err := fmt.Fprintf(w, "event: meta\ndata: %s\n\n", metaFrame); err != nil {
				return
			}
		}
		if hist := s.History(sinceParam(r.URL.Query().Get("since"))); len(hist) > 0 {
			if payload, err := json.Marshal(hist); err != nil {
				slog.Warn("marshal sampler history", "err", err)
			} else if _, err := fmt.Fprintf(w, "event: history\ndata: %s\n\n", payload); err != nil {
				return
			}
		}
		flusher.Flush()

		heartbeat := time.NewTicker(15 * time.Second)
		defer heartbeat.Stop()
		for {
			select {
			case <-r.Context().Done():
				return
			case <-heartbeat.C:
				if _, err := fmt.Fprint(w, ": ping\n\n"); err != nil {
					return
				}
			case e := <-ch:
				if _, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", e.name, e.data); err != nil {
					return
				}
			}
			flusher.Flush()
		}
	}
}

// sinceParam 解析前端带来的最后时间戳（unix 秒，可带小数）。缺省或格式不对时回放全部历史：
// 多发一些重复帧前端会去重，而返回 400 会让 EventSource 永久放弃连接。
// 前端 Date.parse 精确到毫秒，按毫秒取整可避开 float64 尾数误差导致最后 1 帧反复重发。
func sinceParam(v string) time.Time {
	if v == "" {
		return time.Time{}
	}
	f, err := strconv.ParseFloat(v, 64)
	if err != nil || f <= 0 || f > 1e12 || math.IsInf(f, 0) || math.IsNaN(f) {
		slog.Debug("ignore invalid since", "value", v)
		return time.Time{}
	}
	return time.UnixMilli(int64(math.Round(f * 1e3)))
}

// snapshotHandler 临时订阅拿一帧，便于 curl 调试；采样进程会按 idle 规则自行停止。
func snapshotHandler(s *Sampler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ch, unsubscribe := s.Subscribe()
		defer unsubscribe()

		// 采样间隔较大时首帧产出更慢，超时至少覆盖两个周期。
		timeout := time.NewTimer(max(5*time.Second, s.interval*2+2*time.Second))
		defer timeout.Stop()
		for {
			select {
			case <-r.Context().Done():
				return
			case <-timeout.C:
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusServiceUnavailable)
				if _, err := w.Write([]byte(`{"error":"timeout waiting for macmon"}`)); err != nil {
					slog.Warn("write snapshot", "err", err)
				}
				return
			case e := <-ch:
				w.Header().Set("Content-Type", "application/json")
				if e.name != "metrics" {
					w.WriteHeader(http.StatusBadGateway)
				}
				if _, err := w.Write(e.data); err != nil {
					slog.Warn("write snapshot", "err", err)
				}
				return
			}
		}
	}
}

// latencyHandler 未开启探测时也返回 200 和 enabled:false，前端据此决定是否显示延迟卡片。
// 窗口用 range=<Go duration>（截至现在）或 from=&to=<unix 秒>（任意时间段，供图表拖选放大）指定，默认最近 24h。
func latencyHandler(p *Prober) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if p == nil {
			// 未开启时只输出 enabled，不带 t/series 等空字段。
			writeJSON(w, r, struct {
				Enabled bool `json:"enabled"`
			}{})
			return
		}
		from, to, err := latencyWindow(r.URL.Query(), time.Now())
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		writeJSON(w, r, p.Snapshot(from, to))
	}
}

func latencyWindow(q url.Values, now time.Time) (from, to time.Time, err error) {
	hasRange := q.Has("range")
	hasAbs := q.Has("from") || q.Has("to")
	switch {
	case hasRange && hasAbs:
		return from, to, errors.New("use either range or from/to, not both")
	case hasAbs:
		f, ferr := strconv.ParseInt(q.Get("from"), 10, 64)
		t, terr := strconv.ParseInt(q.Get("to"), 10, 64)
		if ferr != nil || terr != nil || f >= t {
			return from, to, errors.New("invalid from/to, want unix seconds with from < to")
		}
		return time.Unix(f, 0), time.Unix(t, 0), nil
	case hasRange:
		d, perr := time.ParseDuration(q.Get("range"))
		if perr != nil || d <= 0 {
			return from, to, errors.New("invalid range, want a Go duration like 1h or 720h")
		}
		return now.Add(-d), now, nil
	}
	return now.Add(-24 * time.Hour), now, nil
}

// writeJSON 在客户端支持时用 gzip：延迟数据是大段重复的数字和 null，压缩后只剩几分之一，而页面每分钟都会拉一次。
func writeJSON(w http.ResponseWriter, r *http.Request, v any) {
	h := w.Header()
	h.Set("Content-Type", "application/json")
	h.Set("Cache-Control", "no-store")
	h.Add("Vary", "Accept-Encoding")
	var out io.Writer = w
	if acceptsGzip(r.Header.Get("Accept-Encoding")) {
		h.Set("Content-Encoding", "gzip")
		gz := gzip.NewWriter(w)
		defer func() {
			if err := gz.Close(); err != nil {
				slog.Warn("write json", "path", r.URL.Path, "err", err)
			}
		}()
		out = gz
	}
	if err := json.NewEncoder(out).Encode(v); err != nil {
		slog.Warn("write json", "path", r.URL.Path, "err", err)
	}
}

// acceptsGzip 解析 Accept-Encoding，尊重 q=0（明确拒绝）。
func acceptsGzip(header string) bool {
	for _, part := range strings.Split(header, ",") {
		enc, params, _ := strings.Cut(part, ";")
		if !strings.EqualFold(strings.TrimSpace(enc), "gzip") {
			continue
		}
		k, v, ok := strings.Cut(params, "=")
		if !ok || strings.TrimSpace(k) != "q" {
			return true
		}
		q, err := strconv.ParseFloat(strings.TrimSpace(v), 64)
		return err != nil || q > 0
	}
	return false
}

// computeFSETag 对内嵌静态资源的路径和内容做哈希：embed.FS 的 ModTime 为零值，
// FileServerFS 不会发 Last-Modified，靠内容级 ETag 让浏览器命中 304，重新编译后自动失效。
// 遍历失败时返回空串，withStaticETag 就不发 ETag：用部分内容算出的值可能跨版本相同，让浏览器拿 304 用旧资源。
func computeFSETag(root fs.FS) string {
	h := sha256.New()
	err := fs.WalkDir(root, ".", func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		_, _ = io.WriteString(h, path)
		_, _ = h.Write([]byte{0})
		data, rerr := fs.ReadFile(root, path)
		if rerr != nil {
			return rerr
		}
		_, _ = h.Write(data)
		_, _ = h.Write([]byte{0})
		return nil
	})
	if err != nil {
		slog.Warn("compute static etag, serving without etag", "err", err)
		return ""
	}
	return `W/"` + hex.EncodeToString(h.Sum(nil)[:8]) + `"`
}

func withStaticETag(next http.Handler, etag string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 没有 ETag 时也要 no-cache：embed.FS 不发 Last-Modified，否则浏览器可能按启发式直接复用旧资源。
		w.Header().Set("Cache-Control", "no-cache")
		if etag == "" {
			next.ServeHTTP(w, r)
			return
		}
		w.Header().Set("ETag", etag)
		if etagMatches(r.Header.Get("If-None-Match"), etag) {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func etagMatches(header, etag string) bool {
	if strings.TrimSpace(header) == "*" {
		return true
	}
	want := strings.TrimPrefix(etag, "W/")
	for _, part := range strings.Split(header, ",") {
		if strings.TrimPrefix(strings.TrimSpace(part), "W/") == want {
			return true
		}
	}
	return false
}

// detectHostName 启动时取一次机器名，便于在局域网监控多台 Mac 时区分标签页。
func detectHostName() string {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if out, err := exec.CommandContext(ctx, "scutil", "--get", "ComputerName").Output(); err == nil {
		if name := strings.TrimSpace(string(out)); name != "" {
			return name
		}
	}
	if name, err := os.Hostname(); err == nil {
		return strings.TrimSuffix(strings.TrimSpace(name), ".local")
	}
	return ""
}
