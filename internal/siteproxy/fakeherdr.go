package siteproxy

import (
	"context"
	"encoding/base64"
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
)

// FakeHerdr implements Backend speaking SITE-API.md against real local test web
// servers (HTTP/1.1 + SSE + WebSocket). Enforces loopback-only dialing, opaque
// site_id lookup, no redirect following (returns external_redirect), guest
// share_sites gate, owner/TERMINAL site.open_port gate, and herdr-port refusal.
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
	info SiteInfo
	ip   string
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

func (f *FakeHerdr) RegisterSite(paneID string, port uint16, process, source string) SiteInfo {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.revision++
	if source == "" {
		source = "process_tree"
	}
	info := SiteInfo{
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
		return &WireError{Code: "guest_forbidden", Message: "site sharing is disabled for this guest"}
	case "federation":
		return &WireError{Code: "federation_forbidden", Message: "sites are not available over federation"}
	default:
		return &WireError{Code: "owner_forbidden", Message: "unauthorized caller"}
	}
}

func (f *FakeHerdr) ListSites(_ context.Context, target string) (ListResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if err := f.checkSiteAccessLocked(); err != nil {
		return ListResult{}, err
	}
	var list []SiteInfo
	for _, entry := range f.sites {
		if target != "" && entry.info.PaneID != target {
			continue
		}
		list = append(list, entry.info)
	}
	return ListResult{Type: "sites", Sites: list, Revision: f.revision}, nil
}

func (f *FakeHerdr) OpenPort(_ context.Context, paneID string, port uint16) (OpenPortResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	switch f.callerRole {
	case "owner":
	case "owner_chat":
		return OpenPortResult{}, &WireError{Code: "owner_forbidden", Message: "site.open_port requires terminal scope"}
	case "guest", "guest_sites":
		return OpenPortResult{}, &WireError{Code: "guest_forbidden", Message: "guests cannot open arbitrary ports"}
	case "federation":
		return OpenPortResult{}, &WireError{Code: "federation_forbidden", Message: "federation cannot open ports"}
	default:
		return OpenPortResult{}, &WireError{Code: "owner_forbidden", Message: "forbidden"}
	}
	if port == 0 || f.herdrPorts[port] {
		return OpenPortResult{}, &WireError{Code: "site_port_forbidden", Message: "port is forbidden"}
	}
	f.revision++
	info := SiteInfo{
		ID:            "site_" + randomHex(8),
		PaneID:        paneID,
		Port:          port,
		Scheme:        "http",
		HostLabel:     fmt.Sprintf("localhost:%d", port),
		StartedUnixMs: time.Now().UnixMilli(),
		Source:        "owner_port",
	}
	f.sites[info.ID] = fakeSiteEntry{info: info, ip: "127.0.0.1"}
	return OpenPortResult{Type: "site_opened", Site: info, Revision: f.revision}, nil
}

func (f *FakeHerdr) lookupSite(paneID, siteID string) (fakeSiteEntry, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if err := f.checkSiteAccessLocked(); err != nil {
		return fakeSiteEntry{}, err
	}
	entry, ok := f.sites[siteID]
	if !ok || (paneID != "" && entry.info.PaneID != paneID) {
		return fakeSiteEntry{}, &WireError{Code: "site_not_found", Message: "site not found"}
	}
	return entry, nil
}

func (f *FakeHerdr) trackTunnel(siteID string, cancel context.CancelFunc) {
	f.mu.Lock()
	f.activeCancel[siteID] = append(f.activeCancel[siteID], cancel)
	f.mu.Unlock()
}

