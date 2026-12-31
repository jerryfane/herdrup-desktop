package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"maps"
	"net/http"
	"net/url"
	"os"
	"path"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/pageguard"
	"github.com/jerryfane/herdrup-desktop/internal/siteproxy"
)

const (
	interactivePageScheme = "herdrup-page"
	maxInteractivePages   = 32
	pageTokenByteCount    = 16
	maxPageTextBytes      = 4 << 20
	maxPageAssetBytes     = 10 << 20
	maxPageConcurrency    = 8
	maxPageTotalBytes     = 50 << 20
	maxPageServedFiles    = 256 // names remembered per page to notice a change
	pageAssetTimeout      = 15 * time.Second
)

// InteractivePageHandle is returned to the UI when an agent HTML page is
// registered on the sandboxed herdrup-page:// custom scheme.
type InteractivePageHandle struct {
	Token     string `json:"token"`
	URL       string `json:"url"`
	Origin    string `json:"origin"`
	EntryPath string `json:"entryPath"`
	// Version changes when the entry file's content does, and for a resumed page
	// also when another file it asked for once has changed.
	Version string `json:"version"`
}

func pageVersion[T []byte | string](content T) string {
	sum := sha256.Sum256([]byte(content))
	return hex.EncodeToString(sum[:pageTokenByteCount])
}

func isPageToken(token string) bool {
	raw, err := hex.DecodeString(token)
	return err == nil && len(raw) == pageTokenByteCount
}

// pageFileResult is one file read for an interactive page.
type pageFileResult struct {
	Data     []byte
	RealPath string
	RealRoot string
}

// pageFileReader reads a relative asset path pinned under the page's root dir.
type pageFileReader interface {
	ReadPageFile(ctx context.Context, relPath string, maxBytes int64) (pageFileResult, error)
}

type pageBudget struct {
	sem       chan struct{}
	bytesUsed atomic.Int64
}

// pageServed holds what a page has asked for besides its entry file, by path. A
// file it asks for again it keeps current itself.
type pageServed struct {
	mu    sync.Mutex
	files map[string]pageServedFile
}

type pageServedFile struct {
	version  string // empty: it could not be read
	maxBytes int64
	again    bool
}

func (s *pageServed) add(relPath, version string, maxBytes int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, again := s.files[relPath]
	if !again && len(s.files) >= maxPageServedFiles {
		return
	}
	s.files[relPath] = pageServedFile{version: version, maxBytes: maxBytes, again: again}
}

// changed reports whether a file the page asked for once reads differently now,
// or can be read only now. A file that can't be read now says nothing about a
// change. The first change found ends the other reads.
func (s *pageServed) changed(ctx context.Context, reader pageFileReader) bool {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	s.mu.Lock()
	files := maps.Clone(s.files)
	s.mu.Unlock()
	var found atomic.Bool
	var wg sync.WaitGroup
	sem := make(chan struct{}, maxPageConcurrency)
	for relPath, file := range files {
		if file.again {
			continue
		}
		sem <- struct{}{}
		if ctx.Err() != nil {
			break
		}
		wg.Add(1)
		go func() {
			defer func() { <-sem; wg.Done() }()
			res, err := reader.ReadPageFile(ctx, relPath, file.maxBytes)
			if err == nil && pageVersion(res.Data) != file.version {
				found.Store(true)
				cancel()
			}
		}()
	}
	wg.Wait()
	return found.Load()
}

type pageRegistration struct {
	token     string
	viewToken string
	paneID    string
	rootDir   string
	entryRel  string
	reader    pageFileReader
	gen       uint64
	budget    *pageBudget
	served    *pageServed
	// closed: its chat is closed. The page may run on, but reads no files until resumed.
	closed bool
}

type pageRegistry struct {
	mu      sync.Mutex
	entries map[string]pageRegistration
	order   []string
}

// interactivePageOriginForOS returns the exact origin string for a registered
// page token on the given GOOS (matching mygo's schemehost mapping).
func interactivePageOriginForOS(goos, token string) string {
	switch goos {
	case "windows":
		return "http://" + token + "." + interactivePageScheme + ".localhost"
	case "android":
		return "https://" + token + "." + interactivePageScheme + ".localhost"
	default:
		return interactivePageScheme + "://" + token
	}
}

func interactivePageURLForOS(goos, token, entryRel string) string {
	return interactivePageOriginForOS(goos, token) + "/" + strings.TrimPrefix(entryRel, "/")
}

// interactivePageCSP builds the strict Content-Security-Policy for an opaque
// sandboxed interactive page served from origin. Because the iframe omits
// allow-same-origin, 'self' matches nothing, so origin is named explicitly.
func interactivePageCSP(origin string) string {
	return "default-src 'none'; " +
		"script-src " + origin + " 'unsafe-inline' blob:; " +
		"style-src " + origin + " 'unsafe-inline'; " +
		"img-src " + origin + " data: blob:; " +
		"font-src " + origin + " data:; " +
		"media-src " + origin + " data: blob:; " +
		"connect-src 'none'; " +
		"frame-src 'none'; " +
		"worker-src 'none'; " +
		"object-src 'none'; " +
		"base-uri 'none'; " +
		"form-action 'none'; " +
		"webrtc 'block'"
}

