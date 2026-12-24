//go:build android

package main

import (
	"context"
	"sync"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/plugins/camera"
	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// ScanQR opens a native fullscreen camera scanner window on Android and returns
// the first QR code it reads, or context.Canceled if the user backs out or ctx
// is canceled.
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
		w = mygo.NewWindow(mygo.WindowOptions{
			Title: "Scan QR code",
			Content: ui.View(func() {
				ui.Box().Style(fill).Children(func() {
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
					).OnClick(func() {
						finish(w, "", context.Canceled)
					}).Children(func() {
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
			w.Close()
			finish(nil, "", err)
			winReady <- nil
			return
		}
		cam = c
		var destroyOnce sync.Once
		w.OnClosed(func() {
			destroyOnce.Do(cam.Destroy)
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
