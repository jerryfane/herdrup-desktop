package main

import "testing"

func TestLinuxInlineVideoUnsafe(t *testing.T) {
	env := func(m map[string]string) func(string) string {
		return func(k string) string { return m[k] }
	}
	cases := []struct {
		name string
		goos string
		vars map[string]string
		want bool
	}{
		{
			name: "macos ignores linux env",
			goos: "darwin",
			vars: map[string]string{"WEBKIT_DISABLE_DMABUF_RENDERER": "1", "GDK_DISABLE": "gl"},
			want: false,
		},
		{
			name: "windows ignores linux env",
			goos: "windows",
			vars: map[string]string{"WEBKIT_DISABLE_DMABUF_RENDERER": "1"},
			want: false,
		},
		{
			name: "linux dmabuf disabled",
			goos: "linux",
			vars: map[string]string{"WEBKIT_DISABLE_DMABUF_RENDERER": "1"},
			want: true,
		},
		{
			name: "linux gdk_disable gl",
			goos: "linux",
			vars: map[string]string{"WEBKIT_DISABLE_DMABUF_RENDERER": "0", "GDK_DISABLE": "gl,vulkan"},
			want: true,
		},
		{
			name: "linux gdk_debug gl-disable",
			goos: "linux",
			vars: map[string]string{"WEBKIT_DISABLE_DMABUF_RENDERER": "0", "GDK_DEBUG": "gl-disable,vulkan-disable"},
			want: true,
		},
		{
			name: "linux dmabuf padded zero still disables renderer",
			goos: "linux",
			vars: map[string]string{"WEBKIT_DISABLE_DMABUF_RENDERER": "0 "},
			want: true,
		},
		{
			name: "linux dmabuf whitespace still disables renderer",
			goos: "linux",
			vars: map[string]string{"WEBKIT_DISABLE_DMABUF_RENDERER": " "},
			want: true,
		},
		{
			name: "linux gdk_disable gl with semicolon delimiter",
			goos: "linux",
			vars: map[string]string{"WEBKIT_DISABLE_DMABUF_RENDERER": "0", "GDK_DISABLE": "vulkan;gl"},
			want: true,
		},
		{
			name: "linux gdk_debug gl-disable with semicolon delimiter",
			goos: "linux",
			vars: map[string]string{"WEBKIT_DISABLE_DMABUF_RENDERER": "0", "GDK_DEBUG": "vulkan-disable;gl-disable"},
			want: true,
		},
		{
			name: "linux dmabuf enabled and gl allowed",
			goos: "linux",
			vars: map[string]string{"WEBKIT_DISABLE_DMABUF_RENDERER": "0", "GSK_RENDERER": "gl"},
			want: false,
		},
		{
			name: "linux unset env",
			goos: "linux",
			vars: map[string]string{},
			want: false,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := linuxInlineVideoUnsafe(tc.goos, env(tc.vars)); got != tc.want {
				t.Fatalf("linuxInlineVideoUnsafe(%q, %v) = %v, want %v", tc.goos, tc.vars, got, tc.want)
			}
		})
	}
}