const interactivePagePermissionsPolicy = "camera=(), microphone=(), geolocation=(), display-capture=(), usb=(), serial=(), bluetooth=(), payment=()"

const localFileContentRules = `{"trigger":{"url-filter":"^file://"},"action":{"type":"block"}},` +
	`{"trigger":{"url-filter":"^ftp://"},"action":{"type":"block"}}`

// localFileContentRulesJSON is the part of interactivePageContentRulesJSON that every WebKit
// version accepts.
func localFileContentRulesJSON() string { return `[` + localFileContentRules + `]` }

// interactivePageContentRulesJSON returns WebKit content blocker rules that
// block file:// and ftp:// globally and provide defense-in-depth blocking of
// external network loads (http, https, ws, wss) strictly inside herdrup-page://
// iframes via if-frame-url (supported on WebKitGTK 2.38+ and macOS 13+ / iOS 16+
// WKWebView). Live agent sites on 127.0.0.1:<port> are not matched by
// if-frame-url and can therefore load their external scripts, styles, fonts,
// and APIs normally.
// WebKit regex rules: ASCII only, no "|", no "{n}", no "\d".
func interactivePageContentRulesJSON() string {
	return `[` + localFileContentRules + `,` +
		`{"trigger":{"url-filter":"^http://","if-frame-url":["^herdrup-page://"]},"action":{"type":"block"}},` +
		`{"trigger":{"url-filter":"^https://","if-frame-url":["^herdrup-page://"]},"action":{"type":"block"}},` +
		`{"trigger":{"url-filter":"^ws://","if-frame-url":["^herdrup-page://"]},"action":{"type":"block"}},` +
		`{"trigger":{"url-filter":"^wss://","if-frame-url":["^herdrup-page://"]},"action":{"type":"block"}}` +
		`]`
}

// pageHardeningScript runs before any page script in served HTML documents:
//  1. Embeds the single shared environment guard (internal/pageguard/guard.js,
//     also synced to sandbox/guard.js for web) to strip WebRTC constructors and
//     sendBeacon and guard child frames (SPEC-step3-4 section 9.1).
//  2. Reports only bounded height, alive heartbeat, and error/crash signals via
//     window.parent.postMessage (SPEC-step3-4 section 8.10).
//  3. Answers which element a comment points at (internal/pageguard/picker.js).
var pageHardeningScript = `<script>(function(){` +
	pageguard.GuardJS +
	pageguard.PickerJS +
	`__herdrupInstallPicker("*");` +
	`function send(m){try{if(window.parent&&window.parent!==window){window.parent.postMessage(m,"*");}}catch(_){}}` +
	`var lastH=0;` +
	`function reportH(){try{var d=document.documentElement;var b=document.body;var h=Math.max(d?d.scrollHeight:0,b?b.scrollHeight:0);if(h>0&&h!==lastH){lastH=h;send({__herdrupPage:1,type:"height",height:h});}}catch(_){}}` +
	`window.addEventListener("error",function(ev){send({__herdrupPage:1,type:"crashed",reason:String(ev&&ev.message||"script error").slice(0,160)});});` +
	`window.addEventListener("DOMContentLoaded",function(){send({__herdrupPage:1,type:"alive"});reportH();if(typeof ResizeObserver==="function"&&document.documentElement){try{new ResizeObserver(reportH).observe(document.documentElement);}catch(_){}}});` +
	`setInterval(function(){send({__herdrupPage:1,type:"alive"});},4000);` +
	`})();</script>`

// injectPageHardeningScript prepends pageHardeningScript right after a leading
// <!doctype ...> (after optional UTF-8 BOM and ASCII whitespace), or at byte 0.
// Never searches arbitrarily for <head>, which can be bypassed by <!-- <head> -->
// or a <script> placed before <head>.
func injectPageHardeningScript(raw []byte) []byte {
	return siteproxy.InsertAfterDoctype(raw, []byte(pageHardeningScript))
}

type pageAssetSpec struct {
	mime     string
	maxBytes int64
	isHTML   bool
}

