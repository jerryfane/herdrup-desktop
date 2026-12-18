package mcp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math/rand/v2"
	"strings"
	"testing"
)

func TestServerProtocolLifecycleAndErrors(t *testing.T) {
	srv := NewServer(ServerInfo{Name: "herdrup-mcp", Version: "1.2.3"})
	srv.RegisterTool(Tool{
		Name:        "echo",
		Description: "echo back text",
		InputSchema: json.RawMessage(`{"type":"object","properties":{"text":{"type":"string"}}}`),
	}, func(_ context.Context, args json.RawMessage) (CallToolResult, error) {
		var p struct {
			Text string `json:"text"`
			Fail bool   `json:"fail"`
		}
		if err := json.Unmarshal(args, &p); err != nil {
			return CallToolResult{}, err
		}
		if p.Fail {
			return CallToolResult{}, errors.New("tool refused")
		}
		return TextResult("echo:" + p.Text), nil
	})

	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":2,"method":"ping"}`,
		`{"jsonrpc":"2.0","id":"list-1","method":"tools/list"}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"echo","arguments":{"text":"hi"}}}`,
		`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"echo","arguments":{"fail":true}}}`,
		`{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"nope"}}`,
		`{"jsonrpc":"2.0","id":6,"method":"unknown/method"}`,
		`{not valid json`,
		`{"jsonrpc":"1.0","id":7,"method":"ping"}`,
		`[1,2,3]`,
		``,
	}, "\n") + "\n"

	var out bytes.Buffer
	if err := srv.Serve(context.Background(), strings.NewReader(input), &out); err != nil {
		t.Fatalf("Serve: %v", err)
	}

	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	// 11 non-empty inputs minus 1 notification = 10 responses.
	if len(lines) != 10 {
		t.Fatalf("got %d responses, want 10:\n%s", len(lines), out.String())
	}

	var resp map[string]any

	// 1. initialize
	mustDecode(t, lines[0], &resp)
	res := resp["result"].(map[string]any)
	if res["protocolVersion"] != "2024-11-05" {
		t.Fatalf("initialize protocolVersion = %v", res["protocolVersion"])
	}
	info := res["serverInfo"].(map[string]any)
	if info["name"] != "herdrup-mcp" || info["version"] != "1.2.3" {
		t.Fatalf("initialize serverInfo = %v", info)
	}

	// 2. ping (notification produced no response)
	mustDecode(t, lines[1], &resp)
	if resp["id"].(float64) != 2 || resp["error"] != nil {
		t.Fatalf("ping response = %v", resp)
	}

	// 3. tools/list
	mustDecode(t, lines[2], &resp)
	if resp["id"] != "list-1" {
		t.Fatalf("tools/list id = %v", resp["id"])
	}
	tools := resp["result"].(map[string]any)["tools"].([]any)
	if len(tools) != 1 || tools[0].(map[string]any)["name"] != "echo" {
		t.Fatalf("tools/list = %v", tools)
	}

	// 4. tools/call success
	mustDecode(t, lines[3], &resp)
	callRes := resp["result"].(map[string]any)
	if callRes["isError"] != nil {
		t.Fatalf("expected non-error tool result, got %v", callRes)
	}
	content := callRes["content"].([]any)
	if content[0].(map[string]any)["text"] != "echo:hi" {
		t.Fatalf("echo text = %v", content)
	}

	// 5. tools/call tool error -> isError: true
	mustDecode(t, lines[4], &resp)
	callRes = resp["result"].(map[string]any)
	if callRes["isError"] != true {
		t.Fatalf("expected isError=true, got %v", callRes)
	}
	if !strings.Contains(callRes["content"].([]any)[0].(map[string]any)["text"].(string), "tool refused") {
		t.Fatalf("unexpected error text: %v", callRes)
	}

	// 6. unknown tool -> -32602
	mustDecode(t, lines[5], &resp)
	if int(resp["error"].(map[string]any)["code"].(float64)) != ErrCodeInvalidParams {
		t.Fatalf("unknown tool error = %v", resp["error"])
	}

	// 7. unknown method -> -32601
	mustDecode(t, lines[6], &resp)
	if int(resp["error"].(map[string]any)["code"].(float64)) != ErrCodeMethodNotFound {
		t.Fatalf("unknown method error = %v", resp["error"])
	}

	// 8. malformed JSON -> -32700
	mustDecode(t, lines[7], &resp)
	if int(resp["error"].(map[string]any)["code"].(float64)) != ErrCodeParseError {
		t.Fatalf("parse error = %v", resp["error"])
	}

	// 9. bad jsonrpc version -> -32600
	mustDecode(t, lines[8], &resp)
	if int(resp["error"].(map[string]any)["code"].(float64)) != ErrCodeInvalidRequest {
		t.Fatalf("invalid request error = %v", resp["error"])
	}

	// 10. non-object JSON -> -32600
	mustDecode(t, lines[9], &resp)
	if int(resp["error"].(map[string]any)["code"].(float64)) != ErrCodeInvalidRequest {
		t.Fatalf("non-object error = %v", resp["error"])
	}
}

