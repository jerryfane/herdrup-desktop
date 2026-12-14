package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/egoist/mygo"
)

// DefaultVoiceShortcut starts voice listening from any app until the user
// picks other keys in Settings.
const DefaultVoiceShortcut = "CmdOrCtrl+Shift+Space"

// voiceIslandWidth is the island's width in DIPs; its height follows its
// content (FitContent).
const voiceIslandWidth = 420

// voiceIslandGap keeps the island off the top of the work area, under the
// menu bar and a MacBook's notch.
const voiceIslandGap = 8

// VoiceShortcutSettings is the voice key as Settings shows it.
type VoiceShortcutSettings struct {
	// Shortcut is the accelerator ("CmdOrCtrl+Shift+Space"); empty is off.
	Shortcut string `json:"shortcut"`
	// Default is the accelerator a first launch uses.
	Default string `json:"default"`
	// Error is why the saved shortcut is not working, empty while it does.
	Error string `json:"error,omitempty"`
}

// VoiceIslandChoice is one row of the island's "Which agent?" picker.
type VoiceIslandChoice struct {
	Name    string `json:"name"`
	Machine string `json:"machine,omitempty"`
}

// VoiceIslandView is what the island shows. The main window's page decides
// it; the island page only draws it and reports its buttons.
type VoiceIslandView struct {
	// Phase is "listening", "transcribing", "picker" or "notice".
	Phase string `json:"phase"`
	// Token is the dictation the listening island draws the level of.
	Token string `json:"token,omitempty"`
	// StartedAt is when listening began, in Unix milliseconds.
	StartedAt float64 `json:"startedAt,omitempty"`
	// StoppedAt holds the timer once listening stops, in Unix milliseconds.
	StoppedAt  float64             `json:"stoppedAt,omitempty"`
	Transcript string              `json:"transcript,omitempty"`
	Heard      string              `json:"heard,omitempty"`
	Choices    []VoiceIslandChoice `json:"choices,omitempty"`
	Message    string              `json:"message,omitempty"`
}

// VoiceIslandAction is a button of the island: "done", "cancel" or
// "choose" (Index into the picker's choices).
type VoiceIslandAction struct {
	Action string `json:"action"`
	Index  int    `json:"index"`
}

var (
	// VoiceKeyPressed is sent when the voice key is pressed in any app.
	VoiceKeyPressed = mygo.NewEvent[bool]("voiceKey:pressed")
	// VoiceIslandChanged carries the island's view to the island page.
	VoiceIslandChanged = mygo.NewEvent[VoiceIslandView]("voiceIsland:changed")
	// VoiceIslandActed carries the island's buttons to the main window's page.
	VoiceIslandActed = mygo.NewEvent[VoiceIslandAction]("voiceIsland:acted")
)

// shortcutRegistrar is mygo.GlobalShortcut, replaced in tests.
type shortcutRegistrar interface {
	Register(acc string, fn func()) error
	Unregister(acc string)
}

type voiceKeyFile struct {
	// Shortcut is nil until the user changes it: the default applies.
	Shortcut *string `json:"shortcut,omitempty"`
}

// VoiceKey owns the global voice shortcut and the island window. The main
// window's page runs the capture (voiceKey.ts); this relays between it, the
// island page and the desktop.
type VoiceKey struct {
	dir       string
	registrar shortcutRegistrar
	// islandURL is the island page, next to the main page.
	islandURL string
	main      func() *mygo.Window

	mu sync.Mutex
	// loaded: shortcut is the saved one.
	loaded   bool
	shortcut string
	// registered is the accelerator the desktop holds for us; empty while
	// none is (off, failed or paused for recording).
	registered string
	lastError  string
	island     *mygo.Window
	view       VoiceIslandView
}

func newVoiceKey(dir, islandURL string, main func() *mygo.Window) *VoiceKey {
	return &VoiceKey{dir: dir, registrar: mygo.GlobalShortcut, islandURL: islandURL, main: main}
}

func (v *VoiceKey) path() string { return filepath.Join(v.dir, "voice-key.json") }

func (v *VoiceKey) loadLocked() error {
	if v.loaded {
		return nil
	}
	file := voiceKeyFile{}
	data, err := os.ReadFile(v.path())
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err == nil {
		if err = json.Unmarshal(data, &file); err != nil {
			return fmt.Errorf("read voice shortcut: %w", err)
		}
	}
	v.shortcut = DefaultVoiceShortcut
	if file.Shortcut != nil {
		v.shortcut = *file.Shortcut
	}
	v.loaded = true
	return nil
}

