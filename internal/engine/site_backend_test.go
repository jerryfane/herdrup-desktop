package engine

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/siteproxy"
)

type fakeSiteDuplex struct {
	written [][]byte
	readCh  chan []byte
	closed  bool
	onWrite func(line []byte)
}

func newFakeSiteDuplex(lines ...string) *fakeSiteDuplex {
	ch := make(chan []byte, len(lines)+4)
	for _, l := range lines {
		ch <- []byte(l)
	}
	return &fakeSiteDuplex{readCh: ch}
}

func (d *fakeSiteDuplex) Next() ([]byte, error) {
	line, ok := <-d.readCh
	if !ok {
		return nil, io.EOF
	}
	return line, nil
}

func (d *fakeSiteDuplex) WriteLine(line []byte) error {
	cp := append([]byte(nil), line...)
	d.written = append(d.written, cp)
	if d.onWrite != nil {
		d.onWrite(cp)
	}
	return nil
}

func (d *fakeSiteDuplex) CloseWrite() error { return nil }
func (d *fakeSiteDuplex) Close() error {
	if !d.closed {
		d.closed = true
		close(d.readCh)
	}
	return nil
}

type fakeSiteTransport struct {
	siteProxyCap bool
	calls        []string
	openStreamFn func(method string, params any) (Stream, error)
	openDuplexFn func() (Duplex, error)
}

func (f *fakeSiteTransport) Call(_ context.Context, method string, params, result any) error {
	f.calls = append(f.calls, method)
	switch method {
	case "ping":
		raw, _ := json.Marshal(map[string]any{
			"type":     "pong",
			"version":  "1.2.3",
			"protocol": 22,
			"capabilities": map[string]bool{
				"site_proxy": f.siteProxyCap,
			},
		})
		return json.Unmarshal(raw, result)
	case "site.list":
		return json.Unmarshal([]byte(`{"type":"sites","sites":[{"id":"site_1","pane_id":"w1:p1","port":5173,"scheme":"http","host_label":"localhost:5173","source":"process_tree"}],"revision":3}`), result)
	case "site.open_port":
		return json.Unmarshal([]byte(`{"type":"site_opened","site":{"id":"site_2","pane_id":"w1:p1","port":8080,"scheme":"http","host_label":"localhost:8080","source":"owner_port"},"revision":4}`), result)
	case "site.close":
		return json.Unmarshal([]byte(`{"type":"site_closed","closed_tunnels":2}`), result)
	}
	return &bridge.APIError{Code: "unknown_method", Message: method}
}

func (f *fakeSiteTransport) OpenStream(_ context.Context, method string, params any) (Stream, error) {
	f.calls = append(f.calls, method)
	if f.openStreamFn != nil {
		return f.openStreamFn(method, params)
	}
	return nil, errors.New("unexpected OpenStream")
}

func (f *fakeSiteTransport) OpenDuplex(_ context.Context) (Duplex, error) {
	if f.openDuplexFn != nil {
		return f.openDuplexFn()
	}
	return nil, errors.New("unexpected OpenDuplex")
}

func (f *fakeSiteTransport) Done() <-chan struct{} { return make(chan struct{}) }

func TestSiteBackend_CapabilityGated(t *testing.T) {
	tr := &fakeSiteTransport{siteProxyCap: false}
	c := NewApp(tr)
	b := c.SiteBackend()

	_, err := b.ListSites(context.Background(), "w1:p1")
	var unsup *ErrUnsupported
	if !errors.As(err, &unsup) {
		t.Fatalf("expected ErrUnsupported when site_proxy=false, got %v", err)
	}
	if c.CachedSiteProxy() {
		t.Fatal("CachedSiteProxy should be false")
	}
}

