//go:build darwin && !ios

package main

import (
	"errors"
	"fmt"
	"math"
	"runtime"
	"sync"
	"unsafe"

	"github.com/ebitengine/purego"
	"github.com/ebitengine/purego/objc"
	"github.com/egoist/mygo"
)

// macOS embedded untrusted child WKWebView driver.
//
// Each open tab gets:
//   - WKWebsiteDataStore.nonPersistentDataStore (ephemeral, isolated from app & other tabs)
//   - A fresh empty WKUserContentController (zero script message handlers, zero user scripts)
//   - Zero custom URL scheme handlers (mygo://, herdrup-page://, herdrup-media:// unreachable)
//   - WKNavigationDelegate & WKUIDelegate enforcing http(s)-only main-frame navigation
//     and keeping target="_blank"/window.open inside the same tab
//   - KVO observers for URL, title, canGoBack, canGoForward, loading (so SPAs like
//     YouTube update the address bar and Back/Forward without injecting any JS)

type nbPoint struct{ X, Y float64 }
type nbSize struct{ Width, Height float64 }
type nbRect struct {
	Origin nbPoint
	Size   nbSize
}

const (
	nbUTF8Encoding       = 4 // NSUTF8StringEncoding
	nbWindowAbove        = 1 // NSWindowAbove
	nbKVOOptionNew       = 1 // NSKeyValueObservingOptionNew
	nbPNGFileType        = 4 // NSBitmapImageFileTypePNG
	nbURLErrorCancelled  = -999
	nbWebKitPolicyChange = 102
)

var nbObservedKeys = [...]string{"URL", "title", "canGoBack", "canGoForward", "loading"}

var nbKit struct {
	once sync.Once
	err  error

	msgSend  uintptr
	poolPush uintptr
	poolPop  uintptr

	getRect    func(obj objc.ID, sel objc.SEL) nbRect
	setRect    func(obj objc.ID, sel objc.SEL, r nbRect)
	initRectID func(obj objc.ID, sel objc.SEL, r nbRect, cfg objc.ID) objc.ID

	delegateClass objc.ID
}

var (
	nbMu         sync.Mutex
	nbByDelegate = map[objc.ID]*darwinNativeBrowserTab{}
)

func defaultNativeBrowserDriver() nativeBrowserDriver {
	return darwinNativeBrowserDriver{}
}

type darwinNativeBrowserDriver struct{}

func (darwinNativeBrowserDriver) Supported(win *mygo.Window) bool {
	if win == nil || win.NativeHandle() == 0 {
		return false
	}
	return nbLoad() == nil
}

