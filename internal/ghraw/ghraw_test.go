package ghraw

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestFetchAsksAgainOnlyWhenGitHubIsBusy(t *testing.T) {
	oldHost, oldPause := host, firstPause
	t.Cleanup(func() { host, firstPause = oldHost, oldPause })
	firstPause = time.Millisecond

	for _, c := range []struct {
		name     string
		answers  []int // the last one repeats
		requests int
		ok       bool
	}{
		{"busy, then there", []int{503, 429, 200}, 3, true},
		{"missing", []int{404}, 1, false},
		{"busy for good", []int{503}, attempts, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			requests := 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/owner/repo/abc/dir/file" {
					t.Errorf("asked for %s", r.URL.Path)
				}
				w.WriteHeader(c.answers[min(requests, len(c.answers)-1)])
				requests++
				w.Write([]byte("text"))
			}))
			defer server.Close()
			host = server.URL
			data, err := Fetch(context.Background(), "owner/repo", "abc", "dir/file")
			if (err == nil) != c.ok || (c.ok && string(data) != "text") {
				t.Errorf("got %q, %v", data, err)
			}
			if requests != c.requests {
				t.Errorf("%d requests, want %d", requests, c.requests)
			}
		})
	}
}

func TestFetchOutOfTimeSaysWhatGitHubAnswered(t *testing.T) {
	oldHost, oldPause := host, firstPause
	t.Cleanup(func() { host, firstPause = oldHost, oldPause })
	firstPause = time.Hour
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer server.Close()
	host = server.URL

	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	_, err := Fetch(ctx, "owner/repo", "abc", "dir/file")
	if err == nil || !strings.Contains(err.Error(), "503") {
		t.Errorf("got %v, want the 503", err)
	}
}