func (v *VoiceKey) saveLocked(shortcut string) error {
	data, err := json.MarshalIndent(voiceKeyFile{Shortcut: &shortcut}, "", "  ")
	if err != nil {
		return err
	}
	if err = os.MkdirAll(v.dir, 0o700); err != nil {
		return err
	}
	tmp := v.path() + ".tmp"
	if err = os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err = os.Rename(tmp, v.path()); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func (v *VoiceKey) settingsLocked() VoiceShortcutSettings {
	return VoiceShortcutSettings{Shortcut: v.shortcut, Default: DefaultVoiceShortcut, Error: v.lastError}
}

func (v *VoiceKey) pressed() { VoiceKeyPressed.Broadcast(true) }

// registerLocked makes the desktop hold shortcut for us, giving up the one
// it held before; on failure it holds none and says why.
func (v *VoiceKey) registerLocked(shortcut string) error {
	if v.registered == shortcut {
		return nil
	}
	if v.registered != "" {
		v.registrar.Unregister(v.registered)
		v.registered = ""
	}
	if shortcut == "" {
		return nil
	}
	if err := v.registrar.Register(shortcut, v.pressed); err != nil {
		return shortcutError(err)
	}
	v.registered = shortcut
	return nil
}

// shortcutError says in plain words why the desktop refused shortcut.
func shortcutError(err error) error {
	detail := strings.TrimPrefix(err.Error(), "mygo: ")
	return fmt.Errorf("Couldn't use these keys. Another app may already use them, or they aren't a shortcut the desktop allows (%s).", detail)
}

// start registers the saved shortcut at launch.
func (v *VoiceKey) start() {
	v.mu.Lock()
	defer v.mu.Unlock()
	if err := v.loadLocked(); err != nil {
		v.lastError = err.Error()
		return
	}
	v.lastError = ""
	if err := v.registerLocked(v.shortcut); err != nil {
		v.lastError = err.Error()
	}
}

// ShortcutSettings returns the voice key for Settings.
func (v *VoiceKey) ShortcutSettings() (VoiceShortcutSettings, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if err := v.loadLocked(); err != nil {
		return VoiceShortcutSettings{}, err
	}
	return v.settingsLocked(), nil
}

// SetShortcut makes shortcut the voice key and saves it; empty turns the key
// off. Keys the desktop refuses are not saved: the previous shortcut keeps
// working and the error says why.
func (v *VoiceKey) SetShortcut(shortcut string) (VoiceShortcutSettings, error) {
	shortcut = strings.TrimSpace(shortcut)
	v.mu.Lock()
	defer v.mu.Unlock()
	if err := v.loadLocked(); err != nil {
		return VoiceShortcutSettings{}, err
	}
	previous := v.registered
	if err := v.registerLocked(shortcut); err != nil {
		if previous != "" && v.registerLocked(previous) != nil {
			v.lastError = "Your previous shortcut stopped working too. Choose another."
		}
		return v.settingsLocked(), err
	}
	if err := v.saveLocked(shortcut); err != nil {
		_ = v.registerLocked(previous)
		return v.settingsLocked(), err
	}
	v.shortcut, v.lastError = shortcut, ""
	return v.settingsLocked(), nil
}

// RecordShortcut pauses the voice key while Settings records new keys, so
// pressing the current ones records them instead of starting to listen, and
// resumes it when recording ends.
func (v *VoiceKey) RecordShortcut(recording bool) (VoiceShortcutSettings, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if err := v.loadLocked(); err != nil {
		return VoiceShortcutSettings{}, err
	}
	target := v.shortcut
	if recording {
		target = ""
	}
	v.lastError = ""
	if err := v.registerLocked(target); err != nil {
		v.lastError = err.Error()
	}
	return v.settingsLocked(), nil
}

// ShowIsland shows view in the island at the top centre of the display the
// pointer is on, and gives the island the keyboard (Esc cancels, Enter is
// Done). The island is a panel: over every app and full-screen app, out of
// the taskbar, Dock and app switcher, and on macOS it takes the keyboard
// without activating herdrup.
func (v *VoiceKey) ShowIsland(view VoiceIslandView) {
	v.mu.Lock()
	v.view = view
	island := v.island
	created := island == nil
	if created {
		island = mygo.NewWindow(mygo.WindowOptions{
			Title:           "Voice command",
			URL:             v.islandURL,
			Width:           voiceIslandWidth,
			Height:          160,
			MinWidth:        voiceIslandWidth,
			MaxWidth:        voiceIslandWidth,
			FitContent:      true,
			Hidden:          true,
			Frameless:       true,
			Transparent:     true,
			AlwaysOnTop:     true,
			SkipTaskbar:     true,
			DisableShadow:   true,
			DisableResize:   true,
			DisableMinimize: true,
			DisableMaximize: true,
			Panel:           true,
		})
		// Closing the island (Cmd+W, Alt+F4, quitting) cancels the capture; the
		// next one opens a new island.
		island.OnClosed(func() {
			v.mu.Lock()
			if v.island == island {
				v.island = nil
			}
			v.mu.Unlock()
			VoiceIslandActed.Broadcast(VoiceIslandAction{Action: "cancel"})
		})
		v.island = island
	}
	v.mu.Unlock()
	VoiceIslandChanged.Broadcast(view)
	if !island.IsVisible() {
		display := mygo.Screen.DisplayNearestPoint(mygo.Screen.CursorScreenPoint())
		x, y := islandOrigin(display.WorkArea)
		island.SetPosition(x, y)
	}
	island.Show()
	island.Focus()
}

// islandOrigin is the island's top-left corner in work area: centred, just
// under its top edge.
func islandOrigin(work mygo.Rectangle) (int, int) {
	return work.X + (work.Width-voiceIslandWidth)/2, work.Y + voiceIslandGap
}

// HideIsland hides the island; the next ShowIsland reuses it.
func (v *VoiceKey) HideIsland() {
	v.mu.Lock()
	island := v.island
	v.view = VoiceIslandView{}
	v.mu.Unlock()
	if island != nil {
		island.Hide()
	}
}

// IslandView is the view the island shows: the island page asks once it
// has loaded, as the first view went out before it listened.
func (v *VoiceKey) IslandView() VoiceIslandView {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.view
}

// IslandAct reports one of the island's buttons to the main window's page.
func (v *VoiceKey) IslandAct(action VoiceIslandAction) {
	VoiceIslandActed.Broadcast(action)
}

// ShowMain brings herdrup's window to the front, for an agent a voice
// command opened.
func (v *VoiceKey) ShowMain() {
	if win := v.main(); win != nil {
		showWindow(win)
	}
}
