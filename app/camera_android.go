//go:build android

package main

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/plugins/camera"
	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// ScanQR opens a native fullscreen camera scanner window on Android and returns
// the first QR code it reads, or context.Canceled if the user backs out or ctx
// is canceled, or a permission/camera error if the camera cannot start.
func (d *Desk) ScanQR(ctx context.Context) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	type scanResult struct {
		text string
		err  error
	}
	ch := make(chan scanResult, 1)
	var once sync.Once
	finish := func(win *mygo.Window, text string, err error) {
		once.Do(func() {
			ch <- scanResult{text: text, err: err}
			if win != nil {
				mygo.RunOnMain(func() { win.Close() })
			}
		})
	}

	winReady := make(chan *mygo.Window, 1)
	mygo.RunOnMain(func() {
		var cam *camera.Camera
		var w *mygo.Window
		fill := s.Of(s.Width(s.Fill), s.Height(s.Fill))
		white := s.RGB(255, 255, 255)
		scrim := s.RGBA(0, 0, 0, 0.65)
		cancelScan := func() { finish(w, "", context.Canceled) }
		w = mygo.NewWindow(mygo.WindowOptions{
			Title: "Scan QR code",
			Content: ui.View(func() {
				ui.Box().Style(fill).Children(func() {
					// Register Back/Escape so Android system Back cancels the
					// scanner instead of leaving the app (ui/touch.go tellBack).
					ui.Shortcut(0, ui.KeyBack, cancelScan)
					ui.Shortcut(0, ui.KeyEscape, cancelScan)
					if cam != nil {
						ui.WebView(cam).Style(fill)
					}
					ui.Box().Style(
						s.Position(s.Absolute),
						s.Top(16),
						s.Left(16),
						s.Padding(10, 16),
						s.Radius(20),
						s.Background(scrim),
					).OnClick(cancelScan).Children(func() {
						ui.Text("Cancel").Style(s.TextColor(white))
					})
					ui.Box().Style(
						s.Position(s.Absolute),
						s.Bottom(32),
						s.Left(24),
						s.Right(24),
						s.Padding(12, 16),
						s.Radius(14),
						s.Background(scrim),
					).Children(func() {
						ui.Text("Point your camera at the QR code").Style(s.TextColor(white))
					})
				})
			}),
		})

		// Subscribe to camera permission/bind errors before creating the camera
		// so a denied permission prompt closes the scanner and reaches the page.
		offErr := mygo.Native("camera").On("error", func(data []byte) {
			var e struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			}
			if json.Unmarshal(data, &e) == nil {
				switch e.Code {
				case "permission_denied":
					finish(w, "", errors.New("camera_permission_denied"))
				default:
					if msg := strings.TrimSpace(e.Message); msg != "" {
						finish(w, "", errors.New(msg))
					}
				}
			}
		})

		// Create the camera preview once after the window exists (never inside
		// ui.View, which re-runs on layout updates and would leak previews).
		c, err := camera.New(w, camera.Options{
			OnCode: func(code camera.Code) {
				if code.Text != "" {
					finish(w, code.Text, nil)
				}
			},
		})
		if err != nil {
			offErr()
			w.Close()
			finish(nil, "", err)
			winReady <- nil
			return
		}
		cam = c
		var destroyOnce sync.Once
		w.OnClosed(func() {
			destroyOnce.Do(func() {
				offErr()
				cam.Destroy()
			})
			finish(nil, "", context.Canceled)
		})
		w.Update(func() {})
		winReady <- w
	})

	scanWin := <-winReady
	select {
	case res := <-ch:
		return res.text, res.err
	case <-ctx.Done():
		finish(scanWin, "", ctx.Err())
		res := <-ch
		return res.text, res.err
	}
}
