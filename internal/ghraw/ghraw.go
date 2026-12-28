// Package ghraw reads files of public GitHub repositories at a commit.
package ghraw

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"time"
)

const attempts = 5

var (
	host = "https://raw.githubusercontent.com"
	// firstPause doubles after every failed attempt.
	firstPause = 2 * time.Second
	client     = &http.Client{Timeout: time.Minute}
)

// Fetch reads path in repo at commit. GitHub now and then answers CI runners
// with 503 or 429 for a few seconds, so those are asked again.
// When ctx ends during a pause, the error is GitHub's last answer.
func Fetch(ctx context.Context, repo, commit, path string) ([]byte, error) {
	url := fmt.Sprintf("%s/%s/%s/%s", host, repo, commit, path)
	pause := firstPause
	for attempt := 1; ; attempt++ {
		data, again, err := get(ctx, url)
		if err == nil || !again || attempt == attempts {
			return data, err
		}
		select {
		case <-ctx.Done():
			return nil, err
		case <-time.After(pause):
		}
		pause *= 2
	}
}

// get reports whether a failed request is worth another attempt.
func get(ctx context.Context, url string) (data []byte, again bool, err error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, false, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, true, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		again = resp.StatusCode >= 500 || resp.StatusCode == http.StatusTooManyRequests
		return nil, again, fmt.Errorf("GET %s: %s", url, resp.Status)
	}
	data, err = io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	return data, err != nil, err
}
