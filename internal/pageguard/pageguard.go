package pageguard

import _ "embed"

// GuardJS is the single shared interactive-page environment hardening script
// (SPEC-step3-4 §9.1), used by both desktop/Android (app/desk_page_server.go)
// and the web sandbox (synced to sandbox/guard.js by scripts/syncSandbox.ts).
//
//go:embed guard.js
var GuardJS string