func classifyPageAsset(relPath string) (pageAssetSpec, bool) {
	ext := strings.ToLower(path.Ext(relPath))
	switch ext {
	case ".html", ".htm":
		return pageAssetSpec{mime: "text/html; charset=utf-8", maxBytes: maxPageTextBytes, isHTML: true}, true
	case ".js", ".mjs":
		return pageAssetSpec{mime: "text/javascript; charset=utf-8", maxBytes: maxPageTextBytes}, true
	case ".css":
		return pageAssetSpec{mime: "text/css; charset=utf-8", maxBytes: maxPageTextBytes}, true
	case ".json":
		return pageAssetSpec{mime: "application/json; charset=utf-8", maxBytes: maxPageTextBytes}, true
	case ".svg":
		return pageAssetSpec{mime: "image/svg+xml", maxBytes: maxPageTextBytes}, true
	case ".txt", ".csv", ".md":
		return pageAssetSpec{mime: "text/plain; charset=utf-8", maxBytes: maxPageTextBytes}, true
	case ".png":
		return pageAssetSpec{mime: "image/png", maxBytes: maxPageAssetBytes}, true
	case ".jpg", ".jpeg":
		return pageAssetSpec{mime: "image/jpeg", maxBytes: maxPageAssetBytes}, true
	case ".gif":
		return pageAssetSpec{mime: "image/gif", maxBytes: maxPageAssetBytes}, true
	case ".webp":
		return pageAssetSpec{mime: "image/webp", maxBytes: maxPageAssetBytes}, true
	case ".ico":
		return pageAssetSpec{mime: "image/x-icon", maxBytes: maxPageAssetBytes}, true
	case ".woff2":
		return pageAssetSpec{mime: "font/woff2", maxBytes: maxPageAssetBytes}, true
	case ".woff":
		return pageAssetSpec{mime: "font/woff", maxBytes: maxPageAssetBytes}, true
	case ".ttf":
		return pageAssetSpec{mime: "font/ttf", maxBytes: maxPageAssetBytes}, true
	case ".otf":
		return pageAssetSpec{mime: "font/otf", maxBytes: maxPageAssetBytes}, true
	case ".mp3":
		return pageAssetSpec{mime: "audio/mpeg", maxBytes: maxPageAssetBytes}, true
	case ".wav":
		return pageAssetSpec{mime: "audio/wav", maxBytes: maxPageAssetBytes}, true
	case ".ogg":
		return pageAssetSpec{mime: "audio/ogg", maxBytes: maxPageAssetBytes}, true
	case ".mp4":
		return pageAssetSpec{mime: "video/mp4", maxBytes: maxPageAssetBytes}, true
	case ".webm":
		return pageAssetSpec{mime: "video/webm", maxBytes: maxPageAssetBytes}, true
	case ".wasm":
		return pageAssetSpec{mime: "application/wasm", maxBytes: maxPageAssetBytes}, true
	default:
		return pageAssetSpec{}, false
	}
}

// sanitizePageRelPath validates a requested asset path relative to a page's
// root directory, rejecting traversal, backslashes, dotfiles, secrets, and
// control characters.
func sanitizePageRelPath(raw string) (string, error) {
	if raw == "" || len(raw) > maxChatFilePathBytes {
		return "", errors.New("invalid asset path")
	}
	if hasControlChars(raw) || strings.Contains(raw, "\\") {
		return "", errors.New("invalid asset path")
	}
	trimmed := strings.TrimPrefix(raw, "/")
	if trimmed == "" || strings.HasSuffix(trimmed, "/") {
		return "", errors.New("invalid asset path")
	}
	if hasDotDotSegment(trimmed) {
		return "", errors.New("path traversal denied")
	}
	clean := path.Clean(trimmed)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") || strings.HasPrefix(clean, "/") {
		return "", errors.New("path traversal denied")
	}
	if hasDotfileSegment(clean) {
		return "", errors.New("hidden files denied")
	}
	if isSecretFilename(path.Base(clean)) {
		return "", errors.New("sensitive file denied")
	}
	return clean, nil
}

// sshPageReader reads assets pinned under rootDir over the owner's SSH bridge.
type sshPageReader struct {
	desk      *Desk
	viewToken string
	client    *bridge.Client
	rootDir   string
}

func (r *sshPageReader) ReadPageFile(ctx context.Context, relPath string, maxBytes int64) (pageFileResult, error) {
	if _, err := r.desk.agentView(r.viewToken); err != nil {
		return pageFileResult{}, err
	}
	readCtx, cancel := context.WithTimeout(ctx, pageAssetTimeout)
	defer cancel()
	res, err := r.client.ReadFile(readCtx, r.rootDir, relPath, maxBytes)
	if err != nil {
		return pageFileResult{}, err
	}
	return pageFileResult{
		Data:     res.Data,
		RealPath: res.RealPath,
		RealRoot: res.RealCwd,
	}, nil
}

// guestPageReader reads assets pinned under rootDir via herdr's fs.read_file.
type guestPageReader struct {
	desk      *Desk
	viewToken string
	client    *engine.Client
	target    string
	rootDir   string
}

func (r *guestPageReader) ReadPageFile(ctx context.Context, relPath string, maxBytes int64) (pageFileResult, error) {
	if _, err := r.desk.agentView(r.viewToken); err != nil {
		return pageFileResult{}, err
	}
	readCtx, cancel := context.WithTimeout(ctx, pageAssetTimeout)
	defer cancel()
	fullPath := normalizePagePath(path.Join(r.rootDir, relPath))
	if !isWithinDir(fullPath, r.rootDir) {
		return pageFileResult{}, errors.New("path escapes page root")
	}
	limit := uint64(maxBytes)
	res, err := r.client.FsReadFile(readCtx, engine.FsReadFileParams{
		Path:     fullPath,
		Target:   &r.target,
		MaxBytes: &limit,
	})
	if err != nil {
		return pageFileResult{}, err
	}
	// Fail closed if the server did not return a canonical path or if a symlink redirected it.
	if strings.TrimSpace(res.Path) == "" {
		return pageFileResult{}, errors.New("canonical path missing")
	}
	realPath := normalizePagePath(res.Path)
	if !isWithinDir(realPath, r.rootDir) || realPath != fullPath {
		return pageFileResult{}, errors.New("path escapes page root")
	}
	data, err := base64.StdEncoding.DecodeString(res.DataBase64)
	if err != nil {
		return pageFileResult{}, errors.New("invalid base64 payload")
	}
	return pageFileResult{
		Data:     data,
		RealPath: realPath,
		RealRoot: r.rootDir,
	}, nil
}

