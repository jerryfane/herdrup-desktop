package main

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo"
)

// fakeShortcuts stands in for the desktop: it refuses the keys in taken.
type fakeShortcuts struct {
	held  map[string]bool
	taken map[string]bool
}

func (f *fakeShortcuts) Register(acc string, fn func()) error {
	if f.taken[acc] {
		return errors.New("mygo: shortcut " + acc + " is already registered")
	}
	if f.held[acc] {
		return errors.New("mygo: shortcut " + acc + " is already registered")
	}
	f.held[acc] = true
	return nil
}

func (f *fakeShortcuts) Unregister(acc string) { delete(f.held, acc) }

func newTestVoiceKey(t *testing.T, dir string, taken ...string) (*VoiceKey, *fakeShortcuts) {
	t.Helper()
	fake := &fakeShortcuts{held: map[string]bool{}, taken: map[string]bool{}}
	for _, acc := range taken {
		fake.taken[acc] = true
	}
	v := newVoiceKey(dir, "/voice-island.html", func() *mygo.Window { return nil })
	v.registrar = fake
	return v, fake
}

func TestVoiceKeyStartsWithTheDefaultShortcut(t *testing.T) {
	v, fake := newTestVoiceKey(t, t.TempDir())
	v.start()
	settings, err := v.ShortcutSettings()
	if err != nil {
		t.Fatal(err)
	}
	if settings.Shortcut != DefaultVoiceShortcut || settings.Error != "" || !fake.held[DefaultVoiceShortcut] {
		t.Fatalf("settings %+v, held %v", settings, fake.held)
	}
}

func TestVoiceKeyKeepsAChosenShortcutAndAnOffKeyAcrossLaunches(t *testing.T) {
	dir := t.TempDir()
	v, fake := newTestVoiceKey(t, dir)
	v.start()
	if _, err := v.SetShortcut("Alt+Space"); err != nil {
		t.Fatal(err)
	}
	if fake.held[DefaultVoiceShortcut] || !fake.held["Alt+Space"] {
		t.Fatalf("held %v", fake.held)
	}
	next, nextFake := newTestVoiceKey(t, dir)
	next.start()
	if !nextFake.held["Alt+Space"] {
		t.Fatalf("relaunch held %v", nextFake.held)
	}
	// Clear turns the key off, and off survives a relaunch: it is not the
	// missing file that means the default.
	if _, err := next.SetShortcut(""); err != nil {
		t.Fatal(err)
	}
	if len(nextFake.held) != 0 {
		t.Fatalf("off still holds %v", nextFake.held)
	}
	off, offFake := newTestVoiceKey(t, dir)
	off.start()
	settings, _ := off.ShortcutSettings()
	if settings.Shortcut != "" || len(offFake.held) != 0 {
		t.Fatalf("relaunch after Clear: %+v, held %v", settings, offFake.held)
	}
}

func TestVoiceKeyRefusedKeysKeepThePreviousShortcut(t *testing.T) {
	dir := t.TempDir()
	v, fake := newTestVoiceKey(t, dir, "Cmd+Space")
	v.start()
	settings, err := v.SetShortcut("Cmd+Space")
	if err == nil {
		t.Fatal("taken keys were accepted")
	}
	if strings.Contains(err.Error(), "mygo:") || !strings.HasPrefix(err.Error(), "Couldn't use these keys.") {
		t.Fatalf("error is not plain: %q", err)
	}
	if settings.Shortcut != DefaultVoiceShortcut || !fake.held[DefaultVoiceShortcut] {
		t.Fatalf("previous shortcut lost: %+v, held %v", settings, fake.held)
	}
	next, nextFake := newTestVoiceKey(t, dir)
	next.start()
	if !nextFake.held[DefaultVoiceShortcut] {
		t.Fatalf("refused keys were saved: held %v", nextFake.held)
	}
}

func TestVoiceKeySaysWhyTheSavedShortcutDoesNotWork(t *testing.T) {
	v, _ := newTestVoiceKey(t, t.TempDir(), DefaultVoiceShortcut)
	v.start()
	settings, _ := v.ShortcutSettings()
	if settings.Error == "" {
		t.Fatal("a launch whose shortcut is taken reports no error")
	}
	if _, err := v.SetShortcut("Alt+Space"); err != nil {
		t.Fatal(err)
	}
	if settings, _ = v.ShortcutSettings(); settings.Error != "" {
		t.Fatalf("working shortcut still reports %q", settings.Error)
	}
}

func TestVoiceKeyPausesWhileSettingsRecords(t *testing.T) {
	v, fake := newTestVoiceKey(t, t.TempDir())
	v.start()
	if _, err := v.RecordShortcut(true); err != nil {
		t.Fatal(err)
	}
	if len(fake.held) != 0 {
		t.Fatalf("recording still holds %v", fake.held)
	}
	if _, err := v.RecordShortcut(false); err != nil {
		t.Fatal(err)
	}
	if !fake.held[DefaultVoiceShortcut] {
		t.Fatalf("recording ended without the shortcut back: %v", fake.held)
	}
}

// mainThreadShortcuts registers on a stand-in main thread and waits for it,
// as mygo.GlobalShortcut does. Before each change it lets the main thread
// run the island's close handler, as when the island closes meanwhile.
type mainThreadShortcuts struct {
	fakeShortcuts
	main   chan func()
	closed func()
}

func (m *mainThreadShortcuts) onMain(fn func()) {
	m.main <- m.closed
	done := make(chan struct{})
	m.main <- func() { fn(); close(done) }
	<-done
}

func (m *mainThreadShortcuts) Register(acc string, fn func()) error {
	var err error
	m.onMain(func() { err = m.fakeShortcuts.Register(acc, fn) })
	return err
}

func (m *mainThreadShortcuts) Unregister(acc string) {
	m.onMain(func() { m.fakeShortcuts.Unregister(acc) })
}

func TestVoiceKeyShortcutChangesDoNotBlockTheIslandClosing(t *testing.T) {
	v := newVoiceKey(t.TempDir(), "/voice-island.html", func() *mygo.Window { return nil })
	main := make(chan func())
	go func() {
		for fn := range main {
			fn()
		}
	}()
	v.registrar = &mainThreadShortcuts{
		fakeShortcuts: fakeShortcuts{held: map[string]bool{}, taken: map[string]bool{}},
		main:          main,
		closed:        func() { v.islandClosed(nil) },
	}
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		v.start()
		if _, err := v.SetShortcut("Alt+Space"); err != nil {
			t.Error(err)
		}
		if _, err := v.RecordShortcut(true); err != nil {
			t.Error(err)
		}
	}()
	select {
	case <-finished:
		close(main)
	case <-time.After(5 * time.Second):
		t.Fatal("a shortcut change waiting for the main thread blocked the island's close handler there")
	}
}

func TestVoiceIslandSitsTopCentreOfTheWorkArea(t *testing.T) {
	x, y := islandOrigin(mygo.Rectangle{X: 1440, Y: 25, Width: 1920, Height: 1055})
	if x != 1440+(1920-voiceIslandWidth)/2 || y != 25+voiceIslandGap {
		t.Fatalf("origin %d,%d", x, y)
	}
}
