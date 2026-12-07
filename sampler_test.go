package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSamplerLifecycle(t *testing.T) {
	// 用一个极简脚本冒充 macmon pipe，避免测试依赖真实硬件采样。
	script := filepath.Join(t.TempDir(), "fake-macmon")
	body := "#!/bin/sh\n" +
		"echo '{\"timestamp\":\"2026-01-01T00:00:00Z\",\"cpu_active_ratio\":0.1}'\n" +
		"echo 'not-json'\n" +
		"echo '{\"timestamp\":\"2026-01-01T00:00:01Z\",\"cpu_active_ratio\":0.2}'\n" +
		"exec sleep 30\n"
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}

	s := NewSampler(script, 100*time.Millisecond, 150*time.Millisecond)
	defer s.Shutdown()

	ch, unsub := s.Subscribe()
	defer unsub()

	select {
	case ev := <-ch:
		if ev.name != "metrics" {
			t.Fatalf("event name = %q, want metrics", ev.name)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timeout waiting for first metrics frame")
	}

	// 新订阅者应立刻拿到 latest 缓存帧，且 History 里已有缓存帧
	if hist := s.History(time.Time{}); len(hist) == 0 {
		t.Fatal("expected non-empty history buffer after metrics received")
	}
	ch2, unsub2 := s.Subscribe()
	select {
	case ev := <-ch2:
		if ev.name != "metrics" {
			t.Fatalf("second sub got %q, want metrics", ev.name)
		}
	case <-time.After(time.Second):
		t.Fatal("second subscriber did not receive cached latest frame")
	}

	unsub2()
	unsub()

	// 等待 idle 到期，确认采样停止
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		s.mu.Lock()
		stopped := s.stop == nil
		ringLen := len(s.ring)
		s.mu.Unlock()
		if stopped {
			if ringLen != 0 {
				t.Fatalf("ring should be cleared after idle stop, has %d frames", ringLen)
			}
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("sampler did not stop after idle timeout")
}

func TestHistoryFrameAndSince(t *testing.T) {
	s := NewSampler("unused", time.Second, time.Minute)
	ctx := context.Background()
	for _, ts := range []string{"2026-01-01T00:00:00.500123+00:00", "2026-01-01T00:00:01.500456+00:00", "2026-01-01T00:00:02.500789+00:00"} {
		data := []byte(`{"timestamp":"` + ts + `","soc":{"mac_model":"x"},"cpu_active_ratio":0.1}`)
		f, err := historyFrame(data)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(f.data), "soc") {
			t.Fatalf("history frame should drop soc: %s", f.data)
		}
		s.broadcast(ctx, event{name: "metrics", data: data, frame: f})
	}
	if n := len(s.History(time.Time{})); n != 3 {
		t.Fatalf("full history = %d frames, want 3", n)
	}
	// 前端 Date.parse 会截断微秒，只传毫秒级的 since；第 2 帧（.500456）不应被重复回放。
	since := sinceParam("1767225601.5")
	if n := len(s.History(since)); n != 1 {
		t.Fatalf("history since %v = %d frames, want 1", since, n)
	}
}

func TestHistoryFrameCap(t *testing.T) {
	if n := NewSampler("unused", time.Second, time.Minute).maxFrames; n < 300 || n > 400 {
		t.Errorf("1s interval: maxFrames = %d, want a bit over 300", n)
	}
	if n := NewSampler("unused", 250*time.Millisecond, time.Minute).maxFrames; n < 1200 {
		t.Errorf("250ms interval: maxFrames = %d, want >= 1200 to cover 5 minutes", n)
	}
	if n := NewSampler("unused", time.Millisecond, time.Minute).maxFrames; n != maxHistoryFramesCap {
		t.Errorf("1ms interval: maxFrames = %d, want cap %d", n, maxHistoryFramesCap)
	}
}

func TestHistoryFrameBadTimestamp(t *testing.T) {
	s := NewSampler("unused", time.Second, time.Minute)
	for _, data := range []string{`{"cpu_active_ratio":0.1}`, `{"timestamp":null}`, `{"timestamp":"2026-01-01 00:00:00"}`} {
		f, err := historyFrame([]byte(data))
		if err == nil || f == nil {
			t.Fatalf("historyFrame(%s): frame=%v err=%v, want frame with error", data, f, err)
		}
		s.broadcast(context.Background(), event{name: "metrics", data: []byte(data), frame: f})
	}
	// 时间戳不可用的帧按收帧时间入缓冲，全量回放里不能缺。
	if n := len(s.History(time.Time{})); n != 3 {
		t.Fatalf("history = %d frames, want 3", n)
	}
}

func TestHistoryClockJumpBack(t *testing.T) {
	s := NewSampler("unused", time.Second, time.Minute)
	ctx := context.Background()
	for _, ts := range []string{"2026-01-01T10:00:00Z", "2026-01-01T10:00:01Z", "2026-01-01T09:00:00Z"} {
		data := []byte(`{"timestamp":"` + ts + `"}`)
		f, err := historyFrame(data)
		if err != nil {
			t.Fatal(err)
		}
		s.broadcast(ctx, event{name: "metrics", data: data, frame: f})
	}
	hist := s.History(time.Time{})
	if len(hist) != 1 || !strings.Contains(string(hist[0]), "09:00:00") {
		t.Fatalf("after clock jump back history = %s, want only the 09:00 frame", hist)
	}
}
