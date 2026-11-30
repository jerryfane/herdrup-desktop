package main

import (
	"testing"

	"github.com/egoist/mygo"
)

// refreshItem is the menu bar's item that holds ⌘R (Ctrl+R), nil without one.
func refreshItem(items []*mygo.MenuItem) *mygo.MenuItem {
	for _, it := range items {
		if it.Accelerator == "CmdOrCtrl+R" || it.Role == mygo.RoleReload || it.Role == mygo.RoleViewMenu {
			return it
		}
		if found := refreshItem(it.Submenu); found != nil {
			return found
		}
	}
	return nil
}

// On macOS ⌘R reaches the page only while WKWebView is the window's first
// responder; the menu bar's View > Refresh takes it otherwise and asks the page
// for its Refresh. It never reloads the web view (mygo's Reload role).
func TestTheMacMenuBarHoldsRefresh(t *testing.T) {
	item := refreshItem(menuBar("darwin"))
	if item == nil {
		t.Fatal("no menu item holds ⌘R")
	}
	if item.Label != "Refresh" || item.Accelerator != "CmdOrCtrl+R" || item.Role != "" || item.Click == nil {
		t.Fatalf("⌘R is %+v", item)
	}
	item.Click(item, nil) // no window: RefreshChosen goes to no page
}

// Linux and Windows menu bars take their shortcuts before the page: Ctrl+R stays
// the page's (main.ts) and, in a terminal, the shell's.
func TestOtherMenuBarsLeaveCtrlRToThePage(t *testing.T) {
	for _, goos := range []string{"linux", "windows"} {
		if item := refreshItem(menuBar(goos)); item != nil {
			t.Errorf("%s: %+v holds Ctrl+R", goos, item)
		}
	}
}
