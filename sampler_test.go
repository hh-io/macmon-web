package main

import (
	"os"
	"path/filepath"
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
	if hist := s.History(); len(hist) == 0 {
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
		s.mu.Unlock()
		if stopped {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("sampler did not stop after idle timeout")
}
