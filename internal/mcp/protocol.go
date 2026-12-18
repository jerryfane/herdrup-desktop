// Package mcp implements a minimal Model Context Protocol (MCP) stdio server
// (JSON-RPC 2.0 over newline-delimited JSON) and the tool router that bridges
// MCP tool calls to a user's own Herdr machines and saved guest shares.
package mcp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"sync"
)

const (
	// ProtocolVersion is the MCP protocol version advertised on initialize.
	ProtocolVersion = "2024-11-05"

	// MaxFrameBytes bounds a single JSON-RPC stdio line so malformed input
	// cannot exhaust memory.
	MaxFrameBytes = 16 << 20
)

// JSON-RPC 2.0 standard error codes.
const (
	ErrCodeParseError     = -32700
	ErrCodeInvalidRequest = -32600
	ErrCodeMethodNotFound = -32601
	ErrCodeInvalidParams  = -32602
	ErrCodeInternalError  = -32603
)

// ServerInfo identifies this MCP server in the initialize response.
type ServerInfo struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

// Tool describes one MCP tool exposed by tools/list.
type Tool struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	InputSchema json.RawMessage `json:"inputSchema"`
}

// ContentBlock is one content item in a CallToolResult.
type ContentBlock struct {
	Type string `json:"type"`
	Text string `json:"text,omitempty"`
}

// CallToolResult is the MCP tools/call result payload.
type CallToolResult struct {
	Content []ContentBlock `json:"content"`
	IsError bool           `json:"isError,omitempty"`
}

// TextResult returns a successful text CallToolResult.
func TextResult(text string) CallToolResult {
	return CallToolResult{
		Content: []ContentBlock{{Type: "text", Text: text}},
	}
}

// JSONResult marshals v as indented JSON inside a text CallToolResult.
func JSONResult(v any) (CallToolResult, error) {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return CallToolResult{}, err
	}
	return TextResult(string(b)), nil
}

// ErrorResult returns an MCP tool-level error result (isError: true).
func ErrorResult(msg string) CallToolResult {
	return CallToolResult{
		Content: []ContentBlock{{Type: "text", Text: msg}},
		IsError: true,
	}
}

// ToolHandler executes a registered MCP tool with its raw JSON arguments.
type ToolHandler func(ctx context.Context, args json.RawMessage) (CallToolResult, error)

// RPCError is a JSON-RPC 2.0 error object.
type RPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (e *RPCError) Error() string {
	return fmt.Sprintf("jsonrpc %d: %s", e.Code, e.Message)
}

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *RPCError       `json:"error,omitempty"`
}

// Server dispatches MCP JSON-RPC 2.0 messages over stdio.
type Server struct {
	info     ServerInfo
	tools    []Tool
	handlers map[string]ToolHandler
	writeMu  sync.Mutex
}

// NewServer creates an MCP server with the given server identity.
func NewServer(info ServerInfo) *Server {
	if info.Name == "" {
		info.Name = "herdrup-mcp"
	}
	if info.Version == "" {
		info.Version = "0.1.0"
	}
	return &Server{
		info:     info,
		handlers: map[string]ToolHandler{},
	}
}

// RegisterTool adds a tool and its handler to the server.
func (s *Server) RegisterTool(tool Tool, handler ToolHandler) {
	if _, exists := s.handlers[tool.Name]; !exists {
		s.tools = append(s.tools, tool)
	} else {
		for i := range s.tools {
			if s.tools[i].Name == tool.Name {
				s.tools[i] = tool
				break
			}
		}
	}
	s.handlers[tool.Name] = handler
}

// ReadFrame reads one newline-delimited JSON-RPC frame from r, skipping blank
// lines and rejecting frames larger than MaxFrameBytes.
func ReadFrame(r *bufio.Reader) ([]byte, error) {
	for {
		var buf []byte
		for {
			part, isPrefix, err := r.ReadLine()
			if err != nil {
				if errors.Is(err, io.EOF) && len(buf) > 0 {
					break
				}
				return nil, err
			}
			if len(buf)+len(part) > MaxFrameBytes {
				// Drain the rest of the oversized line so subsequent frames remain aligned.
				for isPrefix {
					_, isPrefix, err = r.ReadLine()
					if err != nil {
						break
					}
				}
				return nil, ErrFrameTooLarge
			}
			buf = append(buf, part...)
			if !isPrefix {
				break
			}
		}
		trimmed := bytes.TrimSpace(buf)
		if len(trimmed) == 0 {
			continue
		}
		return trimmed, nil
	}
}

// ErrFrameTooLarge is returned when a stdio JSON-RPC line exceeds MaxFrameBytes.
var ErrFrameTooLarge = errors.New("mcp frame exceeds maximum size")

// Serve reads newline-delimited JSON-RPC 2.0 requests from in and writes
// responses to out until in reaches EOF or ctx is cancelled.
func (s *Server) Serve(ctx context.Context, in io.Reader, out io.Writer) error {
	br := bufio.NewReaderSize(in, 64*1024)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		line, err := ReadFrame(br)
		if err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			if errors.Is(err, ErrFrameTooLarge) {
				if werr := s.writeResponse(out, rpcResponse{
					JSONRPC: "2.0",
					ID:      json.RawMessage("null"),
					Error:   &RPCError{Code: ErrCodeInvalidRequest, Message: err.Error()},
				}); werr != nil {
					return werr
				}
				continue
			}
			return err
		}
		resp, send := s.HandleFrame(ctx, line)
		if !send {
			continue
		}
		if err := s.writeResponse(out, resp); err != nil {
			return err
		}
	}
}