func (f *FakeHerdr) HTTPStream(ctx context.Context, params HTTPStreamParams, _ io.Reader) (HTTPStream, error) {
	entry, err := f.lookupSite(params.PaneID, params.SiteID)
	if err != nil {
		return nil, err
	}

	var reqBody io.Reader
	if params.BodyBase64 != nil && *params.BodyBase64 != "" {
		raw, err := base64.StdEncoding.DecodeString(*params.BodyBase64)
		if err != nil {
			return nil, &WireError{Code: "invalid_request", Message: "bad body_base64"}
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
		return nil, &WireError{Code: "site_upstream_failed", Message: err.Error()}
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
		return nil, &WireError{Code: "site_upstream_failed", Message: err.Error()}
	}

	var headers []SiteHeader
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
			headers = append(headers, SiteHeader{Name: lower, Value: v})
		}
	}

	if extRedirect != nil {
		_ = resp.Body.Close()
		return &fakeHTTPStream{
			opened: HTTPStreamOpened{
				Type:             "site_http_stream_opened",
				Status:           resp.StatusCode,
				Headers:          headers,
				ExternalRedirect: extRedirect,
			},
			done:   true,
			cancel: tunnelCancel,
		}, nil
	}

	maxBytes := f.maxRespBytes
	if params.Download {
		maxBytes = 0 // Unlimited for user-initiated downloads (§8.8).
	} else if params.MaxBodyBytes != nil && *params.MaxBodyBytes > 0 {
		maxBytes = *params.MaxBodyBytes
	}

	return &fakeHTTPStream{
		opened: HTTPStreamOpened{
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
	opened    HTTPStreamOpened
	body      io.ReadCloser
	chunkSize int
	maxBytes  int64
	sent      int64
	done      bool
	cancel    context.CancelFunc
}

func (s *fakeHTTPStream) Opened() HTTPStreamOpened { return s.opened }

func (s *fakeHTTPStream) NextFrame(_ context.Context) (HTTPStreamFrame, error) {
	if s.done {
		return HTTPStreamFrame{}, io.EOF
	}
	buf := make([]byte, s.chunkSize)
	n, err := s.body.Read(buf)
	if n > 0 {
		if s.maxBytes > 0 && s.sent+int64(n) > s.maxBytes {
			keep := int(s.maxBytes - s.sent)
			if keep > 0 {
				s.sent += int64(keep)
				s.done = true
				return HTTPStreamFrame{
					Type:       "chunk",
					DataBase64: base64.StdEncoding.EncodeToString(buf[:keep]),
				}, nil
			}
			s.done = true
			return HTTPStreamFrame{Type: "end", BytesSent: s.sent, Truncated: true}, nil
		}
		s.sent += int64(n)
		return HTTPStreamFrame{
			Type:       "chunk",
			DataBase64: base64.StdEncoding.EncodeToString(buf[:n]),
		}, nil
	}
	if err != nil {
		s.done = true
		if errors.Is(err, io.EOF) {
			return HTTPStreamFrame{Type: "end", BytesSent: s.sent, Truncated: false}, nil
		}
		return HTTPStreamFrame{
			Type:  "error",
			Error: &WireError{Code: "site_closed", Message: err.Error()},
		}, nil
	}
	return HTTPStreamFrame{Type: "end", BytesSent: s.sent}, nil
}

func (s *fakeHTTPStream) Close() error {
	s.done = true
	if s.cancel != nil {
		s.cancel()
	}
	if s.body != nil {
		return s.body.Close()
	}
	return nil
}

func (f *FakeHerdr) OpenWS(ctx context.Context, params WSOpenParams) (WSTunnel, error) {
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
		hdr.Add(h.Name, h.Value)
	}

	conn, _, err := websocket.Dial(tunnelCtx, wsURL, &websocket.DialOptions{
		HTTPHeader:   hdr,
		Subprotocols: params.Subprotocols,
		Host:         fmt.Sprintf("localhost:%d", entry.info.Port),
	})
	if err != nil {
		tunnelCancel()
		return nil, &WireError{Code: "site_upstream_failed", Message: err.Error()}
	}
	conn.SetReadLimit(maxWSFrameBytes)

	return &fakeWSTunnel{
		opened: WSOpened{
			Type:     "site_ws_opened",
			Protocol: conn.Subprotocol(),
		},
		conn:   conn,
		cancel: tunnelCancel,
	}, nil
}

type fakeWSTunnel struct {
	opened WSOpened
	conn   *websocket.Conn
	cancel context.CancelFunc
	closed atomic.Bool
}

func (t *fakeWSTunnel) Opened() WSOpened { return t.opened }

func (t *fakeWSTunnel) ReadFrame(ctx context.Context) (WSFrame, error) {
	typ, data, err := t.conn.Read(ctx)
	if err != nil {
		return WSFrame{}, err
	}
	if typ == websocket.MessageText {
		return WSFrame{Op: "text", Data: string(data)}, nil
	}
	enc := base64.StdEncoding.EncodeToString(data)
	return WSFrame{Op: "binary", DataBase64: &enc}, nil
}

func (t *fakeWSTunnel) WriteFrame(ctx context.Context, frame WSFrame) error {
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

func (f *FakeHerdr) CloseSite(_ context.Context, _ string, siteID string) (CloseResult, error) {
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
	return CloseResult{Type: "site_closed", ClosedTunnels: len(cancels)}, nil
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