func (darwinNativeBrowserDriver) Open(
	win *mygo.Window,
	tabID, rawURL string,
	rect NativeBrowserRect,
	onState func(NativeBrowserState),
) (nativeBrowserTab, error) {
	if win == nil || win.NativeHandle() == 0 {
		return nil, errors.New("native window unavailable")
	}
	if err := nbLoad(); err != nil {
		return nil, err
	}
	var (
		tab     *darwinNativeBrowserTab
		openErr error
	)
	mygo.RunOnMain(func() {
		nbWithPool(func() {
			nsWin := objc.ID(win.NativeHandle())
			contentView := nbSend(nsWin, "contentView")
			if contentView == 0 {
				openErr = errors.New("window content view unavailable")
				return
			}
			bounds := nbKit.getRect(contentView, nbSel("bounds"))
			frame, visible := nbFrameForRect(bounds, rect)

			// Isolated, untrusted WKWebViewConfiguration:
			// ephemeral non-persistent store, empty user content controller, no app schemes.
			cfg := nbSend(nbSend(nbClass("WKWebViewConfiguration"), "alloc"), "init")
			if cfg == 0 {
				openErr = errors.New("could not create WKWebViewConfiguration")
				return
			}
			store := nbSend(nbClass("WKWebsiteDataStore"), "nonPersistentDataStore")
			if store == 0 {
				nbRelease(cfg)
				openErr = errors.New("could not create private browser storage")
				return
			}
			nbSend(cfg, "setWebsiteDataStore:", uintptr(store))

			web := nbKit.initRectID(nbSend(nbClass("WKWebView"), "alloc"), nbSel("initWithFrame:configuration:"), frame, cfg)
			nbRelease(cfg)
			if web == 0 {
				openErr = errors.New("could not create WKWebView")
				return
			}
			nbSend(web, "setAutoresizingMask:", 0)
			nbSend(web, "setWantsLayer:", 1)
			if layer := nbSend(web, "layer"); layer != 0 {
				nbSend(layer, "setMasksToBounds:", 1)
			}

			delegate := nbSend(nbSend(nbKit.delegateClass, "alloc"), "init")
			if delegate == 0 {
				nbRelease(web)
				openErr = errors.New("could not create WKWebView delegate")
				return
			}

			tab = &darwinNativeBrowserTab{
				tabID:       tabID,
				nsWin:       nsWin,
				contentView: contentView,
				web:         web,
				delegate:    delegate,
				onState:     onState,
			}

			nbMu.Lock()
			nbByDelegate[delegate] = tab
			nbMu.Unlock()

			nbSend(web, "setNavigationDelegate:", uintptr(delegate))
			nbSend(web, "setUIDelegate:", uintptr(delegate))
			for _, key := range nbObservedKeys {
				nbSend(web, "addObserver:forKeyPath:options:context:",
					uintptr(delegate), uintptr(nbNSString(key)), nbKVOOptionNew, 0)
			}

			nbSend(contentView, "addSubview:positioned:relativeTo:", uintptr(web), nbWindowAbove, 0)
			nbSend(web, "setHidden:", nbBoolArg(!visible))

			if u := nbNSURL(rawURL); u != 0 {
				req := nbSend(nbClass("NSURLRequest"), "requestWithURL:", uintptr(u))
				nbSend(web, "loadRequest:", uintptr(req))
			}
		})
	})
	if openErr != nil {
		return nil, openErr
	}
	return tab, nil
}

type darwinNativeBrowserTab struct {
	tabID       string
	nsWin       objc.ID
	contentView objc.ID
	web         objc.ID
	delegate    objc.ID
	onState     func(NativeBrowserState)

	mu        sync.Mutex
	closed    bool
	lastState NativeBrowserState
	hasState  bool
}

func (t *darwinNativeBrowserTab) isClosed() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.closed
}

func (t *darwinNativeBrowserTab) emitState(nsErr objc.ID) {
	if t.isClosed() || t.onState == nil {
		return
	}
	var currentURL string
	if u := nbSend(t.web, "URL"); u != 0 {
		currentURL = nbGoString(nbSend(u, "absoluteString"))
	}
	errMsg := nbNavErrorString(nsErr)
	if nsErr != 0 {
		if errMsg == "" {
			return
		}
		info := nbSend(nsErr, "userInfo")
		failed := nbGoString(nbSend(info, "objectForKey:", uintptr(nbNSString("NSErrorFailingURLStringKey"))))
		if _, err := validateNativeBrowserURL(failed); err == nil {
			currentURL = failed
		}
	}
	title := nbGoString(nbSend(t.web, "title"))
	st := NativeBrowserState{
		TabID:        t.tabID,
		URL:          currentURL,
		Title:        title,
		CanGoBack:    nbSendBool(t.web, "canGoBack"),
		CanGoForward: nbSendBool(t.web, "canGoForward"),
		Loading:      nbSendBool(t.web, "isLoading"),
		Error:        errMsg,
	}
	t.mu.Lock()
	if t.closed {
		t.mu.Unlock()
		return
	}
	if t.hasState && st == t.lastState && errMsg == "" {
		t.mu.Unlock()
		return
	}
	t.lastState = st
	t.hasState = true
	t.mu.Unlock()

	// Broadcast enqueues without waiting for JavaScript. Keep WebKit's event order.
	t.onState(st)
}