func (s *Server) writeResponse(out io.Writer, resp rpcResponse) error {
	data, err := json.Marshal(resp)
	if err != nil {
		return err
	}
	data = append(data, '\n')
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err = out.Write(data)
	return err
}

// HandleFrame processes one raw JSON-RPC 2.0 frame. It returns (resp, true)
// when a response must be written, or (zero, false) for notifications.
func (s *Server) HandleFrame(ctx context.Context, raw []byte) (rpcResponse, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return rpcResponse{}, false
	}
	if trimmed[0] != '{' {
		return rpcResponse{
			JSONRPC: "2.0",
			ID:      json.RawMessage("null"),
			Error:   &RPCError{Code: ErrCodeInvalidRequest, Message: "request must be a JSON object"},
		}, true
	}

	var req rpcRequest
	if err := json.Unmarshal(trimmed, &req); err != nil {
		return rpcResponse{
			JSONRPC: "2.0",
			ID:      json.RawMessage("null"),
			Error:   &RPCError{Code: ErrCodeParseError, Message: fmt.Sprintf("parse error: %v", err)},
		}, true
	}

	hasID := len(bytes.TrimSpace(req.ID)) > 0
	id := req.ID
	if !hasID {
		id = json.RawMessage("null")
	}

	if req.JSONRPC != "2.0" || req.Method == "" {
		if !hasID {
			// Invalid notification without id: still report invalid request if it
			// wasn't a valid JSON-RPC 2.0 envelope.
			return rpcResponse{
				JSONRPC: "2.0",
				ID:      json.RawMessage("null"),
				Error:   &RPCError{Code: ErrCodeInvalidRequest, Message: "invalid JSON-RPC 2.0 request"},
			}, true
		}
		return rpcResponse{
			JSONRPC: "2.0",
			ID:      id,
			Error:   &RPCError{Code: ErrCodeInvalidRequest, Message: "invalid JSON-RPC 2.0 request"},
		}, true
	}

	// Validate id type: JSON-RPC 2.0 allows string, number, or null.
	if hasID && !validID(req.ID) {
		return rpcResponse{
			JSONRPC: "2.0",
			ID:      json.RawMessage("null"),
			Error:   &RPCError{Code: ErrCodeInvalidRequest, Message: "id must be a string, number, or null"},
		}, true
	}

	// Notifications have no id and never receive a response.
	if !hasID {
		return rpcResponse{}, false
	}

	result, rpcErr := s.dispatch(ctx, req.Method, req.Params)
	if rpcErr != nil {
		return rpcResponse{
			JSONRPC: "2.0",
			ID:      id,
			Error:   rpcErr,
		}, true
	}
	return rpcResponse{
		JSONRPC: "2.0",
		ID:      id,
		Result:  result,
	}, true
}

func validID(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return false
	}
	switch trimmed[0] {
	case '"':
		var s string
		return json.Unmarshal(trimmed, &s) == nil
	case 'n':
		return bytes.Equal(trimmed, []byte("null"))
	default:
		var n json.Number
		dec := json.NewDecoder(bytes.NewReader(trimmed))
		dec.UseNumber()
		if err := dec.Decode(&n); err != nil {
			return false
		}
		_, err := n.Float64()
		return err == nil
	}
}

func (s *Server) dispatch(ctx context.Context, method string, params json.RawMessage) (any, *RPCError) {
	switch method {
	case "initialize":
		var p struct {
			ProtocolVersion string `json:"protocolVersion"`
		}
		if len(bytes.TrimSpace(params)) > 0 {
			if err := json.Unmarshal(params, &p); err != nil {
				return nil, &RPCError{Code: ErrCodeInvalidParams, Message: fmt.Sprintf("invalid initialize params: %v", err)}
			}
		}
		version := ProtocolVersion
		if p.ProtocolVersion != "" {
			version = p.ProtocolVersion
		}
		return map[string]any{
			"protocolVersion": version,
			"capabilities": map[string]any{
				"tools": map[string]any{},
			},
			"serverInfo": s.info,
		}, nil

	case "ping":
		return map[string]any{}, nil

	case "tools/list":
		return map[string]any{
			"tools": slices.Clone(s.tools),
		}, nil

	case "tools/call":
		var p struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		if len(bytes.TrimSpace(params)) == 0 {
			return nil, &RPCError{Code: ErrCodeInvalidParams, Message: "tools/call requires params"}
		}
		if err := json.Unmarshal(params, &p); err != nil {
			return nil, &RPCError{Code: ErrCodeInvalidParams, Message: fmt.Sprintf("invalid tools/call params: %v", err)}
		}
		if p.Name == "" {
			return nil, &RPCError{Code: ErrCodeInvalidParams, Message: "tools/call requires name"}
		}
		handler, ok := s.handlers[p.Name]
		if !ok {
			return nil, &RPCError{Code: ErrCodeInvalidParams, Message: fmt.Sprintf("unknown tool %q", p.Name)}
		}
		args := p.Arguments
		if len(bytes.TrimSpace(args)) == 0 {
			args = json.RawMessage("{}")
		}
		res, err := handler(ctx, args)
		if err != nil {
			return ErrorResult(err.Error()), nil
		}
		return res, nil

	default:
		return nil, &RPCError{Code: ErrCodeMethodNotFound, Message: fmt.Sprintf("method not found: %s", method)}
	}
}
