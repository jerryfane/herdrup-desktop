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
	var viewType func() uintptr
	var terminate func(view uintptr)
	if err := bindSymbols(lib, map[string]any{
		"webkit_web_view_get_type":              &viewType,
		"webkit_web_view_terminate_web_process": &terminate,
	}); err != nil {
		return err
	}
	gtk, err := loadGTKTree()
	if err != nil {
		return err
	}
	var result error
	mygo.RunOnMain(func() {
		view := gtk.find(win.NativeHandle(), viewType())
		if view == 0 {
			result = errors.New("no WebKitWebView in the window")
			return
		}
		terminate(view)
	})
	return result
}
