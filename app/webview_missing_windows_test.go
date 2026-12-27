//go:build windows

package main

import (
	"bytes"
	"os"
	"os/exec"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

// TestMain runs the app itself in the child process of
// TestMissingWebViewShowsABoxAndQuits: main needs the main thread.
func TestMain(m *testing.M) {
	if os.Getenv("HERDRUP_TEST_RUN_APP") == "1" {
		smoke = "1" // throwaway user data, no herdrup:// registration
		main()
		return
	}
	os.Exit(m.Run())
}

// #438: without the WebView2 Runtime the app shows a message box and, once it
// is closed, exits cleanly; it used to panic with nothing on screen. An empty
// WEBVIEW2_BROWSER_EXECUTABLE_FOLDER takes the runtime away on any PC.
func TestMissingWebViewShowsABoxAndQuits(t *testing.T) {
	app := exec.Command(os.Args[0])
	app.Env = append(os.Environ(), "HERDRUP_TEST_RUN_APP=1", "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER="+t.TempDir())
	var out bytes.Buffer
	app.Stdout, app.Stderr = &out, &out
	if err := app.Start(); err != nil {
		t.Fatal(err)
	}
	exited := make(chan error, 1)
	go func() { exited <- app.Wait() }()
	deadline := time.After(time.Minute)
	for closed := false; ; {
		select {
		case err := <-exited:
			if !closed {
				t.Fatalf("the app ended (%v) without a message box:\n%s", err, out.String())
			}
			if err != nil {
				t.Fatalf("the app ended with %v after its message box, want a clean exit:\n%s", err, out.String())
			}
			return
		case <-deadline:
			_ = app.Process.Kill()
			<-exited
			t.Fatalf("the app still runs after a minute (message box closed: %v):\n%s", closed, out.String())
		case <-time.After(100 * time.Millisecond):
			closed = closeMessageBox(uint32(app.Process.Pid)) || closed
		}
	}
}

// closeMessageBox closes the visible dialog of process pid, as Esc does, and
// reports whether there is one.
func closeMessageBox(pid uint32) bool {
	const wmClose = 0x0010
	user32 := syscall.NewLazyDLL("user32.dll")
	class, _ := syscall.UTF16PtrFromString("#32770") // the class of dialogs
	for box := uintptr(0); ; {
		box, _, _ = user32.NewProc("FindWindowExW").Call(0, box, uintptr(unsafe.Pointer(class)), 0)
		if box == 0 {
			return false
		}
		var owner uint32
		user32.NewProc("GetWindowThreadProcessId").Call(box, uintptr(unsafe.Pointer(&owner)))
		if visible, _, _ := user32.NewProc("IsWindowVisible").Call(box); owner == pid && visible != 0 {
			user32.NewProc("PostMessageW").Call(box, wmClose, 0, 0)
			return true
		}
	}
}
