package main

import (
	"io/fs"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"testing/fstest"
	"time"
)

func TestLatencyWindow(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)

	t.Run("default 24h", func(t *testing.T) {
		from, to, err := latencyWindow(url.Values{}, now)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if !to.Equal(now) || !from.Equal(now.Add(-24*time.Hour)) {
			t.Fatalf("got [%v, %v], want [%v, %v]", from, to, now.Add(-24*time.Hour), now)
		}
	})

	t.Run("range", func(t *testing.T) {
		from, to, err := latencyWindow(url.Values{"range": {"6h"}}, now)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if !from.Equal(now.Add(-6*time.Hour)) || !to.Equal(now) {
			t.Fatalf("unexpected window: [%v, %v]", from, to)
		}
	})

	t.Run("from/to", func(t *testing.T) {
		from, to, err := latencyWindow(url.Values{"from": {"1000"}, "to": {"2000"}}, now)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if from.Unix() != 1000 || to.Unix() != 2000 {
			t.Fatalf("got [%d, %d], want [1000, 2000]", from.Unix(), to.Unix())
		}
	})

	cases := []struct {
		name string
		q    url.Values
	}{
		{"both range and from", url.Values{"range": {"1h"}, "from": {"1"}, "to": {"2"}}},
		{"from >= to", url.Values{"from": {"200"}, "to": {"200"}}},
		{"missing to", url.Values{"from": {"100"}}},
		{"negative range", url.Values{"range": {"-1h"}}},
		{"invalid range", url.Values{"range": {"7d"}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, _, err := latencyWindow(tc.q, now); err == nil {
				t.Fatalf("expected error for %v", tc.q)
			}
		})
	}
}

func TestAcceptsGzip(t *testing.T) {
	cases := []struct {
		header string
		want   bool
	}{
		{"", false},
		{"br, deflate", false},
		{"gzip", true},
		{"br, gzip, deflate", true},
		{"GZIP;q=0.5", true},
		{"gzip;q=0", false},
		{"gzip; q=0.000", false},
		{"br, gzip;q=0, deflate", false},
		{"gzip;level=5", true},
	}
	for _, tc := range cases {
		if got := acceptsGzip(tc.header); got != tc.want {
			t.Errorf("acceptsGzip(%q) = %v, want %v", tc.header, got, tc.want)
		}
	}
}

func TestStaticETag(t *testing.T) {
	fsys := fstest.MapFS{
		"index.html": {Data: []byte("<h1>ok</h1>")},
		"app.js":     {Data: []byte("console.log(1)")},
	}
	etag1 := computeFSETag(fsys)
	fsys["app.js"] = &fstest.MapFile{Data: []byte("console.log(2)")}
	etag2 := computeFSETag(fsys)
	if etag1 == etag2 {
		t.Fatalf("etag should change when content changes: %s", etag1)
	}

	h := withStaticETag(http.FileServerFS(fsys), etag2)

	req := httptest.NewRequest(http.MethodGet, "/app.js", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Header().Get("ETag") != etag2 {
		t.Fatalf("first request: code=%d etag=%q", rec.Code, rec.Header().Get("ETag"))
	}

	req2 := httptest.NewRequest(http.MethodGet, "/app.js", nil)
	req2.Header.Set("If-None-Match", etag2)
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusNotModified {
		t.Fatalf("conditional request: code=%d, want 304", rec2.Code)
	}
}

func TestStaticETagWalkError(t *testing.T) {
	// 目录能列出但文件读不出来时，不能用部分内容算 ETag。
	fsys := fstest.MapFS{
		"app.js": {Data: []byte("x")},
	}
	if etag := computeFSETag(brokenFS{fsys}); etag != "" {
		t.Fatalf("etag = %q, want empty on walk error", etag)
	}
	h := withStaticETag(http.FileServerFS(fsys), "")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/app.js", nil))
	if rec.Header().Get("ETag") != "" {
		t.Fatalf("should not send etag when it is empty, got %q", rec.Header().Get("ETag"))
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "no-cache" {
		t.Fatalf("Cache-Control = %q, want no-cache even without etag", cc)
	}
}

// brokenFS 能列目录，但打开任何文件都失败。不嵌入 MapFS：否则 fs.ReadFile 会走 MapFS 自己的 ReadFile 绕过 Open。
type brokenFS struct{ m fstest.MapFS }

func (b brokenFS) Open(name string) (fs.File, error) {
	if name == "." {
		return b.m.Open(name)
	}
	return nil, fs.ErrPermission
}

func TestSinceParam(t *testing.T) {
	for _, v := range []string{"", "abc", "-1", "0", "NaN", "Inf"} {
		if got := sinceParam(v); !got.IsZero() {
			t.Errorf("sinceParam(%q) = %v, want zero", v, got)
		}
	}
	got := sinceParam("1765114571.622")
	want := time.Unix(1765114571, 622_000_000)
	if d := got.Sub(want); d < -time.Millisecond || d > time.Millisecond {
		t.Errorf("sinceParam = %v, want ≈ %v", got, want)
	}
}