func TestSiteBackend_ListOpenCloseAndStream(t *testing.T) {
	var duplexes []*fakeSiteDuplex
	tr := &fakeSiteTransport{
		siteProxyCap: true,
		openStreamFn: func(method string, _ any) (Stream, error) {
			d := newFakeSiteDuplex(
				`{"id":"1","result":{"type":"site_http_stream_opened","status":200,"headers":[{"name":"content-type","value":"text/plain"}]}}`,
				`{"type":"chunk","data_base64":"`+base64.StdEncoding.EncodeToString([]byte("hello "))+`"}`,
				`{"type":"chunk","data_base64":"`+base64.StdEncoding.EncodeToString([]byte("world"))+`"}`,
				`{"type":"end","bytes_sent":11,"truncated":false}`,
			)
			return d, nil
		},
		openDuplexFn: func() (Duplex, error) {
			d := newFakeSiteDuplex(
				`{"id":"2","result":{"type":"site_ws_opened","protocol":"hmr"}}`,
				`{"op":"text","data":"connected"}`,
			)
			duplexes = append(duplexes, d)
			return d, nil
		},
	}
	c := NewApp(tr)
	b := c.SiteBackend()

	list, err := b.ListSites(context.Background(), "w1:p1")
	if err != nil || len(list.Sites) != 1 || list.Sites[0].ID != "site_1" {
		t.Fatalf("ListSites: %+v, err=%v", list, err)
	}
	if !c.CachedSiteProxy() {
		t.Fatal("CachedSiteProxy should be true after ping")
	}

	openedPort, err := b.OpenPort(context.Background(), "w1:p1", 8080)
	if err != nil || openedPort.Site.Port != 8080 {
		t.Fatalf("OpenPort: %+v, err=%v", openedPort, err)
	}

	// GET HTTP stream (no body -> uses OpenStream).
	hs, err := b.HTTPStream(context.Background(), siteproxy.HTTPStreamParams{
		PaneID: "w1:p1",
		SiteID: "site_1",
		Method: "GET",
		Path:   "/",
	}, nil)
	if err != nil {
		t.Fatalf("HTTPStream: %v", err)
	}
	if hs.Opened().Status != 200 {
		t.Fatalf("status=%d, want 200", hs.Opened().Status)
	}
	var got strings.Builder
	for {
		fr, err := hs.NextFrame(context.Background())
		if err != nil {
			t.Fatalf("NextFrame: %v", err)
		}
		if fr.Type == "chunk" {
			raw, _ := base64.StdEncoding.DecodeString(fr.DataBase64)
			got.Write(raw)
		} else if fr.Type == "end" {
			break
		}
	}
	_ = hs.Close()
	if got.String() != "hello world" {
		t.Fatalf("stream body=%q, want %q", got.String(), "hello world")
	}

	// WebSocket tunnel over duplex.
	ws, err := b.OpenWS(context.Background(), siteproxy.WSOpenParams{
		PaneID:       "w1:p1",
		SiteID:       "site_1",
		Path:         "/ws",
		Subprotocols: []string{"hmr"},
	})
	if err != nil {
		t.Fatalf("OpenWS: %v", err)
	}
	if ws.Opened().Protocol != "hmr" {
		t.Fatalf("ws protocol=%q, want hmr", ws.Opened().Protocol)
	}
	fr, err := ws.ReadFrame(context.Background())
	if err != nil || fr.Op != "text" || fr.Data != "connected" {
		t.Fatalf("ReadFrame: %+v, err=%v", fr, err)
	}
	if err := ws.WriteFrame(context.Background(), siteproxy.WSFrame{Op: "text", Data: "ping"}); err != nil {
		t.Fatalf("WriteFrame: %v", err)
	}
	_ = ws.Close()
	if len(duplexes) != 1 || len(duplexes[0].written) != 2 {
		t.Fatalf("expected 2 written lines on ws duplex (open + frame), got %d", len(duplexes[0].written))
	}

	closed, err := b.CloseSite(context.Background(), "w1:p1", "site_1")
	if err != nil || closed.ClosedTunnels != 2 {
		t.Fatalf("CloseSite: %+v, err=%v", closed, err)
	}
}
