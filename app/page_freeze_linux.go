//go:build !android

package main

import (
	"errors"

	"github.com/ebitengine/purego"
	"github.com/egoist/mygo"
)

// endWebProcess ends the web process of win's page, which WebKitGTK then
// reports as gone ("terminated by API").
func endWebProcess(win *mygo.Window) error {
	lib, err := purego.Dlopen("libwebkitgtk-6.0.so.4", purego.RTLD_NOW|purego.RTLD_GLOBAL)
	if err != nil {
		return err
	}
	var terminate func(view uintptr)
	if err := bindSymbols(lib, map[string]any{
		"webkit_web_view_terminate_web_process": &terminate,
	}); err != nil {
		return err
	}
	var result error
	mygo.RunOnMain(func() {
		view := win.Page().NativeHandle()
		if view == 0 {
			result = errors.New("the window has closed")
			return
		}
		terminate(view)
	})
	return result
}
