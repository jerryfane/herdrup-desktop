package main

import (
	"log"

	"github.com/egoist/mygo"
)

// webViewDownload is Microsoft's page for people who need the WebView2 Runtime
// (https://learn.microsoft.com/microsoft-edge/webview2/concepts/distribution).
const webViewDownload = "https://developer.microsoft.com/microsoft-edge/webview2/consumer/"

// offerWebView says why herdrup can't open on a PC without the WebView2
// Runtime, which some Windows 10 PCs lack, and opens Microsoft's download page
// when asked to (#438).
func offerWebView(ask func(mygo.MessageOptions) (mygo.MessageResult, error), open func(string) error) {
	const download, closeBox = 0, 1
	answer, err := ask(mygo.MessageOptions{
		Type:    mygo.MessageWarning,
		Message: "herdrup needs Microsoft WebView2",
		Detail: "This PC doesn't have it. Download the free WebView2 Runtime from Microsoft, install it, then open herdrup again.\n\n" +
			webViewDownload,
		Buttons:       []string{download: "Download", closeBox: "Close"},
		DefaultButton: download,
		CancelButton:  closeBox,
	})
	if err != nil {
		log.Printf("WebView2 Runtime missing: %v", err)
		return
	}
	if answer.Button != download {
		return
	}
	if err := open(webViewDownload); err != nil {
		log.Printf("WebView2 download page: %v", err)
	}
}