var blockedPageRootPrefixes = []string{
	"/etc", "/var", "/private/etc", "/private/var",
	"/proc", "/sys", "/dev", "/boot",
	"/system", "/library", "/windows",
}

var secretPageFolderNames = map[string]bool{
	".ssh":    true,
	".gnupg":  true,
	".aws":    true,
	".azure":  true,
	".kube":   true,
	".docker": true,
	".config": true,
}

func normalizePagePath(p string) string {
	s := strings.TrimSpace(strings.ReplaceAll(p, "\\", "/"))
	if s == "" {
		return ""
	}
	if len(s) >= 2 && ((s[0] >= 'a' && s[0] <= 'z') || (s[0] >= 'A' && s[0] <= 'Z')) && s[1] == ':' {
		drive := strings.ToUpper(s[:2])
		rest := s[2:]
		if rest == "" {
			return drive + "/"
		}
		if !strings.HasPrefix(rest, "/") {
			rest = "/" + rest
		}
		return drive + path.Clean(rest)
	}
	return path.Clean(s)
}

func stripWindowsDrive(p string) (string, bool) {
	if len(p) >= 2 && ((p[0] >= 'a' && p[0] <= 'z') || (p[0] >= 'A' && p[0] <= 'Z')) && p[1] == ':' {
		rest := p[2:]
		if rest == "" {
			return "/", true
		}
		return rest, true
	}
	return p, false
}

func isRootPagePath(norm string) bool {
	if norm == "" || norm == "." || norm == "/" {
		return true
	}
	rest, hasDrive := stripWindowsDrive(norm)
	return hasDrive && (rest == "" || rest == "/" || rest == ".")
}

func isHomeRootPath(norm string) bool {
	rest, hasDrive := stripWindowsDrive(norm)
	lower := strings.ToLower(strings.Trim(rest, "/"))
	if lower == "" {
		return false
	}
	segs := strings.Split(lower, "/")
	if hasDrive {
		return len(segs) == 2 && segs[0] == "users" && segs[1] != ""
	}
	if len(segs) == 1 && segs[0] == "root" {
		return true
	}
	if len(segs) == 2 && (segs[0] == "home" || segs[0] == "users") && segs[1] != "" {
		return true
	}
	return false
}

func hasSecretFolderSegment(norm string) bool {
	rest, _ := stripWindowsDrive(norm)
	for _, seg := range strings.Split(rest, "/") {
		if secretPageFolderNames[strings.ToLower(seg)] {
			return true
		}
	}
	return false
}

func isEligiblePageCwd(normCwd string) bool {
	if isRootPagePath(normCwd) {
		return false
	}
	if isHomeRootPath(normCwd) {
		return false
	}
	if hasSecretFolderSegment(normCwd) {
		return false
	}
	return true
}

func isSameOrWithinPath(target, root string) (string, bool) {
	if target == "" || root == "" {
		return "", false
	}
	t := target
	r := root
	_, tDrive := stripWindowsDrive(t)
	_, rDrive := stripWindowsDrive(r)
	if tDrive || rDrive {
		if !tDrive || !rDrive {
			return "", false
		}
		tLower := strings.ToLower(t)
		rLower := strings.ToLower(r)
		if tLower == rLower {
			return "", true
		}
		prefix := strings.TrimSuffix(rLower, "/") + "/"
		if strings.HasPrefix(tLower, prefix) {
			return t[len(prefix):], true
		}
		return "", false
	}
	if t == r {
		return "", true
	}
	prefix := strings.TrimSuffix(r, "/") + "/"
	if strings.HasPrefix(t, prefix) {
		return t[len(prefix):], true
	}
	return "", false
}

func matchTempPageRoot(normDir string) (string, bool) {
	rest, hasDrive := stripWindowsDrive(normDir)
	lowerRest := strings.ToLower(rest)
	if !hasDrive {
		for _, root := range []string{"/tmp", "/private/tmp", "/var/folders", "/private/var/folders"} {
			if lowerRest == root {
				return "", true
			}
			if strings.HasPrefix(lowerRest, root+"/") {
				return rest[len(root)+1:], true
			}
		}
	} else {
		if lowerRest == "/windows/temp" {
			return "", true
		}
		if strings.HasPrefix(lowerRest, "/windows/temp/") {
			return rest[len("/windows/temp/"):], true
		}
		segs := strings.Split(strings.TrimPrefix(lowerRest, "/"), "/")
		if len(segs) >= 5 && segs[0] == "users" && segs[1] != "" &&
			segs[2] == "appdata" && segs[3] == "local" && segs[4] == "temp" {
			origSegs := strings.Split(strings.TrimPrefix(rest, "/"), "/")
			if len(origSegs) == 5 {
				return "", true
			}
			return strings.Join(origSegs[5:], "/"), true
		}
	}
	if sysTmp := normalizePagePath(os.TempDir()); sysTmp != "" && !isRootPagePath(sysTmp) {
		if rel, ok := isSameOrWithinPath(normDir, sysTmp); ok {
			return rel, true
		}
	}
	return "", false
}

