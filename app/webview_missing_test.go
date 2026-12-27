package main

import (
	"slices"
	"testing"

	"github.com/egoist/mygo"
)

// #438: Download opens Microsoft's page; closing the box, with its button or
// Esc, opens nothing.
func TestOfferWebViewOpensTheDownloadOnlyWhenAsked(t *testing.T) {
	for _, press := range []string{"Download", "Close", "Esc"} {
		t.Run(press, func(t *testing.T) {
			var opened []string
			offerWebView(func(o mygo.MessageOptions) (mygo.MessageResult, error) {
				button := slices.Index(o.Buttons, press)
				if press == "Esc" {
					button = o.CancelButton
				}
				return mygo.MessageResult{Button: button}, nil
			}, func(url string) error {
				opened = append(opened, url)
				return nil
			})
			var want []string
			if press == "Download" {
				want = []string{webViewDownload}
			}
			if !slices.Equal(opened, want) {
				t.Fatalf("opened %q, want %q", opened, want)
			}
		})
	}
}