func TestReadFrameOversized(t *testing.T) {
	huge := strings.Repeat("a", MaxFrameBytes+64) + "\n" + `{"jsonrpc":"2.0","id":1,"method":"ping"}` + "\n"
	br := bufio.NewReader(strings.NewReader(huge))
	if _, err := ReadFrame(br); !errors.Is(err, ErrFrameTooLarge) {
		t.Fatalf("expected ErrFrameTooLarge, got %v", err)
	}
	next, err := ReadFrame(br)
	if err != nil {
		t.Fatalf("subsequent frame after oversized failed: %v", err)
	}
	if string(next) != `{"jsonrpc":"2.0","id":1,"method":"ping"}` {
		t.Fatalf("unexpected next frame: %q", string(next))
	}
}

// TestProtocolFramingProperty is a seeded property test over 300 boundary and
// malformed JSON-RPC inputs verifying the parser never panics, always emits
// valid JSON-RPC 2.0 responses when responding, and stays silent on valid
// notifications.
func TestProtocolFramingProperty(t *testing.T) {
	const cases = 300
	rng := rand.New(rand.NewPCG(20261218, 42))
	srv := NewServer(ServerInfo{Name: "prop-test", Version: "0.0.1"})
	srv.RegisterTool(Tool{
		Name:        "noop",
		Description: "noop",
		InputSchema: json.RawMessage(`{"type":"object"}`),
	}, func(_ context.Context, _ json.RawMessage) (CallToolResult, error) {
		return TextResult("ok"), nil
	})

	alphabet := []byte(`{}[]":,0123456789abcdef\n\r\t nulltruefalse!@#$%^&*()_+-=/?<>~` + "\x00\x1f")
	methods := []string{"initialize", "ping", "tools/list", "tools/call", "notifications/initialized", "unknown", ""}

	for i := range cases {
		var frame []byte
		switch i % 6 {
		case 0:
			// Random garbage bytes (no newlines).
			n := rng.IntN(128)
			frame = make([]byte, n)
			for j := range n {
				frame[j] = alphabet[rng.IntN(len(alphabet))]
			}
		case 1:
			// Valid JSON-RPC request with varying id types and methods.
			m := methods[rng.IntN(len(methods))]
			var id any
			switch rng.IntN(4) {
			case 0:
				id = i
			case 1:
				id = "req-" + string(rune('a'+(i%26)))
			case 2:
				id = nil
			case 3:
				// invalid id type (object)
				id = map[string]int{"bad": 1}
			}
			b, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "method": m})
			frame = b
		case 2:
			// Valid notification (no id): must NEVER produce a response.
			m := methods[rng.IntN(len(methods)-1)] // non-empty
			b, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "method": m})
			resp, send := srv.HandleFrame(context.Background(), b)
			if send {
				t.Fatalf("case %d: notification %s produced response %+v", i, string(b), resp)
			}
			continue
		case 3:
			// Truncated JSON prefix of a valid request.
			full := `{"jsonrpc":"2.0","id":99,"method":"tools/call","params":{"name":"noop","arguments":{"x":"hello"}}}`
			cut := rng.IntN(len(full))
			frame = []byte(full[:cut])
		case 4:
			// CRLF / whitespace padding around valid or semi-valid payload.
			frame = []byte("  \t\r" + `{"jsonrpc":"2.0","id":1,"method":"ping"}` + "\r\t ")
		case 5:
			// Non-object valid JSON values.
			vals := []string{"null", "true", "false", "123", `"hello"`, "[]", `[{"jsonrpc":"2.0"}]`}
			frame = []byte(vals[rng.IntN(len(vals))])
		}

		resp, send := srv.HandleFrame(context.Background(), frame)
		if !send {
			continue
		}
		raw, err := json.Marshal(resp)
		if err != nil {
			t.Fatalf("case %d: response marshal failed: %v", i, err)
		}
		var check map[string]any
		if err := json.Unmarshal(raw, &check); err != nil {
			t.Fatalf("case %d: response is not valid JSON: %v", i, err)
		}
		if check["jsonrpc"] != "2.0" {
			t.Fatalf("case %d: missing jsonrpc 2.0 in %s", i, string(raw))
		}
		_, hasResult := check["result"]
		_, hasError := check["error"]
		if hasResult == hasError {
			t.Fatalf("case %d: response must have exactly one of result or error: %s", i, string(raw))
		}
	}
}

func mustDecode(t *testing.T, line string, dst any) {
	t.Helper()
	*dst.(*map[string]any) = nil
	if err := json.Unmarshal([]byte(line), dst); err != nil {
		t.Fatalf("decode %q: %v", line, err)
	}
}