func isBlockedPageRootDir(dir string) bool {
	return isBlockedPageRootDirForCwd(dir, "")
}

func isBlockedPageRootDirForCwd(dir, cwd string) bool {
	normDir := normalizePagePath(dir)
	if isRootPagePath(normDir) {
		return true
	}
	normCwd := normalizePagePath(cwd)
	if isEligiblePageCwd(normCwd) {
		if rel, ok := isSameOrWithinPath(normDir, normCwd); ok {
			// Inside the agent's own working folder: only check dot folders BELOW cwd,
			// and do not apply the system folder list.
			if rel != "" && hasDotfileSegment(rel) {
				return true
			}
			return false
		}
	}

	// Outside the agent's working folder (or ineligible cwd):
	// Temp folders are fine (still blocking dot folders inside them).
	if rel, ok := matchTempPageRoot(normDir); ok {
		if rel != "" && hasDotfileSegment(rel) {
			return true
		}
		return false
	}

	// Otherwise, dot folders anywhere and system folders are refused.
	rest, _ := stripWindowsDrive(normDir)
	if hasDotfileSegment(rest) {
		return true
	}
	lower := strings.ToLower(rest)
	for _, prefix := range blockedPageRootPrefixes {
		if lower == prefix || strings.HasPrefix(lower, prefix+"/") {
			return true
		}
	}
	return false
}

func (d *Desk) registerPage(rootDir, entryRel string, reader pageFileReader) (InteractivePageHandle, error) {
	return d.registerPageForView("", "", embeddedContent{}, rootDir, "", entryRel, reader, false)
}

// registerPageForView registers a page under token, or under a fresh one when
// token is empty. A known token keeps what its page has loaded.
func (d *Desk) registerPageForView(token, viewToken string, content embeddedContent, rootDir, cwd, entryRel string, reader pageFileReader, asked bool) (InteractivePageHandle, error) {
	if isBlockedPageRootDirForCwd(rootDir, cwd) {
		return InteractivePageHandle{}, errors.New("This page is in a protected folder and can't open here.")
	}
	if hasDotfileSegment(entryRel) || isSecretFilename(path.Base(entryRel)) {
		return InteractivePageHandle{}, errors.New("This file can't open as an interactive page.")
	}
	content.page = path.Join(normalizePagePath(rootDir), entryRel)
	if token == "" {
		if err := d.embedded.mayOpen(content, asked); err != nil {
			return InteractivePageHandle{}, err
		}
		var raw [pageTokenByteCount]byte
		if _, err := rand.Read(raw[:]); err != nil {
			return InteractivePageHandle{}, err
		}
		token = hex.EncodeToString(raw[:])
	}
	served := d.pageServed(token)
	if served == nil {
		served = &pageServed{files: make(map[string]pageServedFile)}
	}
	d.CloseInteractivePage(token)
	reg := pageRegistration{
		token:     token,
		viewToken: viewToken,
		paneID:    content.pane,
		rootDir:   normalizePagePath(rootDir),
		entryRel:  entryRel,
		reader:    reader,
		gen:       d.gramCacheGen.Load(),
		budget:    &pageBudget{sem: make(chan struct{}, maxPageConcurrency)},
		served:    served,
	}
	d.pages.mu.Lock()
	if d.pages.entries == nil {
		d.pages.entries = make(map[string]pageRegistration)
	}
	d.pages.entries[token] = reg
	d.pages.order = append(d.pages.order, token)
	for len(d.pages.order) > maxInteractivePages {
		evict := d.pages.order[0]
		d.pages.order = d.pages.order[1:]
		delete(d.pages.entries, evict)
	}
	d.pages.mu.Unlock()
	d.embedded.started(token, content)
	origin := interactivePageOriginForOS(runtime.GOOS, token)
	return InteractivePageHandle{
		Token:     token,
		URL:       interactivePageURLForOS(runtime.GOOS, token, entryRel),
		Origin:    origin,
		EntryPath: entryRel,
	}, nil
}

// OpenInteractivePage registers an agent HTML page under a fresh 128-bit token
// origin on herdrup-page://, pinned to the entry HTML file's parent directory.
// asked: the user asked for it, which alone opens a page again that was stopped
// for holding the app.
func (d *Desk) OpenInteractivePage(ctx context.Context, viewToken, filePath string, asked bool) (InteractivePageHandle, error) {
	return d.openInteractivePage(ctx, viewToken, filePath, "", asked)
}

