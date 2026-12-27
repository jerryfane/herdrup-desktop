package engine

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
	"github.com/jerryfane/herdrup-desktop/internal/siteproxy"
)

const siteHTTPStreamBodyChunkBytes = 64 << 10

// SiteBackend returns a siteproxy.Backend adapter backed by this engine Client
// (real SSH/bridge transport). It enforces capabilities.site_proxy when known.
func (c *Client) SiteBackend() siteproxy.Backend {
	return &siteBackend{c: c}
}

// SiteListChangedSubscription returns an events.subscribe entry for
// site.list_changed (optional paneID; empty watches all local panes).
func SiteListChangedSubscription(paneID string) herdrapi.Subscription {
	payload := map[string]string{"type": "site.list_changed"}
	if paneID != "" {
		payload["pane_id"] = paneID
	}
	raw, _ := json.Marshal(payload)
	return herdrapi.Subscription{
		Value: herdrapi.UnknownVariant{
			Tag: "site.list_changed",
			Raw: raw,
		},
	}
}

type siteBackend struct {
	c *Client
}

func (b *siteBackend) checkCapability(ctx context.Context, method string) error {
	b.c.mu.Lock()
	probed, ok := b.c.probed, b.c.siteProxy
	ver := b.c.pong.Version
	b.c.mu.Unlock()
	if !probed {
		if _, err := b.c.Ping(ctx); err != nil {
			// Unknown capability on transient probe failure: let the call try.
			return nil
		}
		b.c.mu.Lock()
		ok = b.c.siteProxy
		ver = b.c.pong.Version
		b.c.mu.Unlock()
	}
	if !ok {
		return &ErrUnsupported{Method: method, ServerVersion: ver}
	}
	return nil
}

func mapSiteRPCError(err error) error {
	if err == nil {
		return nil
	}
	var api *bridge.APIError
	if errors.As(err, &api) {
		return &siteproxy.WireError{Code: api.Code, Message: api.Message}
	}
	return err
}

func newSiteReqID(method string) string {
	var buf [8]byte
	_, _ = rand.Read(buf[:])
	return "herdrup:" + method + ":" + hex.EncodeToString(buf[:])
}

func (b *siteBackend) ListSites(ctx context.Context, target string) (siteproxy.ListResult, error) {
	if err := b.checkCapability(ctx, "site.list"); err != nil {
		return siteproxy.ListResult{Type: "sites"}, err
	}
	params := struct {
		Target string `json:"target,omitempty"`
	}{Target: target}
	var res siteproxy.ListResult
	if err := b.c.t.Call(ctx, "site.list", params, &res); err != nil {
		return siteproxy.ListResult{Type: "sites"}, mapSiteRPCError(b.c.mapError("site.list", err))
	}
	if res.Type == "" {
		res.Type = "sites"
	}
	return res, nil
}

func (b *siteBackend) OpenPort(ctx context.Context, paneID string, port uint16) (siteproxy.OpenPortResult, error) {
	if err := b.checkCapability(ctx, "site.open_port"); err != nil {
		return siteproxy.OpenPortResult{}, err
	}
	params := struct {
		PaneID string `json:"pane_id"`
		Port   uint16 `json:"port"`
	}{PaneID: paneID, Port: port}
	var res siteproxy.OpenPortResult
	if err := b.c.t.Call(ctx, "site.open_port", params, &res); err != nil {
		return siteproxy.OpenPortResult{}, mapSiteRPCError(b.c.mapError("site.open_port", err))
	}
	return res, nil
}

func (b *siteBackend) CloseSite(ctx context.Context, paneID, siteID string) (siteproxy.CloseResult, error) {
	if err := b.checkCapability(ctx, "site.close"); err != nil {
		return siteproxy.CloseResult{}, err
	}
	params := struct {
		PaneID string `json:"pane_id"`
		SiteID string `json:"site_id"`
	}{PaneID: paneID, SiteID: siteID}
	var res siteproxy.CloseResult
	if err := b.c.t.Call(ctx, "site.close", params, &res); err != nil {
		return siteproxy.CloseResult{}, mapSiteRPCError(b.c.mapError("site.close", err))
	}
	return res, nil
}

