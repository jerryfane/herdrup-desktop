// Herdrup Desktop shows the agents of a herdr machine in a window.
package main

import (
	"log"
	"os"
	"path/filepath"
	"runtime"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/protocol"
	"github.com/jerryfane/herdrup-desktop/internal/design"
)

func main() {
	firstRun := armFirstRunDeadline()
	fitWebKitSandbox()
	isMobile := runtime.GOOS == "android" || runtime.GOOS == "ios"
	// Linux keeps the data of the app's former name apart (userdata_rename.go).
	if !isMobile {
		if config, err := os.UserConfigDir(); err == nil && !smokeEnabled() {
			if err := moveFormerUserData(config, mygo.App.Name()); err != nil {
				log.Printf("user data of %q stays where it was: %v", formerAppName, err)
			}
		}
	}
	dir, err := mygo.App.Path(mygo.PathUserData)
	if err != nil {
		log.Fatal(err)
	}
	pageURL := "/"
	if smokeEnabled() {
		// Test-hook runs start with no saved state: on a persistent CI
		// machine the user data would carry the previous run's pinned host
		// key (each fakeherdr has a new one) into the next. The directory is
		// in TMPDIR, which a CI runner clears after the job; the runs exit
		// with os.Exit, so a deferred removal would not run.
		if dir, err = os.MkdirTemp("", "herdrup-smoke-"); err != nil {
			log.Fatal(err)
		}
		// Web storage belongs to an origin, not Desk's data directory. A
		// fresh asset host isolates native webview preferences on every OS.
		pageURL = "mygo://" + filepath.Base(dir) + "/"
	}
	desk := newDesk(dir)
	desk.usage.url = usagePingURL()
	desk.firstSteps.url = firstStepURL()
	desk.crash.url = crashReportURL()
	desk.firstSteps.start()
	if err := prepareReferenceHosts(desk); err != nil {
		log.Fatal("reference host metadata: ", err)
	}
	if !smokeEnabled() {
		// Downloaded Gram files go under the user cache directory, which the
		// system may clear; smoke runs keep everything in their temp dir.
		if cache, err := mygo.App.Path(mygo.PathCache); err == nil {
			desk.cacheDir = cache
			desk.boards.dir = filepath.Join(cache, "boards")
		}
	}
	mygo.Bind(desk)
	if useCustomMediaScheme(runtime.GOOS) {
		if err := protocol.Handle(chatMediaScheme, desk.mediaHandler()); err != nil {
			log.Printf("chat media protocol: %v", err)
		}
	}
	if err := protocol.Handle(interactivePageScheme, desk.pageHandler()); err != nil {
		log.Printf("interactive page protocol: %v", err)
	}
	mygo.Bind(Symbols{})
	dictation := &Dictation{voice: bindVoice(desk), dataDir: dir}
	mygo.Bind(dictation)
	mygo.App.OnBeforeQuit(func(*mygo.QuitEvent) {
		dictation.stopAll()
		desk.Disconnect()
		desk.closeMediaServer()
	})
	mygo.App.OnDidResignActive(dictation.stopRecording)

	if !isMobile {
		installMenuBar()
	}
	var win *mygo.Window
	voiceKey := newVoiceKey(dir, pageURL+"voice-island.html", func() *mygo.Window { return win })
	mygo.Bind(voiceKey)
	mygo.App.OnOpenURL(func(url string) {
		if (desk.queueGuestInvitation(url) || desk.queuePairingLink(url) || desk.queueAccountLink(url) || desk.queueMCPConnectLink(url)) && win != nil {
			showWindow(win)
		}
	})
	// One Herdrup at a time, so launching it again brings back the window
	// that closing hid to the tray, also where no tray icon is drawn
	// (GNOME without its AppIndicator extension). Test-hook runs and mobile
	// OSes (which manage single-instance lifecycles natively) are left out.
	if !isMobile && !smokeEnabled() && !refEnabled() {
		if !mygo.App.RequestSingleInstanceLock() {
			return
		}
		// The Store's package declares herdrup:// in its manifest
		// (packaging/msix/AppxManifest.xml), which Windows registers with the
		// package and removes with it; a registration of the app's own would
		// outlive an uninstall, pointing at a folder that is gone.
		if !storeEnabled() {
			if err := mygo.App.RegisterURLScheme("herdrup"); err != nil {
				log.Printf("Could not register invitation links: %v", err)
			}
		}
		mygo.App.OnSecondInstance(func([]string, string) {
			if win != nil {
				showWindow(win)
			}
		})
	}
	// Earlier launches' crashes become reports; this launch's go to its crash
	// file (crash_reports.go). Only while usage sharing is on, and only in
	// the instance that holds the lock: a second launch exits above, before
	// it could take the running instance's crash file for an old one.
	desk.crash.start()
	// Follows stable releases, previews too with Get previews on; the checks
	// never run in smoke builds or mobile store builds.
	if !isMobile {
		desk.startAppUpdateChecks()
	}
	onNotificationClick(desk, &win)
	desk.startMobilePush(&win)
	mygo.App.WhenReady(func() {
		// The same lookup as the window's own, which panics without the runtime.
		if runtime.GOOS == "windows" && !mygo.WebViewAvailable() {
			offerWebView(mygo.Dialog.Message, mygoOpenExternal)
			mygo.App.Quit()
			return
		}
		// Not before: it reads the credential store, on Linux through GLib, which reads the
		// environment, while mygo still changes that at start-up. Both at once can crash.
		if !smokeEnabled() && !refEnabled() {
			desk.startMachineSync()
		}
		// Early WebKit features apply only to a page started after they are on,
		// so the page loads once they are set; with none, the window loads it.
		features, url := webkitFeaturesToEnable(), pageURL
		if len(features) > 0 {
			url = ""
		}
		options := mygo.WindowOptions{
			Title:  "herdrup",
			Width:  960,
			Height: 680,
			// Narrower than 600 the page takes the phone's one-column layout
			// (style.css, "Phone layout"), so the window may be as narrow as a phone.
			MinWidth:        320,
			MinHeight:       420,
			BackgroundColor: design.ColorGround,
			StateKey:        "main",
			URL:             url,
			Page:            mygo.PageOptions{PreloadScript: smokePreload() + refPreload() + videoGuardPreload()},
			// The menu bar of Linux and Windows windows stays out of the
			// way of herdrup's layout until Alt or F10; its shortcuts work.
			AutoHideMenuBar: true,
		}
		if kioskEnabled() {
			// The device's only app (kiosk.go): the whole screen, no title bar,
			// no size of its own to restore or keep to. No shadow either: on
			// Wayland (cage) mygo would otherwise have GTK decorate a frameless
			// window itself (client-side, around the page); without, GTK draws
			// nothing (gtk_window_set_decorated false).
			options.Frameless, options.FullScreen, options.DisableShadow = true, true, true
			options.MinWidth, options.MinHeight, options.StateKey = 0, 0, ""
		}
		smokeWindowOptions(&options)
		win = mygo.NewWindow(options)
		desk.setSiteWindow(win)
		if len(features) > 0 {
			if err := enableWebKitFeatures(win, features); err != nil {
				log.Printf("WebKit features: keeping the engine's layout (%v)", err)
			}
			if err := win.Page().LoadURL(pageURL); err != nil {
				log.Fatal(err)
			}
		}
		// A web content process that dies is reported without a stack.
		win.Page().OnRenderProcessGone(desk.crash.renderGone)
		desk.watchPageFreezes(win, dictation.stopAll)
		// Wire both OnWillNavigate and OnWillFrameNavigate (SPEC-step3-4 section 9.2:
		// Linux WebKitGTK < 2.56 may route subframe navigations through OnWillNavigate).
		appOrigin := appOriginFromPageURL(pageURL)
		win.Page().OnWillNavigate(func(e *mygo.NavigateEvent) {
			if !desk.pageMainNavAllowed(appOrigin, e.URL) && !desk.isAllowedSiteFrameURL(e.URL) {
				e.PreventDefault()
			}
		})
		win.Page().OnWillFrameNavigate(func(e *mygo.NavigateEvent) {
			if !desk.pageFrameNavAllowed(e.URL) && !desk.isAllowedSiteFrameURL(e.URL) {
				e.PreventDefault()
			}
		})
		// Defense-in-depth content rules on WebKit engines only (SPEC-step3-4 section 9.5:
		// Windows WebView2 cannot scope rules to subframes on the shared main window).
		if shouldApplyPageContentRules(runtime.GOOS) {
			go func() {
				rules, err := mygo.CompileContentRules("herdrup-page-sandbox", interactivePageContentRulesJSON())
				if err != nil {
					// A WebKit without if-frame-url (before macOS 13) refuses the whole list:
					// keep at least the file:// and ftp:// block; the page's own CSP blocks the rest.
					log.Printf("interactive page content rules: %v", err)
					rules, err = mygo.CompileContentRules("herdrup-page-files", localFileContentRulesJSON())
				}
				if err != nil {
					log.Printf("local file content rules: %v", err)
					return
				}
				win.Page().SetContentRules(rules)
			}()
		}
		if !isMobile {
			startPresence(desk, win)
		}
		// No first render after 30 s: the log says where startup is (startup_watch.go).
		watchStartup(win)
		// The anonymous usage count: on start and when the window comes back,
		// at most once a UTC day (usage_ping.go).
		desk.usage.trigger()
		desk.firstSteps.recordOpened()
		win.OnFocus(desk.usage.trigger)
		// Coming back to the window checks for a newer herdrup once 10
		// minutes have passed since the last check (desk_updates_app.go).
		if !isMobile {
			win.OnFocus(desk.nudgeAppUpdates)
		}
		win.OnClose(func(*mygo.CloseEvent) {
			dictation.stopAll()
			desk.closeSitesAndPages()
		})
		if refEnabled() {
			runRef(desk, win)
			return
		}
		if smokeEnabled() {
			runSmoke(desk, win, firstRun)
			return
		}
		// The voice key listens from any app; the device's only app and mobile
		// builds have nothing else to listen from. Off the main thread:
		// registering waits for it.
		if !isMobile && !kioskEnabled() {
			go voiceKey.start()
		}
		// Reconnect to the saved machine when it logs in with a key; a
		// password is never saved, so those wait for the user.
		if m, err := desk.Machine(); err == nil && m != nil && m.KeyPath != "" {
			desk.start(*m, "")
		}
	})
	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}