// ResumeInteractivePage gives a page that kept running while its chat was closed
// its file access back, under the token it runs with. The reopened chat's view is
// checked as for a new page; a Version unlike the first means a file changed.
func (d *Desk) ResumeInteractivePage(ctx context.Context, viewToken, filePath, pageToken string) (InteractivePageHandle, error) {
	if !isPageToken(pageToken) {
		return InteractivePageHandle{}, errors.New("This page can't be resumed.")
	}
	handle, err := d.openInteractivePage(ctx, viewToken, filePath, pageToken, false)
	if err != nil {
		return handle, err
	}
	if reg, ok := d.lookupPage(pageToken); ok {
		ctx, cancel := context.WithTimeout(ctx, pageAssetTimeout)
		defer cancel()
		if reg.served.changed(ctx, reg.reader) {
			handle.Version += " with a changed file"
		}
	}
	return handle, nil
}

// pageServed is what the page under token has loaded, or nil for an unknown one.
func (d *Desk) pageServed(token string) *pageServed {
	d.pages.mu.Lock()
	defer d.pages.mu.Unlock()
	return d.pages.entries[token].served
}

func (d *Desk) openInteractivePage(ctx context.Context, viewToken, filePath, pageToken string, asked bool) (InteractivePageHandle, error) {
	v, l, cwd, err := d.chatFileView(viewToken)
	if err != nil {
		return InteractivePageHandle{}, err
	}
	spec, err := validateChatFileRequest(filePath, cwd)
	if err != nil {
		return InteractivePageHandle{}, err
	}
	ext := strings.ToLower(path.Ext(spec.reqPath))
	if ext != ".html" && ext != ".htm" {
		return InteractivePageHandle{}, errors.New("Only HTML pages can be opened in the interactive viewer.")
	}
	if spec.isRelative && spec.cwd == "" {
		return InteractivePageHandle{}, errors.New("Agent working directory is unavailable for relative paths.")
	}

	if v.Guest || l.guest != nil {
		if v.client == nil || !v.client.SupportsGuestTools(ctx) || !v.client.SupportsFsReadFile(ctx) {
			return InteractivePageHandle{}, errors.New("Interactive page preview is not available for this guest session.")
		}
		target, err := v.viewTarget()
		if err != nil {
			return InteractivePageHandle{}, err
		}
		resolved := spec.reqPath
		if spec.isRelative {
			resolved = path.Join(spec.cwd, spec.reqPath)
		}
		// Probe entry file via fs.read_file to get its canonical path and pin rootDir.
		reqCtx, cancel := context.WithTimeout(ctx, pageAssetTimeout)
		defer cancel()
		limit := uint64(maxPageTextBytes)
		res, err := v.client.FsReadFile(reqCtx, engine.FsReadFileParams{
			Path:     resolved,
			Target:   &target,
			MaxBytes: &limit,
		})
		if err != nil {
			return InteractivePageHandle{}, mapFsReadFileError(err, path.Base(resolved), maxPageTextBytes)
		}
		if _, err := d.agentView(viewToken); err != nil {
			return InteractivePageHandle{}, err
		}
		if strings.TrimSpace(res.Path) == "" {
			return InteractivePageHandle{}, errors.New("This page is in a protected folder and can't open here.")
		}
		canonical := normalizePagePath(res.Path)
		rootDir := path.Dir(canonical)
		entryRel := path.Base(canonical)
		handle, err := d.registerPageForView(pageToken, viewToken, v.place(), rootDir, spec.cwd, entryRel, &guestPageReader{
			desk:      d,
			viewToken: viewToken,
			client:    v.client,
			target:    target,
			rootDir:   rootDir,
		}, asked)
		handle.Version = pageVersion(res.DataBase64)
		return handle, err
	}

	if l.client == nil {
		return InteractivePageHandle{}, errors.New("Interactive page preview is only available for your own SSH connections.")
	}
	if !v.guestShare.own {
		return InteractivePageHandle{}, errors.New("Interactive page preview is not available for federated peer agents.")
	}

	// Probe the entry file once to obtain its canonical real path and pin rootDir.
	reqCtx, cancel := context.WithTimeout(ctx, pageAssetTimeout)
	defer cancel()
	res, err := l.client.ReadFile(reqCtx, spec.cwd, spec.reqPath, maxPageTextBytes)
	if err != nil {
		return InteractivePageHandle{}, mapChatFileReadError(err, path.Base(spec.reqPath), maxPageTextBytes)
	}
	if _, err := d.agentView(viewToken); err != nil {
		return InteractivePageHandle{}, err
	}
	realSpec, err := validateResolvedChatFile(res.RealPath, res.RealCwd, spec.isRelative)
	if err != nil {
		return InteractivePageHandle{}, err
	}
	rootDir := path.Dir(realSpec.reqPath)
	entryRel := path.Base(realSpec.reqPath)
	effectiveCwd := res.RealCwd
	if strings.TrimSpace(effectiveCwd) == "" {
		effectiveCwd = spec.cwd
	}
	handle, err := d.registerPageForView(pageToken, viewToken, v.place(), rootDir, effectiveCwd, entryRel, &sshPageReader{
		desk:      d,
		viewToken: viewToken,
		client:    l.client,
		rootDir:   rootDir,
	}, asked)
	handle.Version = pageVersion(res.Data)
	return handle, err
}