func (b *siteBackend) HTTPStream(ctx context.Context, params siteproxy.HTTPStreamParams, body io.Reader) (siteproxy.HTTPStream, error) {
	if err := b.checkCapability(ctx, "site.http.stream"); err != nil {
		return nil, err
	}

	var stream Stream
	if body != nil {
		dx, ok := b.c.t.(Duplexer)
		if !ok {
			// Fallback: buffer small body into body_base64 when transport has no duplex.
			raw, err := io.ReadAll(io.LimitReader(body, 10<<20+1))
			if err != nil {
				return nil, err
			}
			if len(raw) > 10<<20 {
				return nil, &siteproxy.WireError{Code: "site_body_too_large", Message: "request body exceeds 10 MiB"}
			}
			if len(raw) > 0 {
				encoded := base64.StdEncoding.EncodeToString(raw)
				params.BodyBase64 = &encoded
			}
			params.StreamBody = false
			s, err := b.c.t.OpenStream(ctx, "site.http.stream", params)
			if err != nil {
				return nil, mapSiteRPCError(b.c.mapError("site.http.stream", err))
			}
			stream = s
		} else {
			d, err := dx.OpenDuplex(ctx)
			if err != nil {
				return nil, mapSiteRPCError(err)
			}
			params.StreamBody = true
			params.BodyBase64 = nil
			reqLine, err := json.Marshal(siteproxy.RPCEnvelope{
				ID:     newSiteReqID("site.http.stream"),
				Method: "site.http.stream",
				Params: params,
			})
			if err != nil {
				_ = d.Close()
				return nil, err
			}
			if err := d.WriteLine(reqLine); err != nil {
				_ = d.Close()
				return nil, err
			}
			if err := writeHTTPStreamBody(d, body); err != nil {
				_ = d.Close()
				return nil, err
			}
			stream = d
		}
	} else {
		s, err := b.c.t.OpenStream(ctx, "site.http.stream", params)
		if err != nil {
			return nil, mapSiteRPCError(b.c.mapError("site.http.stream", err))
		}
		stream = s
	}

	ackLine, err := stream.Next()
	if err != nil {
		_ = stream.Close()
		if errors.Is(err, io.EOF) {
			return nil, errors.New("site.http.stream: closed before header acknowledgement")
		}
		return nil, mapSiteRPCError(err)
	}
	var resp siteproxy.RPCResponse
	if err := json.Unmarshal(ackLine, &resp); err != nil {
		_ = stream.Close()
		return nil, fmt.Errorf("site.http.stream: decode ack: %w", err)
	}
	if resp.Error != nil {
		_ = stream.Close()
		return nil, resp.Error
	}
	var opened siteproxy.HTTPStreamOpened
	if err := json.Unmarshal(resp.Result, &opened); err != nil {
		_ = stream.Close()
		return nil, fmt.Errorf("site.http.stream: decode opened: %w", err)
	}
	if opened.Type != "site_http_stream_opened" {
		_ = stream.Close()
		return nil, fmt.Errorf("site.http.stream: unexpected ack type %q", opened.Type)
	}
	return &engineHTTPStream{opened: opened, s: stream}, nil
}

