package main

import (
	"errors"
	"syscall"

	"github.com/egoist/mygo"
)

// endWebProcess ends the web content process of win's page, which WebKit then
// reports as gone ("terminated").
func endWebProcess(win *mygo.Window) error {
	pid := win.Page().ProcessID()
	if pid <= 1 {
		return errors.New("WebKit doesn't say which process it is")
	}
	return syscall.Kill(pid, syscall.SIGKILL)
}