// CloseInteractivePage unregisters a page token so no further assets can load
// and subframe navigation to it is denied.
func (d *Desk) CloseInteractivePage(token string) {
	token = strings.TrimSpace(token)
	if token == "" {
		return
	}
	d.embedded.ended(token)
	d.pages.mu.Lock()
	delete(d.pages.entries, token)
	if len(d.pages.order) > 0 {
		kept := d.pages.order[:0]
		for _, t := range d.pages.order {
			if t != token {
				kept = append(kept, t)
			}
		}
		d.pages.order = kept
	}
	d.pages.mu.Unlock()
}

func (d *Desk) clearPageRegistry() {
	d.pages.mu.Lock()
	clear(d.pages.entries)
	d.pages.order = nil
	d.pages.mu.Unlock()
}

func (d *Desk) closePagesForView(viewToken string) {
	viewToken = strings.TrimSpace(viewToken)
	if viewToken == "" {
		return
	}
	d.closePagesWhere(func(reg pageRegistration) bool { return reg.viewToken == viewToken })
}

func (d *Desk) closePagesForPane(paneID string) {
	paneID = strings.TrimSpace(paneID)
	if paneID == "" {
		return
	}
	d.closePagesWhere(func(reg pageRegistration) bool { return reg.paneID == paneID })
}

// closePagesWhere takes the file access of a closed chat's pages. What they have
// loaded stays known for a resume, within maxInteractivePages.
func (d *Desk) closePagesWhere(match func(pageRegistration) bool) {
	d.pages.mu.Lock()
	defer d.pages.mu.Unlock()
	for token, reg := range d.pages.entries {
		if match(reg) {
			reg.closed, reg.reader = true, nil
			d.pages.entries[token] = reg
		}
	}
}

func (d *Desk) lookupPage(token string) (pageRegistration, bool) {
	if token == "" {
		return pageRegistration{}, false
	}
	d.pages.mu.Lock()
	reg, ok := d.pages.entries[token]
	d.pages.mu.Unlock()
	if !ok || reg.closed || reg.gen != d.gramCacheGen.Load() {
		return pageRegistration{}, false
	}
	return reg, true
}

// pageTokenFromHost extracts the 32-char hex token from either
// "<tok>" (herdrup-page://<tok>/...) or "<tok>.herdrup-page.localhost".
func pageTokenFromHost(host string) string {
	h := strings.ToLower(strings.TrimSpace(host))
	if i := strings.IndexByte(h, ':'); i >= 0 {
		h = h[:i]
	}
	if h == "" {
		return ""
	}
	suffix := "." + interactivePageScheme + ".localhost"
	if tok, ok := strings.CutSuffix(h, suffix); ok {
		h = tok
	}
	if len(h) != pageTokenByteCount*2 {
		return ""
	}
	for i := 0; i < len(h); i++ {
		c := h[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return ""
		}
	}
	return h
}

// shouldApplyPageContentRules reports whether network-blocking content rules
// should be installed on the shared main window. Windows WebView2 cannot scope
// content rules to subframes (SPEC-step3-4 section 9.5), and Android is a no-op;
// both rely on response CSP + navigation veto instead.
func shouldApplyPageContentRules(goos string) bool {
	return goos == "linux" || goos == "darwin"
}

// appOriginFromPageURL returns the expected app origin for OnWillNavigate.
func appOriginFromPageURL(pageURL string) string {
	u, err := url.Parse(strings.TrimSpace(pageURL))
	if err == nil && u.Scheme != "" && u.Host != "" {
		return strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host)
	}
	switch runtime.GOOS {
	case "windows":
		return "http://mygo.localhost"
	case "android":
		return "https://mygo.localhost"
	default:
		return "mygo://localhost"
	}
}

func isAppOrigin(appOrigin, origin string) bool {
	if appOrigin != "" && origin == strings.ToLower(appOrigin) {
		return true
	}
	// Also allow canonical mygo://localhost, http://mygo.localhost, https://mygo.localhost
	// when the app runs on its default asset origin.
	return origin == "mygo://localhost" || origin == "http://mygo.localhost" || origin == "https://mygo.localhost"
}

// pageMainNavAllowed enforces OnWillNavigate (SPEC-step3-4 section 9.2):
// on Linux WebKitGTK < 2.56, subframe navigations may be routed through
// OnWillNavigate instead of OnWillFrameNavigate. Allow only the app's own
// origin, main-frame blob: URLs whose inner origin is the app's own origin
// (for <a download href="blob:..."> saves), or an active registered interactive
// page URL (plus about:blank/srcdoc).
func (d *Desk) pageMainNavAllowed(appOrigin, rawURL string) bool {
	if d.pageFrameNavAllowed(rawURL) {
		return true
	}
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return false
	}
	if strings.EqualFold(u.Scheme, "blob") {
		if u.Opaque == "" || u.User != nil {
			return false
		}
		inner, err := url.Parse(u.Opaque)
		if err != nil || inner.Opaque != "" || inner.User != nil || inner.Scheme == "" || inner.Host == "" {
			return false
		}
		if strings.EqualFold(inner.Scheme, "blob") {
			return false
		}
		innerOrigin := strings.ToLower(inner.Scheme) + "://" + strings.ToLower(inner.Host)
		return isAppOrigin(appOrigin, innerOrigin)
	}
	if u.Opaque != "" || u.User != nil {
		return false
	}
	origin := strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host)
	return isAppOrigin(appOrigin, origin)
}