func writeHTTPStreamBody(d Duplex, body io.Reader) error {
	buf := make([]byte, siteHTTPStreamBodyChunkBytes)
	for {
		n, readErr := body.Read(buf)
		if n > 0 {
			line, err := json.Marshal(struct {
				Op         string `json:"op"`
				DataBase64 string `json:"data_base64"`
			}{
				Op:         "chunk",
				DataBase64: base64.StdEncoding.EncodeToString(buf[:n]),
			})
			if err != nil {
				return err
			}
			if err := d.WriteLine(line); err != nil {
				return err
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return readErr
		}
	}
	if err := d.WriteLine([]byte(`{"op":"end"}`)); err != nil {
		return err
	}
	return d.CloseWrite()
}

type engineHTTPStream struct {
	opened siteproxy.HTTPStreamOpened
	s      Stream
}

func (e *engineHTTPStream) Opened() siteproxy.HTTPStreamOpened { return e.opened }

func (e *engineHTTPStream) NextFrame(ctx context.Context) (siteproxy.HTTPStreamFrame, error) {
	if err := ctx.Err(); err != nil {
		return siteproxy.HTTPStreamFrame{}, err
	}
	line, err := e.s.Next()
	if err != nil {
		return siteproxy.HTTPStreamFrame{}, err
	}
	var frame siteproxy.HTTPStreamFrame
	if err := json.Unmarshal(line, &frame); err != nil {
		return siteproxy.HTTPStreamFrame{}, fmt.Errorf("site.http.stream: decode frame: %w", err)
	}
	return frame, nil
}

func (e *engineHTTPStream) Close() error { return e.s.Close() }

func (b *siteBackend) OpenWS(ctx context.Context, params siteproxy.WSOpenParams) (siteproxy.WSTunnel, error) {
	if err := b.checkCapability(ctx, "site.ws.open"); err != nil {
		return nil, err
	}
	dx, ok := b.c.t.(Duplexer)
	if !ok {
		return nil, errors.New("site.ws.open requires a duplex transport")
	}
	d, err := dx.OpenDuplex(ctx)
	if err != nil {
		return nil, mapSiteRPCError(err)
	}
	reqLine, err := json.Marshal(siteproxy.RPCEnvelope{
		ID:     newSiteReqID("site.ws.open"),
		Method: "site.ws.open",
		Params: params,
	})
	if err != nil {
		_ = d.Close()
		return nil, err
	}
	if err := d.WriteLine(reqLine); err != nil {
		_ = d.Close()
		return nil, err
	}
	ackLine, err := d.Next()
	if err != nil {
		_ = d.Close()
		if errors.Is(err, io.EOF) {
			return nil, errors.New("site.ws.open: closed before handshake acknowledgement")
		}
		return nil, mapSiteRPCError(err)
	}
	var resp siteproxy.RPCResponse
	if err := json.Unmarshal(ackLine, &resp); err != nil {
		_ = d.Close()
		return nil, fmt.Errorf("site.ws.open: decode ack: %w", err)
	}
	if resp.Error != nil {
		_ = d.Close()
		return nil, resp.Error
	}
	var opened siteproxy.WSOpened
	if err := json.Unmarshal(resp.Result, &opened); err != nil {
		_ = d.Close()
		return nil, fmt.Errorf("site.ws.open: decode opened: %w", err)
	}
	if opened.Type != "site_ws_opened" {
		_ = d.Close()
		return nil, fmt.Errorf("site.ws.open: unexpected ack type %q", opened.Type)
	}
	return &engineWSTunnel{opened: opened, d: d}, nil
}

type engineWSTunnel struct {
	opened  siteproxy.WSOpened
	d       Duplex
	writeMu sync.Mutex
}

func (t *engineWSTunnel) Opened() siteproxy.WSOpened { return t.opened }

func (t *engineWSTunnel) ReadFrame(ctx context.Context) (siteproxy.WSFrame, error) {
	if err := ctx.Err(); err != nil {
		return siteproxy.WSFrame{}, err
	}
	line, err := t.d.Next()
	if err != nil {
		return siteproxy.WSFrame{}, err
	}
	var frame siteproxy.WSFrame
	if err := json.Unmarshal(line, &frame); err != nil {
		return siteproxy.WSFrame{}, fmt.Errorf("site.ws.open: decode frame: %w", err)
	}
	return frame, nil
}

func (t *engineWSTunnel) WriteFrame(ctx context.Context, frame siteproxy.WSFrame) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	line, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	t.writeMu.Lock()
	defer t.writeMu.Unlock()
	return t.d.WriteLine(line)
}

func (t *engineWSTunnel) Close() error { return t.d.Close() }
