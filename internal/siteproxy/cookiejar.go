package siteproxy

import (
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

const maxTabCookies = 256

type storedCookie struct {
	name      string
	value     string
	path      string
	hasExpiry bool
	expiresAt time.Time
	seq       uint64
}

// tabCookieJar is an in-memory per-tab cookie jar for upstream agent servers.
// It keeps all upstream cookies inside the proxy so that:
//   - No Set-Cookie header ever reaches the webview (preventing cross-tab leaks
//     across 127.0.0.1:<port> since browsers do not isolate cookies by port).
//   - Browser Cookie headers are stripped and only this tab's jar is forwarded.
//   - Cookies disappear immediately when the tab closes.
type tabCookieJar struct {
	mu      sync.Mutex
	cookies map[cookieKey]storedCookie
	seq     uint64
}

type cookieKey struct {
	name string
	path string
}

func newTabCookieJar() *tabCookieJar {
	return &tabCookieJar{
		cookies: make(map[cookieKey]storedCookie),
	}
}

func (j *tabCookieJar) storeFromHeaders(reqPath string, setCookies []string, now time.Time) {
	if len(setCookies) == 0 {
		return
	}
	parsed := (&http.Response{Header: http.Header{"Set-Cookie": setCookies}}).Cookies()
	if len(parsed) == 0 {
		return
	}

	j.mu.Lock()
	defer j.mu.Unlock()

	for _, c := range parsed {
		if c.Name == "" {
			continue
		}
		if !cookieDomainAllowedOnLoopback(c.Domain) {
			continue
		}
		path := c.Path
		if path == "" || !strings.HasPrefix(path, "/") {
			path = defaultCookiePath(reqPath)
		}
		key := cookieKey{name: c.Name, path: path}

		// Go's net/http parser sets MaxAge < 0 for Max-Age <= 0 (deletion).
		if c.MaxAge < 0 {
			delete(j.cookies, key)
			continue
		}

		var hasExpiry bool
		var expiresAt time.Time
		if c.MaxAge > 0 {
			hasExpiry = true
			expiresAt = now.Add(time.Duration(c.MaxAge) * time.Second)
		} else if !c.Expires.IsZero() {
			if !c.Expires.After(now) {
				delete(j.cookies, key)
				continue
			}
			hasExpiry = true
			expiresAt = c.Expires
		}

		// Evict expired cookies first if at capacity, then oldest entry.
		if _, exists := j.cookies[key]; !exists && len(j.cookies) >= maxTabCookies {
			j.pruneExpiredLocked(now)
			if len(j.cookies) >= maxTabCookies {
				j.evictOldestLocked()
			}
		}

		j.seq++
		j.cookies[key] = storedCookie{
			name:      c.Name,
			value:     c.Value,
			path:      path,
			hasExpiry: hasExpiry,
			expiresAt: expiresAt,
			seq:       j.seq,
		}
	}
}

func (j *tabCookieJar) cookieHeader(reqPath string, now time.Time) string {
	if reqPath == "" {
		reqPath = "/"
	}
	j.mu.Lock()
	defer j.mu.Unlock()

	if len(j.cookies) == 0 {
		return ""
	}
	var matched []storedCookie
	for k, c := range j.cookies {
		if c.hasExpiry && !c.expiresAt.After(now) {
			delete(j.cookies, k)
			continue
		}
		if cookiePathMatches(reqPath, c.path) {
			matched = append(matched, c)
		}
	}
	if len(matched) == 0 {
		return ""
	}
	sort.Slice(matched, func(i, k int) bool {
		if len(matched[i].path) != len(matched[k].path) {
			return len(matched[i].path) > len(matched[k].path)
		}
		return matched[i].seq < matched[k].seq
	})
	parts := make([]string, len(matched))
	for i, c := range matched {
		parts[i] = c.name + "=" + c.value
	}
	return strings.Join(parts, "; ")
}

func (j *tabCookieJar) pruneExpiredLocked(now time.Time) {
	for k, c := range j.cookies {
		if c.hasExpiry && !c.expiresAt.After(now) {
			delete(j.cookies, k)
		}
	}
}

func (j *tabCookieJar) evictOldestLocked() {
	var oldestKey cookieKey
	var oldestSeq uint64
	first := true
	for k, c := range j.cookies {
		if first || c.seq < oldestSeq {
			oldestKey = k
			oldestSeq = c.seq
			first = false
		}
	}
	if !first {
		delete(j.cookies, oldestKey)
	}
}

func cookieDomainAllowedOnLoopback(domain string) bool {
	d := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(domain), "."))
	return d == "" || d == "localhost" || d == "127.0.0.1"
}

// defaultCookiePath implements RFC 6265 section 5.1.4.
func defaultCookiePath(reqPath string) string {
	if reqPath == "" || !strings.HasPrefix(reqPath, "/") {
		return "/"
	}
	idx := strings.LastIndexByte(reqPath, '/')
	if idx <= 0 {
		return "/"
	}
	return reqPath[:idx]
}

// cookiePathMatches implements RFC 6265 section 5.1.4 path-match.
func cookiePathMatches(reqPath, cookiePath string) bool {
	if reqPath == cookiePath {
		return true
	}
	if !strings.HasPrefix(reqPath, cookiePath) {
		return false
	}
	if strings.HasSuffix(cookiePath, "/") {
		return true
	}
	return len(reqPath) > len(cookiePath) && reqPath[len(cookiePath)] == '/'
}