// pageFrameNavAllowed enforces OnWillFrameNavigate: child frames may navigate
// ONLY to about:blank / about:srcdoc (for static Gram DOMPurify previews) or
// an active registered herdrup-page://<tok>/... URL. Everything else (http,
// https, file, ws, wss, javascript, data, unregistered tokens) is denied.
func (d *Desk) pageFrameNavAllowed(rawURL string) bool {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "about:blank" || trimmed == "about:srcdoc" {
		return true
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Opaque != "" || u.User != nil {
		return false
	}
	switch strings.ToLower(u.Scheme) {
	case interactivePageScheme:
		if u.Port() != "" {
			return false
		}
		tok := pageTokenFromHost(u.Host)
		_, ok := d.lookupPage(tok)
		return ok
	case "http", "https":
		if u.Port() != "" {
			return false
		}
		host := strings.ToLower(u.Hostname())
		suffix := "." + interactivePageScheme + ".localhost"
		if !strings.HasSuffix(host, suffix) {
			return false
		}
		tok := pageTokenFromHost(host)
		_, ok := d.lookupPage(tok)
		return ok
	default:
		return false
	}
}

func (d *Desk) pageHandler() http.Handler {
	return d.pageHandlerForOS(runtime.GOOS)
}

func (d *Desk) pageHandlerForOS(goos string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		host := r.Host
		if host == "" {
			host = r.URL.Host
		}
		tok := pageTokenFromHost(host)
		reg, ok := d.lookupPage(tok)
		if !ok {
			http.NotFound(w, r)
			return
		}

		rawPath := r.URL.Path
		if rawPath == "" || rawPath == "/" {
			rawPath = reg.entryRel
		}
		// Reject raw path tricks before cleaning (e.g. "/../secret.txt" or "%2e%2e").
		if r.URL.RawPath != "" {
			if decoded, err := url.PathUnescape(r.URL.RawPath); err != nil || hasDotDotSegment(decoded) || strings.Contains(decoded, "\\") {
				http.Error(w, "forbidden", http.StatusForbidden)
				return
			}
		}
		relPath, err := sanitizePageRelPath(rawPath)
		if err != nil {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		asset, allowed := classifyPageAsset(relPath)
		if !allowed {
			http.Error(w, "unsupported asset type", http.StatusForbidden)
			return
		}

		// Per-page concurrency semaphore and cumulative byte budget (Finding #9).
		if reg.budget != nil {
			select {
			case reg.budget.sem <- struct{}{}:
				defer func() { <-reg.budget.sem }()
			default:
				http.Error(w, "too many concurrent page requests", http.StatusTooManyRequests)
				return
			}
			if reg.budget.bytesUsed.Add(asset.maxBytes) > maxPageTotalBytes {
				reg.budget.bytesUsed.Add(-asset.maxBytes)
				http.Error(w, "page byte budget exceeded", http.StatusTooManyRequests)
				return
			}
		}

		res, err := reg.reader.ReadPageFile(r.Context(), relPath, asset.maxBytes)
		if err != nil {
			if reg.budget != nil {
				reg.budget.bytesUsed.Add(-asset.maxBytes)
			}
			if r.Context().Err() == nil {
				reg.served.add(relPath, "", asset.maxBytes)
			}
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		if reg.budget != nil {
			// Reconcile reserved asset.maxBytes with actual bytes read.
			if diff := asset.maxBytes - int64(len(res.Data)); diff != 0 {
				reg.budget.bytesUsed.Add(-diff)
			}
		}
		if int64(len(res.Data)) > asset.maxBytes {
			http.Error(w, "payload too large", http.StatusRequestEntityTooLarge)
			return
		}
		// Double-check resolved containment against the pinned root directory.
		if res.RealPath != "" && res.RealRoot != "" {
			cleanReal := path.Clean(res.RealPath)
			cleanRoot := path.Clean(res.RealRoot)
			if !isWithinDir(cleanReal, cleanRoot) {
				http.Error(w, "forbidden", http.StatusForbidden)
				return
			}
			relResolved := strings.TrimPrefix(cleanReal, cleanRoot+"/")
			if hasDotfileSegment(relResolved) || isSecretFilename(path.Base(cleanReal)) {
				http.Error(w, "forbidden", http.StatusForbidden)
				return
			}
		}

		if relPath != reg.entryRel {
			reg.served.add(relPath, pageVersion(res.Data), asset.maxBytes)
		}
		origin := interactivePageOriginForOS(goos, tok)
		body := res.Data
		if asset.isHTML {
			body = injectPageHardeningScript(body)
		}

		h := w.Header()
		h.Set("Content-Type", asset.mime)
		h.Set("Content-Security-Policy", interactivePageCSP(origin))
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("X-DNS-Prefetch-Control", "off")
		h.Set("Permissions-Policy", interactivePagePermissionsPolicy)
		h.Set("Cache-Control", "no-store")
		h.Set("Access-Control-Allow-Origin", "null")

		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = w.Write(body)
		}
	})
}
