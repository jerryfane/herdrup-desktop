package main

import (
	"bufio"
	"fmt"
	"os"
	"testing"
	"time"
)

// TestFakeSpeechHelper is the speech helper the tests launch: it hears a
// partial transcript, then answers the control pipe as HERDRUP_FAKE_SPEECH
// says. "final" transcribes the tail on finish; "slow" hears one more partial
// and never finishes.
func TestFakeSpeechHelper(t *testing.T) {
	mode := os.Getenv("HERDRUP_FAKE_SPEECH")
	if mode == "" {
		return
	}
	fmt.Println(`{"state":"recording","text":"tell alpha run the tests"}`)
	control := bufio.NewScanner(os.Stdin)
	if !control.Scan() || control.Text() != "finish" {
		fmt.Println(`{"state":"stopped"}`)
		os.Exit(0)
	}
	if mode == "slow" {
		fmt.Println(`{"state":"recording","text":"tell alpha run the tests press"}`)
		time.Sleep(time.Minute)
	}
	fmt.Println(`{"state":"final","text":"tell alpha run the tests press enter"}`)
	fmt.Println(`{"state":"stopped"}`)
	os.Exit(0)
}

func launchFakeSpeech(t *testing.T, mode string) *Dictation {
	t.Helper()
	t.Setenv("HERDRUP_FAKE_SPEECH", mode)
	d := &Dictation{}
	if err := d.launch("token", os.Args[0], "-test.run=^TestFakeSpeechHelper$"); err != nil {
		t.Fatal(err)
	}
	return d
}

func TestDictationFinishWaitsForTheSpeechSaidBeforeTheStop(t *testing.T) {
	d := launchFakeSpeech(t, "final")
	got := d.Finish("token")
	if got != (DictationResult{Text: "tell alpha run the tests press enter", Final: true}) {
		t.Fatalf("finish heard %+v", got)
	}
}

func TestDictationFinishGivesUpOnASlowHelperWithItsLastPartial(t *testing.T) {
	d := launchFakeSpeech(t, "slow")
	started := time.Now()
	got := d.Finish("token")
	if got != (DictationResult{Text: "tell alpha run the tests press", Final: false}) {
		t.Fatalf("finish heard %+v", got)
	}
	if waited := time.Since(started); waited > dictationFinishWait+5*time.Second {
		t.Fatalf("finish waited %v", waited)
	}
}
