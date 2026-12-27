package siteproxytest

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/jerryfane/herdrup-desktop/internal/siteproxy"
)

const maxWSFrameBytes = 4 << 20

// FakeHerdr implements siteproxy.Backend speaking SITE-API.md against real
// local test web servers (HTTP/1.1 + SSE + WebSocket). Test-only package.
type FakeHerdr struct {
	mu           sync.Mutex
	sites        map[string]fakeSiteEntry
	revision     uint64
	herdrPorts   map[uint16]bool
	callerRole   string // "owner" | "owner_chat" | "guest" | "guest_sites" | "federation"
	activeCancel map[string][]context.CancelFunc
	closedSites  map[string]int
	chunkSize    int
	maxRespBytes int64
}

type fakeSiteEntry struct {
	info siteproxy.SiteInfo
	ip   string
}

func randomHex(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func NewFakeHerdr() *FakeHerdr {
	return &FakeHerdr{
		sites:        make(map[string]fakeSiteEntry),
		herdrPorts:   make(map[uint16]bool),
		callerRole:   "owner",
		activeCancel: make(map[string][]context.CancelFunc),
		closedSites:  make(map[string]int),
		chunkSize:    32 * 1024,
		maxRespBytes: 25 << 20,
	}
}

func (f *FakeHerdr) SetCallerRole(role string) {
	f.mu.Lock()
	f.callerRole = role
	f.mu.Unlock()
}

func (f *FakeHerdr) AddHerdrPort(port uint16) {
	f.mu.Lock()
	f.herdrPorts[port] = true
	f.mu.Unlock()
}

func (f *FakeHerdr) RegisterSite(paneID string, port uint16, process, source string) siteproxy.SiteInfo {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.revision++
	if source == "" {
		source = "process_tree"
	}
	info := siteproxy.SiteInfo{
		ID:            "site_" + randomHex(8),
		PaneID:        paneID,
		Port:          port,
		Scheme:        "http",
		HostLabel:     fmt.Sprintf("localhost:%d", port),
		PID:           4242,
		Process:       process,
		StartedUnixMs: time.Now().UnixMilli(),
		Source:        source,
	}
	f.sites[info.ID] = fakeSiteEntry{info: info, ip: "127.0.0.1"}
	return info
}

func (f *FakeHerdr) ClosedCount(siteID string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.closedSites[siteID]
}

func (f *FakeHerdr) checkSiteAccessLocked() error {
	switch f.callerRole {
	case "owner", "owner_chat", "guest_sites":
		return nil
	case "guest":
		return &siteproxy.WireError{Code: "guest_forbidden", Message: "site sharing is disabled for this guest"}
	case "federation":
		return &siteproxy.WireError{Code: "federation_forbidden", Message: "sites are not available over federation"}
	default:
		return &siteproxy.WireError{Code: "owner_forbidden", Message: "unauthorized caller"}
	}
}

func (f *FakeHerdr) ListSites(_ context.Context, target string) (siteproxy.ListResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if err := f.checkSiteAccessLocked(); err != nil {
		return siteproxy.ListResult{}, err
	}
	var list []siteproxy.SiteInfo
	for _, entry := range f.sites {
		if target != "" && entry.info.PaneID != target {
			continue
		}
		list = append(list, entry.info)
	}
	return siteproxy.ListResult{Type: "sites", Sites: list, Revision: f.revision}, nil
}

func (f *FakeHerdr) OpenPort(_ context.Context, paneID string, port uint16) (siteproxy.OpenPortResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	switch f.callerRole {
	case "owner":
	case "owner_chat":
		return siteproxy.OpenPortResult{}, &siteproxy.WireError{Code: "owner_forbidden", Message: "site.open_port requires terminal scope"}
	case "guest", "guest_sites":
		return siteproxy.OpenPortResult{}, &siteproxy.WireError{Code: "guest_forbidden", Message: "guests cannot open arbitrary ports"}
	case "federation":
		return siteproxy.OpenPortResult{}, &siteproxy.WireError{Code: "federation_forbidden", Message: "federation cannot open ports"}
	default:
		return siteproxy.OpenPortResult{}, &siteproxy.WireError{Code: "owner_forbidden", Message: "forbidden"}
	}
	if port == 0 || f.herdrPorts[port] {
		return siteproxy.OpenPortResult{}, &siteproxy.WireError{Code: "site_port_forbidden", Message: "port is forbidden"}
	}
	f.revision++
	info := siteproxy.SiteInfo{
		ID:            "site_" + randomHex(8),
		PaneID:        paneID,
		Port:          port,
		Scheme:        "http",
		HostLabel:     fmt.Sprintf("localhost:%d", port),
		StartedUnixMs: time.Now().UnixMilli(),
		Source:        "owner_port",
	}
	f.sites[info.ID] = fakeSiteEntry{info: info, ip: "127.0.0.1"}
	return siteproxy.OpenPortResult{Type: "site_opened", Site: info, Revision: f.revision}, nil
}

func (f *FakeHerdr) lookupSite(paneID, siteID string) (fakeSiteEntry, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if err := f.checkSiteAccessLocked(); err != nil {
		return fakeSiteEntry{}, err
	}
	entry, ok := f.sites[siteID]
	if !ok || (paneID != "" && entry.info.PaneID != paneID) {
		return fakeSiteEntry{}, &siteproxy.WireError{Code: "site_not_found", Message: "site not found"}
	}
	return entry, nil
}

func (f *FakeHerdr) trackTunnel(siteID string, cancel context.CancelFunc) {
	f.mu.Lock()
	f.activeCancel[siteID] = append(f.activeCancel[siteID], cancel)
	f.mu.Unlock()
}

func (f *FakeHerdr) HTTPStream(ctx context.Context, params siteproxy.HTTPStreamParams) (siteproxy.HTTPStream, error) {
	entry, err := f.lookupSite(params.PaneID, params.SiteID)
	if err != nil {
		return nil, err
	}

	var reqBody io.Reader
	if params.BodyBase64 != nil && *params.BodyBase64 != "" {
		raw, err := base64.StdEncoding.DecodeString(*params.BodyBase64)
		if err != nil {
			return nil, &siteproxy.WireError{Code: "invalid_request", Message: "bad body_base64"}
		}
		reqBody = strings.NewReader(string(raw))
	}

	reqPath := params.Path
	if !strings.HasPrefix(reqPath, "/") {
		reqPath = "/" + reqPath
	}
	targetURL := fmt.Sprintf("http://%s:%d%s", entry.ip, entry.info.Port, reqPath)

	tunnelCtx, tunnelCancel := context.WithCancel(ctx)
	f.trackTunnel(params.SiteID, tunnelCancel)

	req, err := http.NewRequestWithContext(tunnelCtx, params.Method, targetURL, reqBody)
	if err != nil {
		tunnelCancel()
		return nil, &siteproxy.WireError{Code: "site_upstream_failed", Message: err.Error()}
	}
	req.Host = fmt.Sprintf("localhost:%d", entry.info.Port)
	for _, h := range params.Headers {
		req.Header.Add(h.Name, h.Value)
	}

	// Never follow redirects, and disable automatic gzip decompression (SITE-API.md & §8.8).
	client := &http.Client{
		Transport: &http.Transport{
			DisableCompression: true,
			DialContext: (&net.Dialer{
				Timeout: 3 * time.Second,
			}).DialContext,
			ResponseHeaderTimeout: 15 * time.Second,
		},
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	resp, err := client.Do(req)
	if err != nil {
		tunnelCancel()
		return nil, &siteproxy.WireError{Code: "site_upstream_failed", Message: err.Error()}
	}

	var headers []siteproxy.SiteHeader
	var extRedirect *string
	for k, vals := range resp.Header {
		lower := strings.ToLower(k)
		for _, v := range vals {
			if lower == "location" && resp.StatusCode >= 300 && resp.StatusCode < 400 {
				rewritten, isExternal := rewriteSiteLocation(v, entry.info.Port)
				if isExternal {
					extRedirect = &rewritten
					continue
				}
				v = rewritten
			}
			headers = append(headers, siteproxy.SiteHeader{Name: lower, Value: v})
		}
	}

	if extRedirect != nil {
		_ = resp.Body.Close()
		stream := &fakeHTTPStream{
			opened: siteproxy.HTTPStreamOpened{
				Type:             "site_http_stream_opened",
				Status:           resp.StatusCode,
				Headers:          headers,
				ExternalRedirect: extRedirect,
			},
			cancel: tunnelCancel,
		}
		stream.done.Store(true)
		return stream, nil
	}

	maxBytes := f.maxRespBytes
	if params.Download {
		maxBytes = 0 // Unlimited for user-initiated downloads (§8.8).
	} else if params.MaxBodyBytes != nil && *params.MaxBodyBytes > 0 {
		maxBytes = *params.MaxBodyBytes
	}

	return &fakeHTTPStream{
		opened: siteproxy.HTTPStreamOpened{
			Type:    "site_http_stream_opened",
			Status:  resp.StatusCode,
			Headers: headers,
		},
		body:      resp.Body,
		chunkSize: f.chunkSize,
		maxBytes:  maxBytes,
		cancel:    tunnelCancel,
	}, nil
}

type fakeHTTPStream struct {
	opened    siteproxy.HTTPStreamOpened
	body      io.ReadCloser
	chunkSize int
	maxBytes  int64
	sent      int64
	done      atomic.Bool // Close may run while NextFrame reads
	cancel    context.CancelFunc
}

func (s *fakeHTTPStream) Opened() siteproxy.HTTPStreamOpened { return s.opened }

func (s *fakeHTTPStream) NextFrame(_ context.Context) (siteproxy.HTTPStreamFrame, error) {
	if s.done.Load() {
		return siteproxy.HTTPStreamFrame{}, io.EOF
	}
	buf := make([]byte, s.chunkSize)
	n, err := s.body.Read(buf)
	if n > 0 {
		if s.maxBytes > 0 && s.sent+int64(n) > s.maxBytes {
			keep := int(s.maxBytes - s.sent)
			if keep > 0 {
				s.sent += int64(keep)
				s.done.Store(true)
				return siteproxy.HTTPStreamFrame{
					Type:       "chunk",
					DataBase64: base64.StdEncoding.EncodeToString(buf[:keep]),
				}, nil
			}
			s.done.Store(true)
			return siteproxy.HTTPStreamFrame{Type: "end", BytesSent: s.sent, Truncated: true}, nil
		}
		s.sent += int64(n)
		return siteproxy.HTTPStreamFrame{
			Type:       "chunk",
			DataBase64: base64.StdEncoding.EncodeToString(buf[:n]),
		}, nil
	}
	if err != nil {
		s.done.Store(true)
		if errors.Is(err, io.EOF) {
			return siteproxy.HTTPStreamFrame{Type: "end", BytesSent: s.sent, Truncated: false}, nil
		}
		return siteproxy.HTTPStreamFrame{
			Type:  "error",
			Error: &siteproxy.WireError{Code: "site_closed", Message: err.Error()},
		}, nil
	}
	return siteproxy.HTTPStreamFrame{Type: "end", BytesSent: s.sent}, nil
}

func (s *fakeHTTPStream) Close() error {
	s.done.Store(true)
	if s.cancel != nil {
		s.cancel()
	}
	if s.body != nil {
		return s.body.Close()
	}
	return nil
}

func (f *FakeHerdr) OpenWS(ctx context.Context, params siteproxy.WSOpenParams) (siteproxy.WSTunnel, error) {
	entry, err := f.lookupSite(params.PaneID, params.SiteID)
	if err != nil {
		return nil, err
	}
	reqPath := params.Path
	if !strings.HasPrefix(reqPath, "/") {
		reqPath = "/" + reqPath
	}
	wsURL := fmt.Sprintf("ws://%s:%d%s", entry.ip, entry.info.Port, reqPath)

	tunnelCtx, tunnelCancel := context.WithCancel(ctx)
	f.trackTunnel(params.SiteID, tunnelCancel)

	hdr := http.Header{}
	hdr.Set("Origin", fmt.Sprintf("http://localhost:%d", entry.info.Port))
	for _, h := range params.Headers {
		if strings.EqualFold(h.Name, "origin") {
			continue
		}
		hdr.Add(h.Name, h.Value)
	}

	conn, _, err := websocket.Dial(tunnelCtx, wsURL, &websocket.DialOptions{
		HTTPHeader:   hdr,
		Subprotocols: params.Subprotocols,
		Host:         fmt.Sprintf("localhost:%d", entry.info.Port),
	})
	if err != nil {
		tunnelCancel()
		return nil, &siteproxy.WireError{Code: "site_upstream_failed", Message: err.Error()}
	}
	conn.SetReadLimit(maxWSFrameBytes)

	return &fakeWSTunnel{
		opened: siteproxy.WSOpened{
			Type:     "site_ws_opened",
			Protocol: conn.Subprotocol(),
		},
		conn:   conn,
		cancel: tunnelCancel,
	}, nil
}

type fakeWSTunnel struct {
	opened siteproxy.WSOpened
	conn   *websocket.Conn
	cancel context.CancelFunc
	closed atomic.Bool
}

func (t *fakeWSTunnel) Opened() siteproxy.WSOpened { return t.opened }

func (t *fakeWSTunnel) ReadFrame(ctx context.Context) (siteproxy.WSFrame, error) {
	typ, data, err := t.conn.Read(ctx)
	if err != nil {
		return siteproxy.WSFrame{}, err
	}
	if typ == websocket.MessageText {
		return siteproxy.WSFrame{Op: "text", Data: string(data)}, nil
	}
	enc := base64.StdEncoding.EncodeToString(data)
	return siteproxy.WSFrame{Op: "binary", DataBase64: &enc}, nil
}

func (t *fakeWSTunnel) WriteFrame(ctx context.Context, frame siteproxy.WSFrame) error {
	switch frame.Op {
	case "text":
		return t.conn.Write(ctx, websocket.MessageText, []byte(frame.Data))
	case "binary":
		var raw []byte
		if frame.DataBase64 != nil {
			raw, _ = base64.StdEncoding.DecodeString(*frame.DataBase64)
		}
		return t.conn.Write(ctx, websocket.MessageBinary, raw)
	case "close":
		return t.conn.Close(websocket.StatusNormalClosure, frame.Reason)
	default:
		return nil
	}
}

func (t *fakeWSTunnel) Close() error {
	if t.closed.Swap(true) {
		return nil
	}
	if t.cancel != nil {
		t.cancel()
	}
	return t.conn.Close(websocket.StatusGoingAway, "closed")
}

func (f *FakeHerdr) CloseSite(_ context.Context, _ string, siteID string) (siteproxy.CloseResult, error) {
	f.mu.Lock()
	cancels := f.activeCancel[siteID]
	delete(f.activeCancel, siteID)
	f.closedSites[siteID]++
	if entry, ok := f.sites[siteID]; ok && entry.info.Source == "owner_port" {
		delete(f.sites, siteID)
	}
	f.mu.Unlock()

	for _, c := range cancels {
		c()
	}
	return siteproxy.CloseResult{Type: "site_closed", ClosedTunnels: len(cancels)}, nil
}

func rewriteSiteLocation(raw string, port uint16) (string, bool) {
	u, err := url.Parse(raw)
	if err != nil {
		return raw, true
	}
	if !u.IsAbs() {
		return raw, false
	}
	if u.Scheme == "http" {
		host := u.Hostname()
		p := u.Port()
		if (host == "127.0.0.1" || host == "::1" || strings.EqualFold(host, "localhost")) &&
			p == strconv.Itoa(int(port)) {
			rel := u.RequestURI()
			if !strings.HasPrefix(rel, "/") {
				rel = "/" + rel
			}
			return rel, false
		}
	}
	return raw, true
}
