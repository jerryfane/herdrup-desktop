package main

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

func agentList(t *testing.T, mode string) (any, bool) {
	t.Helper()
	handle, err := handler(mode, newAgentSet(defaultAgents).get, newWrites())
	if err != nil {
		t.Fatal(err)
	}
	if _, apiErr := handle("ping", nil); apiErr != nil {
		t.Fatalf("%s: ping: %v", mode, apiErr)
	}
	got := make(chan any, 1)
	go func() {
		v, _ := handle("agent.list", nil)
		got <- v
	}()
	select {
	case v := <-got:
		return v, true
	case <-time.After(300 * time.Millisecond):
		return nil, false
	}
}

func countAgents(t *testing.T, v any) int {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var list struct {
		Type   string            `json:"type"`
		Agents []json.RawMessage `json:"agents"`
	}
	if err := json.Unmarshal(raw, &list); err != nil {
		t.Fatal(err)
	}
	if list.Type != "agent_list" || list.Agents == nil {
		t.Fatalf("not an agent list: %s", raw)
	}
	return len(list.Agents)
}

func TestModes(t *testing.T) {
	v, ok := agentList(t, "populated")
	if !ok || countAgents(t, v) == 0 {
		t.Fatalf("populated: answered %v with %v", ok, v)
	}
	v, ok = agentList(t, "empty")
	if !ok || countAgents(t, v) != 0 {
		t.Fatalf("empty: answered %v with %v", ok, v)
	}
	if v, ok = agentList(t, "loading"); ok {
		t.Fatalf("loading answered agent.list with %v", v)
	}
	if _, err := handler("full", newAgentSet(defaultAgents).get, newWrites()); err == nil {
		t.Fatal("unknown mode accepted")
	}
}

func TestSampleGramsSeed(t *testing.T) {
	var fixtures []fakeherdr.GramFixture
	if err := json.Unmarshal(sampleGrams, &fixtures); err != nil {
		t.Fatal(err)
	}
	w := newWrites()
	if err := w.gram.Seed(fixtures, time.Now()); err != nil {
		t.Fatal(err)
	}
	msgs := w.gram.Messages()
	if len(msgs) != len(fixtures) || len(msgs) == 0 {
		t.Fatalf("%d messages from %d fixtures", len(msgs), len(fixtures))
	}
	var files, expired, unread int
	for i, m := range msgs {
		if i > 0 && m.CreatedUnixMs < msgs[i-1].CreatedUnixMs {
			t.Errorf("%s is older than the message before it", m.ID)
		}
		if m.File != nil {
			files++
			if m.File.Size == 0 || len(m.File.SHA256) != 64 {
				t.Errorf("%s: file %+v has no bytes", m.ID, m.File)
			}
		}
		if m.ExpiredFile != nil {
			expired++
		}
		if m.Direction == herdrapi.GramDirectionAgentToOwner && !m.ReadByOwner {
			unread++
		}
	}
	if files < 2 || expired != 1 || unread < 1 {
		t.Fatalf("files %d expired %d unread %d", files, expired, unread)
	}
	res, apiErr, _ := w.gram.Handle("gram.get_file_chunk", json.RawMessage(`{"id":"gs-06","offset":0}`))
	if apiErr != nil || res == nil {
		t.Fatalf("get_file_chunk: %v", apiErr)
	}
}

// -bracketed-write alone, with no fixture writing to panes, takes the writes
// it advertises.
func TestBracketedWriteFlagServesTheWrite(t *testing.T) {
	base, err := handler("populated", newAgentSet(defaultAgents).get, newWrites())
	if err != nil {
		t.Fatal(err)
	}
	plain, bracketed := json.RawMessage(`{"pane_id":"w1:p1","text":"ls"}`), json.RawMessage(`{"pane_id":"w1:p1","text":"a\nb"}`)
	for mode, wantBracketed := range map[string]string{"on": "", "paste-off": "bracketed_paste_unavailable"} {
		handle, err := bracketedWrites(mode, base)
		if err != nil {
			t.Fatal(err)
		}
		pong, _ := handle("ping", nil)
		if !pong.(map[string]any)["capabilities"].(map[string]bool)["pane_send_bracketed_text"] {
			t.Fatalf("%s: ping does not advertise pane_send_bracketed_text: %v", mode, pong)
		}
		if _, apiErr := handle("pane.send_text", plain); apiErr != nil {
			t.Fatalf("%s: plain write: %v", mode, apiErr)
		}
		_, apiErr := handle("pane.send_bracketed_text", bracketed)
		code := ""
		if apiErr != nil {
			code = apiErr.Code
		}
		if code != wantBracketed {
			t.Fatalf("%s: bracketed write answered %v, want %q", mode, apiErr, wantBracketed)
		}
	}
	if _, err := bracketedWrites("yes", base); err == nil {
		t.Fatal("unknown -bracketed-write accepted")
	}
}

func TestDefaultWriteHandlerAnswersAtEndOfDispatch(t *testing.T) {
	base, err := handler("populated", newAgentSet(defaultAgents).get, newWrites())
	if err != nil {
		t.Fatal(err)
	}
	plain := json.RawMessage(`{"pane_id":"w1:p1","text":"ls"}`)
	if _, apiErr := base("pane.send_text", plain); apiErr != nil {
		t.Fatalf("default pane.send_text handler answered %v, want ok", apiErr)
	}
}

func TestBracketedWritePreservesExplicitFixtureRefusal(t *testing.T) {
	refuse := func(method string, _ json.RawMessage) (any, *fakeherdr.APIError) {
		if method == "pane.send_text" {
			return nil, &fakeherdr.APIError{Code: "unknown_method", Message: "fixture refused pane.send_text"}
		}
		return nil, &fakeherdr.APIError{Code: "unknown_method", Message: method}
	}
	handle, err := bracketedWrites("on", refuse)
	if err != nil {
		t.Fatal(err)
	}
	plain := json.RawMessage(`{"pane_id":"w1:p1","text":"ls"}`)
	_, apiErr := handle("pane.send_text", plain)
	if apiErr == nil || apiErr.Code != "unknown_method" {
		t.Fatalf("explicit pane.send_text refusal answered %v, want unknown_method", apiErr)
	}
}