func (t *darwinNativeBrowserTab) Navigate(rawURL string) error {
	if t.isClosed() {
		return errors.New("browser tab is closed")
	}
	var navErr error
	mygo.RunOnMain(func() {
		if t.isClosed() {
			navErr = errors.New("browser tab is closed")
			return
		}
		nbWithPool(func() {
			u := nbNSURL(rawURL)
			if u == 0 {
				navErr = errors.New("invalid URL")
				return
			}
			req := nbSend(nbClass("NSURLRequest"), "requestWithURL:", uintptr(u))
			nbSend(t.web, "loadRequest:", uintptr(req))
		})
	})
	return navErr
}

func (t *darwinNativeBrowserTab) SetRect(rect NativeBrowserRect) error {
	if t.isClosed() {
		return nil
	}
	mygo.RunOnMain(func() {
		if t.isClosed() {
			return
		}
		nbWithPool(func() {
			bounds := nbKit.getRect(t.contentView, nbSel("bounds"))
			frame, visible := nbFrameForRect(bounds, rect)
			if visible {
				nbKit.setRect(t.web, nbSel("setFrame:"), frame)
				nbSend(t.web, "setHidden:", 0)
			} else {
				t.resignFocusIfNeeded()
				nbSend(t.web, "setHidden:", 1)
			}
		})
	})
	return nil
}

func (t *darwinNativeBrowserTab) GoBack() error {
	if t.isClosed() {
		return errors.New("browser tab is closed")
	}
	mygo.RunOnMain(func() {
		if !t.isClosed() && nbSendBool(t.web, "canGoBack") {
			nbWithPool(func() { nbSend(t.web, "goBack") })
		}
	})
	return nil
}

func (t *darwinNativeBrowserTab) GoForward() error {
	if t.isClosed() {
		return errors.New("browser tab is closed")
	}
	mygo.RunOnMain(func() {
		if !t.isClosed() && nbSendBool(t.web, "canGoForward") {
			nbWithPool(func() { nbSend(t.web, "goForward") })
		}
	})
	return nil
}

func (t *darwinNativeBrowserTab) Reload() error {
	if t.isClosed() {
		return errors.New("browser tab is closed")
	}
	mygo.RunOnMain(func() {
		if !t.isClosed() {
			nbWithPool(func() { nbSend(t.web, "reload") })
		}
	})
	return nil
}

func (t *darwinNativeBrowserTab) CapturePNG() ([]byte, error) {
	if t.isClosed() {
		return nil, errors.New("browser tab is closed")
	}
	type snapResult struct {
		data []byte
		err  error
	}
	ch := make(chan snapResult, 1)
	mygo.RunOnMain(func() {
		if t.isClosed() {
			ch <- snapResult{err: errors.New("browser tab is closed")}
			return
		}
		nbWithPool(func() {
			var blk objc.Block
			blk = objc.NewBlock(func(_ objc.Block, img objc.ID, nsErr objc.ID) {
				defer blk.Release()
				if nsErr != 0 || img == 0 {
					msg := "snapshot failed"
					if nsErr != 0 {
						if s := nbGoString(nbSend(nsErr, "localizedDescription")); s != "" {
							msg = s
						}
					}
					ch <- snapResult{err: errors.New(msg)}
					return
				}
				nbWithPool(func() {
					tiff := nbSend(img, "TIFFRepresentation")
					rep := nbSend(nbClass("NSBitmapImageRep"), "imageRepWithData:", uintptr(tiff))
					if rep == 0 {
						ch <- snapResult{err: errors.New("could not encode snapshot")}
						return
					}
					props := nbSend(nbClass("NSDictionary"), "dictionary")
					data := nbSend(rep, "representationUsingType:properties:", nbPNGFileType, uintptr(props))
					ch <- snapResult{data: nbGoBytes(data)}
				})
			})
			nbSend(t.web, "takeSnapshotWithConfiguration:completionHandler:", 0, uintptr(blk))
		})
	})
	res := <-ch
	return res.data, res.err
}

