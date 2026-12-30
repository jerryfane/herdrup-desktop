package siteproxy

import (
	"net/http"
	"net/netip"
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
	httpOnly  bool
	hasExpiry bool
	expiresAt time.Time
	created   uint64 // when it was first set; a refresh keeps it (RFC 6265 section 5.3)
	written   uint64 // when it was last set
}

// tabCookieJar is an in-memory per-tab cookie jar for upstream agent servers.
// It keeps all upstream cookies inside the proxy so that:
//   - No Set-Cookie header ever reaches the webview (preventing cross-tab leaks
//     across 127.0.0.1:<port> since browsers do not isolate cookies by port).
//   - Browser Cookie headers are stripped and only this tab's jar is forwarded.
//   - Cookies disappear immediately when the tab closes.
type tabCookieJar struct {
	mu         sync.Mutex
	cookies    map[cookieKey]storedCookie
	seq        uint64
	publicHost string
}

// cookieKey is a cookie's identity (RFC 6265 section 5.3): expiring a parent
// domain's cookie leaves the host's own one of the same name and path alone.
type cookieKey struct {
	name   string
	domain string // "" for a host-only cookie
	path   string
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
		j.storeCookieLocked(reqPath, c, false, now)
	}
}

// setFromJS applies a single document.cookie assignment from page script.
// Per RFC 6265 §5.3, scripts cannot overwrite or delete an existing HttpOnly
// cookie, and the HttpOnly attribute is ignored when set from script.
func (j *tabCookieJar) setFromJS(reqPath string, rawCookie string, now time.Time) {
	rawCookie = strings.TrimSpace(rawCookie)
	if rawCookie == "" {
		return
	}
	parsed := (&http.Response{Header: http.Header{"Set-Cookie": {rawCookie}}}).Cookies()
	if len(parsed) == 0 {
		return
	}

	j.mu.Lock()
	defer j.mu.Unlock()
	j.storeCookieLocked(reqPath, parsed[0], true, now)
}

func (j *tabCookieJar) storeCookieLocked(reqPath string, c *http.Cookie, fromScript bool, now time.Time) {
	if c == nil || c.Name == "" {
		return
	}
	if !j.allowsDomain(c.Domain) {
		return
	}
	path := c.Path
	if path == "" || !strings.HasPrefix(path, "/") {
		path = defaultCookiePath(reqPath)
	}
	key := cookieKey{name: c.Name, domain: j.cookieDomain(c.Domain), path: path}

	if fromScript {
		if existing, ok := j.cookies[key]; ok && existing.httpOnly {
			// Script must never read, overwrite, or delete an HttpOnly cookie.
			return
		}
	}

	// Go's net/http parser sets MaxAge < 0 for Max-Age <= 0 (deletion).
	if c.MaxAge < 0 {
		delete(j.cookies, key)
		return
	}

	var hasExpiry bool
	var expiresAt time.Time
	if c.MaxAge > 0 {
		hasExpiry = true
		expiresAt = now.Add(time.Duration(c.MaxAge) * time.Second)
	} else if !c.Expires.IsZero() {
		if !c.Expires.After(now) {
			delete(j.cookies, key)
			return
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
	created := j.seq
	if old, ok := j.cookies[key]; ok && (!old.hasExpiry || old.expiresAt.After(now)) {
		created = old.created
	}
	j.cookies[key] = storedCookie{
		name:      c.Name,
		value:     c.Value,
		path:      path,
		httpOnly:  !fromScript && c.HttpOnly,
		hasExpiry: hasExpiry,
		expiresAt: expiresAt,
		created:   created,
		written:   j.seq,
	}
}

// jsCookieHeader returns the document.cookie string (non-HttpOnly cookies only)
// matching reqPath at time now.
func (j *tabCookieJar) jsCookieHeader(reqPath string, now time.Time) string {
	return j.cookieHeaderFiltered(reqPath, now, false)
}

func (j *tabCookieJar) cookieHeader(reqPath string, now time.Time) string {
	return j.cookieHeaderFiltered(reqPath, now, true)
}

func (j *tabCookieJar) cookieHeaderFiltered(reqPath string, now time.Time, includeHTTPOnly bool) string {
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
		if !includeHTTPOnly && c.httpOnly {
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
		return matched[i].created < matched[k].created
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
	var oldest uint64
	first := true
	for k, c := range j.cookies {
		if first || c.written < oldest {
			oldestKey = k
			oldest = c.written
			first = false
		}
	}
	if !first {
		delete(j.cookies, oldestKey)
	}
}

func normalizeCookieDomain(domain string) string {
	return strings.ToLower(strings.TrimPrefix(strings.TrimSpace(domain), "."))
}

// cookieDomain is the domain part of an allowed cookie's identity. localhost and
// IP addresses have no domain cookies: naming one there means the host itself.
func (j *tabCookieJar) cookieDomain(domain string) string {
	if j.publicHost == "" {
		return ""
	}
	if _, err := netip.ParseAddr(j.publicHost); err == nil {
		return ""
	}
	return normalizeCookieDomain(domain)
}

func (j *tabCookieJar) allowsDomain(domain string) bool {
	if domain == "" {
		return true
	}
	d := normalizeCookieDomain(domain)
	if j.publicHost == "" {
		return d == "localhost" || d == "127.0.0.1"
	}
	// A tab only ever serves one host. A matching parent domain never
	// broadens delivery to another host or another tab.
	if d == j.publicHost {
		return true
	}
	if _, err := netip.ParseAddr(j.publicHost); err == nil {
		return false
	}
	return strings.Contains(d, ".") && strings.HasSuffix(j.publicHost, "."+d)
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
