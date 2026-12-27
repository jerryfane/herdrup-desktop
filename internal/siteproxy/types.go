package siteproxy

import (
	"context"
	"encoding/json"
	"io"
)

// Wire types matching SITE-API.md (Step 4 Live Browser, herdr#1056).

// SiteInfo describes one live loopback site owned by an agent pane.
type SiteInfo struct {
	ID            string `json:"id"`
	PaneID        string `json:"pane_id"`
	Port          uint16 `json:"port"`
	Scheme        string `json:"scheme"`
	HostLabel     string `json:"host_label"`
	PID           uint32 `json:"pid,omitempty"`
	Process       string `json:"process,omitempty"`
	StartedUnixMs int64  `json:"started_unix_ms"`
	Source        string `json:"source"` // "process_tree" | "pane_env" | "owner_port"
}

// SiteHeader is one HTTP header name/value pair on the wire.
type SiteHeader struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// ListResult is the response of site.list.
type ListResult struct {
	Type     string     `json:"type"`
	Sites    []SiteInfo `json:"sites"`
	Revision uint64     `json:"revision"`
}

// OpenPortResult is the response of site.open_port.
type OpenPortResult struct {
	Type     string   `json:"type"`
	Site     SiteInfo `json:"site"`
	Revision uint64   `json:"revision"`
}

// HTTPParams is the request payload for site.http.
type HTTPParams struct {
	PaneID       string       `json:"pane_id"`
	SiteID       string       `json:"site_id"`
	Method       string       `json:"method"`
	Path         string       `json:"path"`
	Headers      []SiteHeader `json:"headers,omitempty"`
	BodyBase64   *string      `json:"body_base64,omitempty"`
	MaxBodyBytes *int64       `json:"max_body_bytes,omitempty"`
}

// HTTPResult is the response payload for site.http.
type HTTPResult struct {
	Type             string       `json:"type"`
	Status           int          `json:"status"`
	Headers          []SiteHeader `json:"headers"`
	BodyBase64       string       `json:"body_base64"`
	Truncated        bool         `json:"truncated,omitempty"`
	ExternalRedirect *string      `json:"external_redirect,omitempty"`
}

// HTTPStreamParams is the request payload for site.http.stream.
type HTTPStreamParams struct {
	PaneID       string       `json:"pane_id"`
	SiteID       string       `json:"site_id"`
	Method       string       `json:"method"`
	Path         string       `json:"path"`
	Headers      []SiteHeader `json:"headers,omitempty"`
	BodyBase64   *string      `json:"body_base64,omitempty"`
	StreamBody   bool         `json:"stream_body,omitempty"`
	MaxBodyBytes *int64       `json:"max_body_bytes,omitempty"`
	Download     bool         `json:"download,omitempty"`
}

// HTTPStreamOpened is the initial header ack for site.http.stream.
type HTTPStreamOpened struct {
	Type             string       `json:"type"`
	Status           int          `json:"status"`
	Headers          []SiteHeader `json:"headers"`
	ExternalRedirect *string      `json:"external_redirect,omitempty"`
}

// WireError is a structured herdr API error.
type WireError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (e *WireError) Error() string {
	if e == nil {
		return ""
	}
	return "herdr: " + e.Code + ": " + e.Message
}

// HTTPStreamFrame is one NDJSON line after HTTPStreamOpened.
type HTTPStreamFrame struct {
	Type       string     `json:"type"` // "chunk" | "end" | "error"
	DataBase64 string     `json:"data_base64,omitempty"`
	BytesSent  int64      `json:"bytes_sent,omitempty"`
	Truncated  bool       `json:"truncated,omitempty"`
	Error      *WireError `json:"error,omitempty"`
}

// WSOpenParams is the request payload for site.ws.open.
type WSOpenParams struct {
	PaneID       string       `json:"pane_id"`
	SiteID       string       `json:"site_id"`
	Path         string       `json:"path"`
	Headers      []SiteHeader `json:"headers,omitempty"`
	Subprotocols []string     `json:"subprotocols,omitempty"`
}

// WSOpened is the handshake acknowledgement for site.ws.open.
type WSOpened struct {
	Type     string       `json:"type"`
	Protocol string       `json:"protocol,omitempty"`
	Headers  []SiteHeader `json:"headers,omitempty"`
}

// WSFrame is one bidirectional NDJSON frame after WSOpened.
type WSFrame struct {
	Op         string     `json:"op"` // "text" | "binary" | "ping" | "pong" | "close" | "error"
	Data       string     `json:"data,omitempty"`
	DataBase64 *string    `json:"data_base64,omitempty"`
	Code       int        `json:"code,omitempty"`
	Reason     string     `json:"reason,omitempty"`
	Error      *WireError `json:"error,omitempty"`
}

// CloseResult is the response of site.close.
type CloseResult struct {
	Type          string `json:"type"`
	ClosedTunnels int    `json:"closed_tunnels"`
}

// ListChangedEvent is the payload of site.list_changed.
type ListChangedEvent struct {
	Type     string `json:"type"`
	PaneID   string `json:"pane_id"`
	Revision uint64 `json:"revision"`
}

// HTTPStream represents an open site.http.stream tunnel.
type HTTPStream interface {
	Opened() HTTPStreamOpened
	NextFrame(ctx context.Context) (HTTPStreamFrame, error)
	Close() error
}

// WSTunnel represents an open site.ws.open bidirectional tunnel.
type WSTunnel interface {
	Opened() WSOpened
	ReadFrame(ctx context.Context) (WSFrame, error)
	WriteFrame(ctx context.Context, frame WSFrame) error
	Close() error
}

// Backend is the narrow herdr site.* RPC interface used by TabProxy and Manager.
// Both the real SSH/bridge adapter and the fake herdr test double implement it.
type Backend interface {
	ListSites(ctx context.Context, target string) (ListResult, error)
	OpenPort(ctx context.Context, paneID string, port uint16) (OpenPortResult, error)
	HTTPStream(ctx context.Context, params HTTPStreamParams, body io.Reader) (HTTPStream, error)
	OpenWS(ctx context.Context, params WSOpenParams) (WSTunnel, error)
	CloseSite(ctx context.Context, paneID, siteID string) (CloseResult, error)
}

// RPCEnvelope is the standard herdr JSON-RPC request envelope.
type RPCEnvelope struct {
	ID     string `json:"id"`
	Method string `json:"method"`
	Params any    `json:"params"`
}

// RPCResponse is the standard herdr JSON-RPC response envelope.
type RPCResponse struct {
	ID     string          `json:"id"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *WireError      `json:"error,omitempty"`
}
