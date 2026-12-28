package main

import (
	"os"
	"runtime"
	"strings"
)

// linuxInlineVideoUnsafe reports whether WebKitGTK 6.0 on this Linux process
// will lack an AcceleratedBackingStore (because DMA-BUF rendering or GDK GL
// initialization is disabled). In WebKitGTK 2.52.6, mounting a <video> element
// inside a composited page without AcceleratedBackingStore dereferences a null
// backing-store pointer (SIGSEGV at offset 0x48 in AcceleratedBackingStore::update)
// and kills the entire UI process.
//
// MyGo turns DMA-BUF off at every start, so today this holds on every Linux
// desktop where the user did not turn it on again. That is on purpose: a video
// that must be saved first is better than an app that dies.
func linuxInlineVideoUnsafe(goos string, getenv func(string) string) bool {
	if goos != "linux" {
		return false
	}
	if v := strings.TrimSpace(getenv("WEBKIT_DISABLE_DMABUF_RENDERER")); v != "" && v != "0" {
		return true
	}
	for _, tok := range splitEnvTokens(getenv("GDK_DISABLE")) {
		if tok == "gl" || tok == "all" {
			return true
		}
	}
	for _, tok := range splitEnvTokens(getenv("GDK_DEBUG")) {
		if tok == "gl-disable" {
			return true
		}
	}
	return false
}

func splitEnvTokens(raw string) []string {
	if raw == "" {
		return nil
	}
	fields := strings.FieldsFunc(raw, func(r rune) bool {
		return r == ',' || r == ':' || r == ' ' || r == '\t'
	})
	out := make([]string, 0, len(fields))
	for _, f := range fields {
		if t := strings.ToLower(strings.TrimSpace(f)); t != "" {
			out = append(out, t)
		}
	}
	return out
}

// videoGuardPreload sets a flag before page scripts run when mounting an inline
// <video> element would crash Linux WebKitGTK, so viewers show a safe Save
// fallback instead of killing the desktop window.
func videoGuardPreload() string {
	if !linuxInlineVideoUnsafe(runtime.GOOS, os.Getenv) {
		return ""
	}
	return `;globalThis.herdrupInlineVideoUnsafe = true;`
}
