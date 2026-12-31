// Package webprocess ends the process that runs the app's page on Android, where a page that hangs
// holds the whole window.
package webprocess

import (
	"context"

	"github.com/egoist/mygo"
)

const pluginID = "webprocess"

// End ends the page's process, also while the page answers nothing. The window then reports
// OnRenderProcessGone and Reload loads the page again.
func End(ctx context.Context) error {
	return mygo.Native(pluginID).Call(ctx, "end", nil, nil)
}