func (t *darwinNativeBrowserTab) resignFocusIfNeeded() {
	first := nbSend(t.nsWin, "firstResponder")
	if first == 0 {
		return
	}
	if nbSendBool(first, "isKindOfClass:", uintptr(nbClass("NSView"))) &&
		nbSendBool(first, "isDescendantOf:", uintptr(t.web)) {
		// Return keyboard focus to the main app WebView when hiding/closing the child view.
		if mainWeb := findWebView(t.contentView); mainWeb != 0 && mainWeb != t.web {
			nbSend(t.nsWin, "makeFirstResponder:", uintptr(mainWeb))
		} else {
			nbSend(t.nsWin, "makeFirstResponder:", uintptr(t.contentView))
		}
	}
}

func (t *darwinNativeBrowserTab) Close() {
	t.mu.Lock()
	if t.closed {
		t.mu.Unlock()
		return
	}
	t.closed = true
	t.mu.Unlock()

	nbMu.Lock()
	delete(nbByDelegate, t.delegate)
	nbMu.Unlock()

	mygo.RunOnMain(func() {
		nbWithPool(func() {
			if t.web != 0 {
				t.resignFocusIfNeeded()
				nbSend(t.web, "stopLoading")
				nbSend(t.web, "setNavigationDelegate:", 0)
				nbSend(t.web, "setUIDelegate:", 0)
				for _, key := range nbObservedKeys {
					nbSend(t.web, "removeObserver:forKeyPath:", uintptr(t.delegate), uintptr(nbNSString(key)))
				}
				nbSend(t.web, "removeFromSuperview")
				nbRelease(t.web)
				t.web = 0
			}
			if t.delegate != 0 {
				nbRelease(t.delegate)
				t.delegate = 0
			}
		})
	})
}

func nbFrameForRect(contentBounds nbRect, rect NativeBrowserRect) (nbRect, bool) {
	if !rect.Visible || rect.Width <= 0 || rect.Height <= 0 ||
		contentBounds.Size.Width <= 0 || contentBounds.Size.Height <= 0 ||
		math.IsNaN(rect.X) || math.IsNaN(rect.Y) || math.IsNaN(rect.Width) || math.IsNaN(rect.Height) {
		return nbRect{}, false
	}
	x := math.Max(0, math.Min(rect.X, contentBounds.Size.Width))
	y := math.Max(0, math.Min(rect.Y, contentBounds.Size.Height))
	w := math.Max(0, math.Min(rect.Width, contentBounds.Size.Width-x))
	h := math.Max(0, math.Min(rect.Height, contentBounds.Size.Height-y))
	if w < 1 || h < 1 {
		return nbRect{}, false
	}
	nsY := contentBounds.Size.Height - y - h
	return nbRect{
		Origin: nbPoint{X: x, Y: nsY},
		Size:   nbSize{Width: w, Height: h},
	}, true
}

func nbLoad() error {
	nbKit.once.Do(func() { nbKit.err = nbInit() })
	return nbKit.err
}

func nbInit() error {
	libobjc, err := purego.Dlopen("/usr/lib/libobjc.A.dylib", purego.RTLD_GLOBAL|purego.RTLD_NOW)
	if err != nil {
		return fmt.Errorf("native browser: %w", err)
	}
	if _, err := purego.Dlopen("/System/Library/Frameworks/WebKit.framework/WebKit", purego.RTLD_GLOBAL|purego.RTLD_NOW); err != nil {
		return fmt.Errorf("native browser: %w", err)
	}
	sym := func(name string) uintptr {
		p, e := purego.Dlsym(libobjc, name)
		if e != nil && err == nil {
			err = fmt.Errorf("native browser: %w", e)
		}
		return p
	}
	nbKit.msgSend = sym("objc_msgSend")
	stret := nbKit.msgSend
	if runtime.GOARCH == "amd64" {
		stret = sym("objc_msgSend_stret")
	}
	nbKit.poolPush = sym("objc_autoreleasePoolPush")
	nbKit.poolPop = sym("objc_autoreleasePoolPop")
	if err != nil {
		return err
	}
	if objc.GetClass("WKWebView") == 0 {
		return errors.New("native browser: WKWebView unavailable")
	}
	purego.RegisterFunc(&nbKit.getRect, stret)
	purego.RegisterFunc(&nbKit.setRect, nbKit.msgSend)
	purego.RegisterFunc(&nbKit.initRectID, nbKit.msgSend)

	cls, err := nbRegisterDelegateClass()
	if err != nil {
		return err
	}
	nbKit.delegateClass = cls
	return nil
}

