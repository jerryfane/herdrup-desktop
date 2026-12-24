//go:build android

package main

import (
	"context"
	"log"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/plugins/push"
)

// startMobilePush configures Firebase Cloud Messaging on Android (when Firebase
// build config is supplied via -ldflags or dev env vars), enrolls tokens with
// the existing HerdrUp push relay, and routes tapped notifications to agents.
func (d *Desk) startMobilePush(win **mygo.Window) {
	d.mobilePush.init("android", resolvePushRelayURL())

	push.OnOpened(func(data []byte) {
		if _, ok := d.handleMobilePushOpened(data); ok && win != nil && *win != nil {
			showWindow(*win)
		}
	})

	fb := resolveAndroidFirebaseConfig()
	if !fb.complete() {
		d.mobilePush.setUnconfigured("Push notifications require Firebase configuration in this build.")
		return
	}

	push.OnToken(func(token string) {
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			if err := d.onMobilePushToken(ctx, token); err != nil {
				log.Printf("android push token sync: %v", err)
			}
		}()
	})

	mygo.App.WhenReady(func() {
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			if err := push.Configure(ctx, push.Firebase{
				ProjectID: fb.ProjectID,
				AppID:     fb.AppID,
				APIKey:    fb.APIKey,
				SenderID:  fb.SenderID,
			}); err != nil {
				log.Printf("android push configure: %v", err)
				d.mobilePush.setUnconfigured(err.Error())
				return
			}
			token, err := push.Register(ctx)
			if err != nil {
				log.Printf("android push register: %v", err)
				d.mobilePush.setUnconfigured(err.Error())
				return
			}
			if err := d.onMobilePushToken(ctx, token); err != nil {
				log.Printf("android push enroll: %v", err)
			}
		}()
	})
}
