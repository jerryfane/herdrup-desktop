package main

import (
	"testing"

	"github.com/jerryfane/herdrup-desktop/internal/live"
)

func TestPaneToolRequestedKeepsTheWholeRequest(t *testing.T) {
	got := paneToolRequested("m1", "work", &live.PaneToolRequested{
		PaneID: "w1:p1", Tool: "browser", Path: "/tmp/a", TerminalID: "t1", URL: "http://localhost:5173/shop", RequestedAtMs: 7,
	})
	want := PaneToolRequested{
		MachineID: "m1", Session: "work", PaneID: "w1:p1", Tool: "browser", Path: "/tmp/a", TerminalID: "t1", URL: "http://localhost:5173/shop", RequestedAtMs: 7,
	}
	if got != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}