func nbLookupDelegate(self objc.ID) *darwinNativeBrowserTab {
	nbMu.Lock()
	tab := nbByDelegate[self]
	nbMu.Unlock()
	return tab
}

func nbRegisterDelegateClass() (objc.ID, error) {
	if existing := objc.GetClass("HerdrUpInsetBrowserDelegate"); existing != 0 {
		return objc.ID(existing), nil
	}
	var protos []*objc.Protocol
	for _, name := range []string{"WKNavigationDelegate", "WKUIDelegate"} {
		if p := objc.GetProtocol(name); p != nil {
			protos = append(protos, p)
		}
	}
	methods := []objc.MethodDef{
		{
			Cmd: nbSel("webView:decidePolicyForNavigationAction:decisionHandler:"),
			Fn: func(self objc.ID, _ objc.SEL, web, action objc.ID, handler uintptr) {
				req := nbSend(action, "request")
				u := nbSend(req, "URL")
				rawURL := nbGoString(nbSend(u, "absoluteString"))
				targetFrame := nbSend(action, "targetFrame")
				isNewWindow := targetFrame == 0
				isMainFrame := isNewWindow || nbSendBool(targetFrame, "isMainFrame")

				allow, loadInSame := nativeBrowserNavigationPolicy(rawURL, isMainFrame, isNewWindow)
				if loadInSame && req != 0 && web != 0 {
					nbSend(web, "loadRequest:", uintptr(req))
				}
				nbCallBlock(handler, nbBoolArg(allow))
			},
		},
		{
			Cmd: nbSel("webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:"),
			Fn: func(self objc.ID, _ objc.SEL, web, _cfg, action, _features objc.ID) objc.ID {
				req := nbSend(action, "request")
				u := nbSend(req, "URL")
				rawURL := nbGoString(nbSend(u, "absoluteString"))
				if _, loadInSame := nativeBrowserNavigationPolicy(rawURL, true, true); loadInSame && req != 0 && web != 0 {
					nbSend(web, "loadRequest:", uintptr(req))
				}
				return 0
			},
		},
		{
			Cmd: nbSel("webView:didStartProvisionalNavigation:"),
			Fn: func(self objc.ID, _ objc.SEL, _web, _nav objc.ID) {
				if tab := nbLookupDelegate(self); tab != nil {
					tab.emitState(0)
				}
			},
		},
		{
			Cmd: nbSel("webView:didCommitNavigation:"),
			Fn: func(self objc.ID, _ objc.SEL, _web, _nav objc.ID) {
				if tab := nbLookupDelegate(self); tab != nil {
					tab.emitState(0)
				}
			},
		},
		{
			Cmd: nbSel("webView:didFinishNavigation:"),
			Fn: func(self objc.ID, _ objc.SEL, _web, _nav objc.ID) {
				if tab := nbLookupDelegate(self); tab != nil {
					tab.emitState(0)
				}
			},
		},
		{
			Cmd: nbSel("webView:didFailProvisionalNavigation:withError:"),
			Fn: func(self objc.ID, _ objc.SEL, _web, _nav, nsErr objc.ID) {
				if tab := nbLookupDelegate(self); tab != nil {
					tab.emitState(nsErr)
				}
			},
		},
		{
			Cmd: nbSel("webView:didFailNavigation:withError:"),
			Fn: func(self objc.ID, _ objc.SEL, _web, _nav, nsErr objc.ID) {
				if tab := nbLookupDelegate(self); tab != nil {
					tab.emitState(nsErr)
				}
			},
		},
		{
			Cmd: nbSel("observeValueForKeyPath:ofObject:change:context:"),
			Fn: func(self objc.ID, _ objc.SEL, _keyPath, _obj, _change objc.ID, _ctx uintptr) {
				if tab := nbLookupDelegate(self); tab != nil {
					tab.emitState(0)
				}
			},
		},
	}
	cls, err := objc.RegisterClass("HerdrUpInsetBrowserDelegate", objc.GetClass("NSObject"), protos, nil, methods)
	if err != nil {
		return 0, fmt.Errorf("native browser: register delegate: %w", err)
	}
	return objc.ID(cls), nil
}

func nbNavErrorString(nsErr objc.ID) string {
	if nsErr == 0 {
		return ""
	}
	code := nbSendInt(nsErr, "code")
	if code == nbURLErrorCancelled || code == nbWebKitPolicyChange {
		return ""
	}
	return nbGoString(nbSend(nsErr, "localizedDescription"))
}

//go:uintptrescapes
func nbSend(obj objc.ID, selector string, args ...uintptr) objc.ID {
	var a [8]uintptr
	a[0], a[1] = uintptr(obj), uintptr(nbSel(selector))
	n := copy(a[2:], args)
	r, _, _ := purego.SyscallN(nbKit.msgSend, a[:n+2]...)
	return objc.ID(r)
}

func nbSendBool(obj objc.ID, selector string, args ...uintptr) bool {
	return byte(nbSend(obj, selector, args...)) != 0
}

func nbSendInt(obj objc.ID, selector string, args ...uintptr) int {
	return int(nbSend(obj, selector, args...))
}

func nbClass(name string) objc.ID { return objc.ID(objc.GetClass(name)) }

func nbSel(name string) objc.SEL { return objc.RegisterName(name) }

func nbBoolArg(v bool) uintptr {
	if v {
		return 1
	}
	return 0
}

func nbRelease(obj objc.ID) {
	if obj != 0 {
		nbSend(obj, "release")
	}
}

func nbWithPool(fn func()) {
	pool, _, _ := purego.SyscallN(nbKit.poolPush)
	defer purego.SyscallN(nbKit.poolPop, pool)
	fn()
}

func nbNSString(s string) objc.ID {
	b := unsafe.StringData(s)
	str := nbSend(nbSend(nbClass("NSString"), "alloc"), "initWithBytes:length:encoding:",
		uintptr(unsafe.Pointer(b)), uintptr(len(s)), nbUTF8Encoding)
	runtime.KeepAlive(s)
	return nbSend(str, "autorelease")
}

func nbGoString(str objc.ID) string {
	if str == 0 {
		return ""
	}
	p := nbSend(str, "UTF8String")
	if p == 0 {
		return ""
	}
	n := nbSendInt(str, "lengthOfBytesUsingEncoding:", nbUTF8Encoding)
	return string(unsafe.Slice(*(**byte)(unsafe.Pointer(&p)), n))
}

func nbGoBytes(data objc.ID) []byte {
	if data == 0 {
		return nil
	}
	n := nbSendInt(data, "length")
	if n == 0 {
		return []byte{}
	}
	p := nbSend(data, "bytes")
	return append([]byte(nil), unsafe.Slice(*(**byte)(unsafe.Pointer(&p)), n)...)
}

func nbNSURL(raw string) objc.ID {
	return nbSend(nbClass("NSURL"), "URLWithString:", uintptr(nbNSString(raw)))
}

func nbCallBlock(block uintptr, args ...uintptr) {
	lit := *(**[3]uintptr)(unsafe.Pointer(&block))
	var a [8]uintptr
	a[0] = block
	n := copy(a[1:], args)
	purego.SyscallN(lit[2], a[:n+1]...)
}
