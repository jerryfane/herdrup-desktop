# Herdrup Desktop: design and reference

The full feature reference, the parity notes against the [herdrup](https://github.com/themartianapp/herdrup) iOS app, the transport, the build and release setup, and the design system. The [README](../README.md) is the short tour.

A desktop client for [herdr](https://github.com/jerryfane/herdr) on macOS, Linux and Windows:
the status board of the [herdrup](https://github.com/jerryfane/herdrup) iOS app, on your
computer. Built with [mygo](https://github.com/egoist/mygo): Go, with the screens as a web page in
the system webview (WKWebView, WebKitGTK, WebView2).

**Status: preview** (epic [#13](https://github.com/jerryfane/herdrup-desktop/issues/13)).
`v0.1.0-preview.17` fits a phone: at 700 px and narrower it uses the iPhone app's one-column
navigation, a long press opens a right-click menu, and `HERDRUP_KIOSK=1` runs it full screen as
a device's only app. It also answers omp's form questions in Chat one field at a time, text boxes included,
in cards as wide as the chat, checks for a newer version hourly and when you come back to the
window, starts a new line with Shift+Return, and keeps your place while Find is open, on top of
telling you when a newer version is out (a notification, the tray and a capsule over the agents
list), "An agent finishes:
Only my requests", an up arrow to your previous
message and the agent's recap in Chat, received HTML in your default browser,
SVG images in Chat, guest invites opened from the invite page on Windows,
the Subagents card, the model and effort line, shared users' names,
the summarised-messages line and a send animation in Chat, animated agent folders, red unread
badges, a Raspberry Pi build that updates itself, the guest screens in a browser, the resizable
sidebar, native chat colours, the terminal's Nerd Font icons, in-app updates, agent menus,
interactive agent Terminal, omp Chat, saved-host selection, the agent board, Gram attachments and
desktop tray/notifications.

Select an agent to open its detail view. Terminal supports live PTY input/output,
resize, retained scrollback, search, copy and web links. Chat is available for omp
agents: paged history, Markdown and diagrams (` ```mermaid `, and ` ```svg ` or an ` ```xml `
block holding an `<svg>`), folded thinking/tools, prompt sending and supported single-choice
questions. Other harnesses open Terminal.
External images in transcript diagrams are blocked before the browser fetches them. An SVG is
parsed and rewritten without scripts, event handlers, embedded HTML, animation or outside
references, given the app's colours for its `var(--fg)`-style names, and shown as an image.
Invalid diagrams stay as source text; history from an old transcript session is discarded.
A picture from the web in a reply (`https:` only) loads once it is near the view, through the app's
own fetch and never the page's: no cookies or Referer, public addresses only, PNG, JPEG, GIF or
WebP up to 10 MB. A browser page cannot fetch it: there the agent's own host does (`transcript_web_images`), and
with an older host a card opens the picture in a new tab.
Chat headings, quotes, rules and inline-code backgrounds use the native source's
typography and spacing, including preserved quote line breaks. Heading ink stays
neutral under the desktop color rule. Native Linux checks covered replies and
expanded thoughts at 100%/140%/reset using a separate SSH transcript fixture.
Inline code keeps Swift's explicit ink: full text colour in replies, including
inside a dimmed quote, and the dim colour in expanded thoughts.
Chat tables follow Swift's ChatMarkdownTable: a 12 pt rounded hairline frame,
a surface header row in 13 pt semibold dim text, quiet rules between rows only,
7×12 pt cell padding, right-aligned tabular numbers (gains in the chat's green)
and equal columns that never shrink below 96 pt, scrolling sideways instead.
The current parity branch replaces the separate writing dialog with the Swift
composer's in-card drag handle. Expanding keeps the same field, selection and draft.
Terminal quick keys are grouped, with Return pinned outside the scrollable row.
The groups reserve a 1 pt divider between caps and use native-style system
monospace labels, scaled by the existing app text-size preference. Linux native
checks covered 100%/140%/reset, scrolling at the 560 pt minimum window width,
pinned Return and keyboard toggling of Ctrl; they did not execute terminal commands.
The detail status timer follows Swift's elapsed-time labels: seconds for the first
ten minutes, whole minutes until an hour, then hours and minutes (without a day
abbreviation). Native Linux checks exercised the minute/hour boundaries, a
future timestamp, a duration over a day and the live one-second update.
The pane's Text size menu independently remembers Chat (12–24 pt, default 16) and
Terminal (9–24 pt, default 12.5). Ctrl/Cmd +, − and 0 change or reset terminal text
without sending those shortcuts to the PTY. Font changes refit the live terminal;
Chat text reflows without scaling the surrounding controls.
Thought and Worked use the native disclosure glyphs and keep keyboard activation.
Unchanged transcript rows stay attached during refresh, preserving their focus
and expanded state. A Linux native-window check reproduced focus loss before the
fix, then passed Refresh, Enter/Space toggles, mode switches and text-size changes.
Windows disclosure keyboard interaction and full visual parity remain unverified.
Chat draws a window of transcript rows, not every row it has loaded (herdrup ChatView
`drawWindow`, #672): the newest 40 at first, 40 more per Earlier messages (loaded rows
first, then the older page), and, while the chat follows its tail, back to the newest 40
once it draws more than 80. A reader who scrolled up keeps every drawn row. Find draws
every loaded row so all of them stay searchable; expanded disclosures are remembered by
row id. Loaded rows stay in memory; only drawing is bounded (`src/chatWindow.ts`).
The detail header uses the native machine-font status label and rounded,
minimum-bounded height when Settings text size changes. Linux native Settings
checks covered 90% and 140%, combined Chat zoom, independent terminal zoom and reset.
Chat and Gram composers measure their scaled line height instead of assuming 24 px.
Native Linux typing reproduced clipping at 140% before the fix; afterward one and
two lines fit, a sixth line scrolls behind the five-line limit, and expanded writers
retain drafts across 140%→90%→100% changes. Typing and writer expansion leave the
Chat viewport fixed. The transcript scrolls far enough to read its last line above
a multiline draft. Jump to latest stays above the draft, and reading earlier replies
keeps your place. Windows/macOS composer-scale interaction is not yet verified.
Chat shares Gram's native wrap threshold: account for the action-row gap and leave
16 points of spare room before returning inline. A Linux native-window check
reproduced a clipped second line at that boundary before the fix, then verified
wrapping, stable deletion near the boundary, collapse and unchanged viewport size.
Expanded writing uses the persistent terminal's available height, including its
key-row allowance, as Swift does. Hosted macOS captures verify expansion and mode
switches preserve both viewports and the draft; writer screenshots still differ.
Prompt bubbles fit their rendered lines while retaining the original text layout
width. Linux native checks covered pointer selection, window resizing, global and
Chat font changes, search highlights and selection retained through refresh.
The hosted macOS comparison still fails the full visual gate. Windows prompt
interactions remain unverified.
Messages from other people (guests in HerdrUp, AI apps via MCP, or the owner in
a guest's view) sit on the left with a 30 px round initial face, a dim header
showing name, how they came in (omitted for the owner in a guest's view) and
time, and a surface hairline bubble (18 px radius, 5 px bottom-left corner)
instead of the old right-aligned byline. Transcript entries are normalized once
on entry so legacy `"<label> (via MCP): "` prefixes become guest MCP entries
with the label stripped for bubbles, Find, Copy, prompt history and jump. Long
guest messages fold with the same Show more / Show less control as agent
messages; owner views lazily resolve AI app names from the MCP connection list
only when such a message is on screen.
Chat card labels and Thought/Worked disclosure rows reserve a font-derived,
device-pixel-rounded minimum height. Native Linux checks covered Settings scaling,
wrapped card rows at the minimum window width, and disclosure Enter/Space toggling.
This does not correct WebKit's fractional multiline line spacing.
Chat uses Swift's fixed 26-point top fade and 48-point bottom fade away from the
tail. The native eight-point tail boundary controls the bottom fade and Jump to
latest; Linux checks covered both boundary sides and a real pointer jump.
Main Chat and subagent transcripts follow incoming messages only within eight
points of the tail. Native Linux polling checks preserved the reading position
at nine points away and followed new content at eight; subagent checks also
covered forty points away.
Host-picker headings and row labels use the existing native system-font metrics
and device-pixel-rounded intrinsic minima. Semibold section and action labels
reuse the sidebar's SF Pro weight mapping. Linux native measurements at 100% and
140% text scale passed. Hosted host-picker captures improved at both reference
sizes, but neither passes the visual gate yet.
Toolbar renders replace controls atomically and discard superseded tab changes.
Rapid Agents/Settings/Gram switching was checked in the Linux native window;
controls and the selected tab stay consistent without duplicate actions.
Earlier terminal output loads above the live screen, without a separate window or
replaying the terminal stream. Paging preserves live input, cursor state and search;
expired cursors stop paging, while transport failures remain retryable. History is
bounded to 20,000 rows. The prepend adapter uses private buffer and hyperlink
registry APIs, so xterm is pinned to 6.0.0 and upgrades require terminal-history
checks, including real hyperlink activation. Historical OSC8 targets are remapped
into the live registry; both OSC8 and visible URL links use the guarded OS opener.
Chat shows the current to-do plan once, at the end of the conversation. Its
collapsed card follows the active task; expand it to see completed and later work.
Single-choice questions appear inline, with the recommended option (or the first
option) styled as primary. Multi-part and multi-select questions direct you to Terminal.
Open question shows the full card and its prompt context; an answer updates both
the sheet and the transcript without closing the sheet.
Answer refusals stay inside that card. Changed options or an unavailable terminal
question UI offer Answer in Terminal, which dismisses the sheet and focuses the
live terminal. A successful answer stays visible while the transcript catches up;
server-reported answers supersede the local choice.
omp's HTML-form questions (omp 18.18.3 and later) show one field at a time: "1 of N" with
progress dashes, the agent's intro on the first step, each field's title and context, its options
with the agent's recommendation preselected and marked Recommended, an Other… row that opens a text
field, Back and Next, and a review step whose Submit answers the whole form at once
(`agent.answer_form`, sending only what differs from the recommendation). Answered, the card
lists one answer per line. Answering needs a herdr that advertises `ask_form` and marks the form
answerable (herdr leaves a form with a textarea to the Terminal); otherwise the form shows
read-only, still one field at a time with Back and Next, with Answer in Terminal, and a guest whose
host keeps answers for the owner sees "Waiting for … to answer". Older `questions` asks keep
the cards above.
Transcript notes show their source, time and sender in a compact card. Open a note
to view its sheet; Show context expands the selectable Markdown body.
Right-click a prompt, reply or expanded thought (or press Shift+F10 while it is
focused) for Copy and Select Text. Replies also offer Copy as Markdown. Copy
uses readable text; Select Text opens one selectable surface with formatting,
list markers and table cells preserved. An open native menu keeps its original
message while the transcript updates.
Scrolling back reveals Jump to latest message. New content follows only while
you are at the tail; history prepends and switching through Terminal preserve
your reading position. Find hides the jump button while a result is selected. Find scrolls to a
match only when you type, press Return or Next/Previous; new messages keep the matches
highlighted without moving the chat while you scroll.
An up arrow in the bottom-right corner of the composer's column (12 px above the composer, its
right edge on the composer's, over the column's resize handle) jumps to your previous message, one
further up per click, loading earlier messages as needed. It skips guests' prompts and prompts the
host marks as not yours (gitmoot, scripts, other agents); a host that doesn't mark them stops at
every owner prompt. Find hides it, and opening or closing Find stops a jump still loading earlier
messages. Guests don't see it.
Chat drafts stay local and are scoped to the host, herdr session and pane. In the composer,
Return sends and Shift+Return starts a new line.

Instant typing ports Swift's confidence-epoch predictor to a separate xterm
overlay; guessed text never enters the terminal buffer. Settings offers Auto,
Always and Off. Auto uses measured ACK/echo delay; Always still requires a
confirmed echo before showing a new epoch, so silent/password-like input is not
predicted. Enter, unsupported input, resize, scrollback, screen changes and
disconnects clear or make predictions tentative. Wrong echoes retract guesses.
Help → Typing latency reports queue, ACK, echo, rendered-frame and prediction-draw
timings per SSH target, with Copy report and Reset. These are client render times,
not physical display scanout; as in Swift, the first output after a send is
attributed as its echo. No network type is inferred.
Linux native typing through the SSH fixture measured 16 keys and 15 confirmed
predictions, with no failed or unattributed keys. Separate real-xterm checks
verified the predicted glyph appeared before server output while the buffer
remained unchanged, and that echo, resize and Off removed the overlay.
Eight confidence/latency cases pass. `test-check prove` is inconclusive against
the previous head because these new modules do not exist there; import failure
is not claimed as behavioral regression proof.

Use the top-left back button to choose or add a saved SSH host.
Right-click a saved host (or press Shift+F10) to edit its nickname and connection
details, or delete it. Save updates the profile without connecting. The host home
uses the native readable column and app logo. Scan pairing code reads the one-time
QR printed by `herdr pair`; Add host remains available for manual setup.
While a saved host connects, the host home stays up as in Swift: that row is held
with a raised fill, "Connecting…" and a spinner, and every row is disabled. The
Agents screen appears at the first agent list or after 10 seconds; a failed
connection keeps the list and shows the error. Native Linux checks covered a fast
connection, a server whose agent list never answers, and a refused connection.
Scan invite reads a shared-agent QR; Paste reads the OS clipboard only when clicked.
Both open the invitation preview and require Accept before contacting the relay.
The camera stops before preview, on cancellation, and if a pending permission
request completes after dismissal. Clipboard format checks do not read its contents.
With nothing saved, the host home shows Swift's first-run instructions: what herdrup
is, the Tailscale and SSH prerequisites, and copyable install, pair and start commands
(a checkmark shows for 1.6 s after copying). Only "this iPhone" reads "this computer".
With shares, the same instructions sit inside "Connect your own machine".
Accepted shares appear under Shared with you. With shares, the subtitle reads "your
shared agents" and Scan pairing code / Add host fold into a collapsed "Connect your
own machine" disclosure, as in Swift. Each shared row shows the machine label over
"agent · shared by owner" with the shared icon and a chevron. Swift opens one
combined home for a machine with several shared agents; the desktop holds one
connection at a time, so each agent keeps its own row for now. Native Linux checks covered these
paths using a canvas camera stream and the real clipboard; physical-camera and
Windows/macOS invitation scanning remain unverified.
Password connections ask again when reconnecting; passwords are not saved.
Connection and session changes invalidate open agent views. Unacknowledged terminal
input is never replayed automatically. A definite prompt rejection preserves the
draft; written or uncertain delivery clears the submitted draft and asks the reader
to check Terminal rather than accidentally submit it twice.

Pairing generates a private ed25519 identity on this device and sends only its
public key. It validates and saves the QR's SSH fingerprint before redeeming the
code, then saves the private key in the app's private `identities` directory and
records the host. Open it connects separately; pairing does not start herdr.
Paired hosts negotiate the ed25519/RSA keys advertised by `herdr pair`, without
changing existing manual hosts' negotiation order. Unconfirmed exchanges are never
retried automatically. A late camera permission result is stopped after dismissal,
and decoding or leaving the window stops capture. Linux native checks used a real
canvas MediaStream and an isolated TCP pairing endpoint; physical-camera capture
and Windows/macOS camera acceptance are not verified.

Without a camera, the pairing sheet's **Paste pairing code** takes herdr pair's JSON or a
pairing link, `herdrup://pair#<base64url of that JSON>` (agreed with herdrup iOS and Deimos
Forge; Windows' `herdrup://pair/#…`, correct padding, the standard alphabet and
percent-encoding are read too, strictly). The system opens such a link with the app
(`urlSchemes`, `Desk.queuePairingLink`), and it stays in Go: the page gets only an offer, the
computer (`user@host`), its SSH host key (`SHA256:…`) and an id (`TakePairingLink`), and
Connect pairs it by that id (`PairOpenedLink`); Cancel forgets it. A pasted code shows the
same confirmation (`InspectPairingCode`). Reading a code never contacts the computer, pairing
starts only on Connect, and a link is never logged.

Guest invitations accept `herdrup://guest-invite#…` links, matching HTTPS relay
links, or pasted invitation text. A short link (`https://<relay>/i/<id><key>`, one
34-character segment) names an invite the relay keeps encrypted: review first asks
that link's own relay for `/v1/invite/<id>` (the id only; the key never leaves this
device), with no redirects, a 2 KB limit and 15 seconds in all, then opens it
(AES-128-GCM) and requires it to name that relay. A relay that no longer holds it
reads “This invite has expired or was revoked.”; a relay that can't be reached asks
to check the connection and try again, and Review retries the same link. Review
shows the owner, shared agent, guest name and this device's key fingerprint before
any guest session starts. Acceptance uses
Noise IK over WebSocket, authenticates the host key from the invitation, and
binds the grant to this installation's persistent X25519 identity. The private
key stays in the app's private data directory; invitation bearer secrets are not
saved with grants. Missing or corrupt identities are not silently replaced while
saved shares exist.

A saved share opens a separate Agents/Settings home with only its granted agent,
drawn as herdrup's GuestHomeView: the owner's top bar (Back to the machines) and
glass tab bar, the machine and "Shared by <owner> · 1 agent", the agent as a roster
row with its status badge, and a card for connecting, offline, access removed (with
Remove share) and unreachable states. Its Settings are the app's own (`settings.ts`, `show`'s
share; owner, 2026-11-13: a device holding only shares could not otherwise reach App updates):
the share's card in place of the machine's, opening GuestSettingsView's content ("Shared with
you", the device key, Leave share); only the app-update suggestion; "YOUR OWN MACHINE" with
Connect your own machine; Preferences, Help (no Typing latency) and About as the owner's,
App updates included. Accounts, Shared and Notifications need a machine of your own
and are left out. The update notification and the tray's update item open App updates there
too. The browser guest page keeps GuestSettingsView alone (it has no app to update).
Terminal, supported omp Chat and owner-enabled Gram go through authenticated relay
sessions, and the relay allows a network 30 guest connects a minute. A host whose
admission says `features.multi_request` (herdr #356) answers further requests on a
session, one at a time: the guest keeps the session a call ends with for the next
call, closes it after 50 s idle (herdr ends it at 60 s), and connects afresh when
herdr ended it (`guest_paused`, `guest_revoked`, a revoke or its stop) or a call
overlaps one in flight. A request that never left a session herdr had already
closed goes once more on a fresh session; one that may have reached herdr is never
sent again. The Terminal's `pane.stream` takes a session over, so it always has its
own. Without the flag every request is its own relay connect. A guest also paces
itself: the agent list every 15 s and at
once after a send, an answer or a menu key; the Chat as herdrup's ChatModel does,
every 3 s while omp works or a send has yet to show and every 30 s otherwise. After
the relay's 429 rate_limited no request connects for 15 s, then
30 s, then 60 s while it keeps refusing, and a connect that goes through starts
over; meanwhile the page stays open and reads "Reconnecting…", not "Can't reach".
`fakeherdr -guest-relay … -guest-connect-limit N` logs every connect and refuses
past N a minute; `-guest-multi-request` serves requests in turn on one session as
herdr #356 does and logs each session's end. `-guest-shares 'agent|owner|machine|gram,multi,pages;…'`
serves several grants on the one relay address (same owner and machine: one host), logs
`invite <agent> <link>` for each, seeds each grant's own Gram with times interleaved across
grants (`pages`: 120, so gram.list pages), and `-guest-gram-inject <file>` turns each
`agent|text` line of that file into a new unread Gram from agent. Guest Gram uses its own read marks and reply schema; it never decodes
owner claim/read metadata. Agent renames retain the grant and update Gram routing.
Leave share forgets local access without deleting this device's identity.
The Linux native smoke exercised invalid input, cancellation before redemption,
authenticated refusal, acceptance, saved-access reload, shared pane/Gram,
rename routing, reconnect, revocation and leaving. Packaged OS link activation,
live external relay interoperability and Windows/macOS guest UI acceptance remain
unverified; handling an injected launch link is not proof of OS registration.


The Agents section's New agent action browses remote folders and installed
harnesses, creates a pane, and starts the chosen agent. Its task is placed in the
composer without sending it; press Send when ready. A blank folder retains the
daemon's current folder. Creation stays on the host/session where the sheet opened.
The account a harness last started under is remembered per machine (herdr account
IDs are unique only within one machine); a failed account list holds Start until a
retry lists the accounts or the default account is picked explicitly.
Only a definitive busy response while the shell still owns the foreground group
is retried, for at most two seconds. A definite start refusal closes the new empty
pane; an uncertain start is not repeated or closed automatically.
Native Linux checks exercised folder selection, rejected-start cleanup, creation
and explicit sending: zero prompt writes before Send, one afterward. The
`fakeherdr -creation -interactions` fixture starts no real model or shell process.

New terminal opens a plain shell without starting an agent. Its saved row and name
survive app restarts and belong only to that host/session. Rename updates the
daemon's pane label before saving the local name. The composer writes text without
adding Enter; use the terminal's Enter key to run it. Forget removes the local row
without closing the shell; Close terminal requires confirmation and keeps the row
if closure is unconfirmed. If saving fails, cleanup attempts to close only the new
pane. Native Linux checks exercised writing, remote rename, disk reload, forgetting,
confirmed closure and dismissal of both creation sheets on session changes.

Settings opens a split index and Machines page, not the host chooser. The machine
card and detail show the connected daemon's version and commit from
`server.staged_update`, distinct from the desktop app version. A daemon without
that method omits the line; a build without a commit shows only its version.
Closing Settings or changing host/session discards pending version replies.
It also shows saved federation states and unmatched peers. Federate requires
an explicit SSH-authority confirmation; Unfederate removes that policy immediately.
Disabled profiles cannot be enabled here. Reconnect preserves host-key checks and
asks again for an unsaved password. Copy diagnostics includes only the host label
and app version. The setup guide explains saving a machine separately from granting
federation authority. Both setup guides (How to add a machine, How accounts work)
end with herdrup's "Copy these steps for an agent" card above Got it: it writes the
guide's agent prompt, byte for byte herdrup's (`src/agentPrompts.ts`), to the
clipboard and reads "Copied" for 1.9 s. Text size saves app text scaling (90–140%) separately from
terminal point size (9–24 pt). Chat combines app scaling with its own text-size
control; terminal glyphs do not change when app text changes. Both settings survive
restart. The OMP preference chooses Chat or Terminal on opening an agent; an explicit
mode choice overrides it for that agent until the app quits. Opening the default
does not pin an override. Claude Code and Codex always open in Terminal.
Help and About open the upstream issue tracker, community, legal pages and source.
Linux native-window checks exercised cancellation, federation and revocation through
the SSH fixture, and read the resulting machine status back from the server.

After the owner's fifth prompt to an agent, a capsule above the tab bar asks for a
GitHub star (owner design D, 2026-11-01). A prompt counts when herdr confirms a chat
send; Gram posts, guest sends, plain-terminal writes, unconfirmed and failed sends never
count. Below 340 pt wide the capsule drops its star circle. Star opens the repository;
Star and × end the ask for good. Guests never see it. Smoke and reference captures hide
it unless `HERDRUP_STAR_PROMPT=1` is set on the smoke build.

Machines checks signed daemon updates through `server.update_check`. An explicit
confirmation binds the requested build and live/download-for-restart mode.
Cancellation sends nothing. Progress survives leaving Settings and reconnecting
to the same SSH host/session; a lost apply reply is followed by attempt identity,
never resubmitted. A previous attempt for the same build cannot count as success.
Restart-required downloads warn that a later server restart closes terminals;
the app does not restart it. Refusals offer a fresh check and confirmation.
Lost-track recovery only polls the original attempt. Unsupported or older
installations show manual instructions instead of an install button.
The card sits below the machine identity and above Connection, matching the native
Machines layout. Native reference fixtures omit this model; that screenshot-only
contract is not yet mirrored or masked in the desktop capture.
Native Linux checks exercise cancellation, refusal, download progress, success,
pending restart and manual-update cards against an isolated SSH fixture. They
do not install a real daemon or establish Windows/macOS update UI acceptance.

Under the machine card, Settings suggests what waits, as Swift does: a herdr update
(amber count; same states as the Machines card) and exhausted accounts (red count),
each opening its page. Accounts, Shared, Notifications and Typing latency pages
show the native summary line under the title, amber when accounts are exhausted or
alerts are on but this session cannot deliver them.

Settings → About → App updates is Herdrup Desktop's own update (`desk_updates_app.go`,
`src/appUpdates.ts`, on mygo's `mygo.Updater`); the Machines card's update is herdr's.
The app follows stable releases, and previews too once **Get previews** (on that page, off by
default, and hidden in builds that never check) is on; the choice is kept in `app-update.json` and applies at launch and as soon as it
is flipped, which checks again. An install that can't update itself reads GitHub's latest release,
or with previews the highest version among the newest releases, one request a check. It checks
one minute after launch, then whenever an hour has passed on the clock since the last check
(looked at every 10 minutes, so a laptop asleep past the hour checks soon after waking), when you
come back to the window or the computer wakes if 10 minutes have passed, and Check now checks
at once.
The row shows the last result (Up to date, Update available, Couldn't check, Off); its page
shows the running version, the newer version with its release notes (the manifest's, and a
link to the GitHub release), check errors as plain text, and one Update and restart button
that downloads the signed update with a progress bar, replaces the app and relaunches it.
A newer version found by a scheduled check is announced without opening Settings (owner,
2026-11-08, `desk_updates_notice.go`, `src/appUpdateAsk.ts`):

- one desktop notification per version (remembered in `app-update.json`), whose click opens
  Settings → App updates; a check you run yourself shows it there instead;
- the tray menu's "Update herdrup to …" item, and "· update available" in its tooltip;
- a capsule over the agents list (the GitHub star ask's, which waits behind it) with Update,
  which downloads and restarts, and ×, which hides it until the next version;
- Settings' suggestion under the machine card, and the Settings tab's badge.

A development build says "This build can't update itself." and never checks, nor does a
production build that could write where it is installed but has no update signing. An install
that can't write where it is installed still hears of new versions: the Debian package (any
install in a folder the user cannot write) says "Installed by your package manager; update it
there.", and an unwritable install elsewhere says Herdrup can't write to its folder; both read
the latest GitHub release and offer Download, which opens it, in the same places (a release
list that can't be read shows "Couldn't check for updates", as a failed signed check does). That includes
a production build made without update signing (`HERDRUP_UPDATE_PUBLIC_KEY=""`, local tests
only): mygo exposes no flag for it, and its build info does not record the linker flags that
set it. Smoke and reference builds never check, and the reference captures leave the row out.

The Settings index shows live account counts, shared people or invites,
enabled notification categories and text sizes. It reuses the page models and updates
only the value nodes, preserving keyboard focus. Unavailable home-box data is not
shown as an empty list. Linux native checks covered empty and mixed data, revoked
guests, expired/used invites, missing APIs, long-value truncation and keyboard
notification changes from three to four enabled categories and back.
Index rows follow Swift's sizing and place preference pickers beside their text.
The real select controls remain keyboard-accessible while their visible width
follows the selected value, not the longest option. Native Linux checks covered
90%, 100% and 140% app text sizes, keyboard selection and preview preference changes.
The machine card uses Swift's status typography, with no chevron or status dot
in the split-view sidebar; the detail hero keeps its connection dot. Its
accessible label names the Machines destination. Native Linux checks exercised
Accounts navigation and keyboard return through the machine card.
Grouped actions use Swift's 17 pt semibold labels and 52 pt minimum height.
A host-key refusal keeps Reconnect disabled and shows its reason inline; normal
connection errors remain retryable. Native Linux checks covered the existing
connection-state event path, not a new SSH trust or handshake test.
The footer retains the real desktop version and adds the native dark-only stance,
with source-defined spacing and font-derived line minima. Native Linux checks
covered 100%, 140% and reset through Settings. The accepted image's mobile
product/version string remains a separate reference-contract difference.

Accounts shows subscriptions, identity, readiness and stacked usage windows. Add
registers a Claude, Codex or Kimi account on the home box. Its context menu can move
same-kind agents after confirmation, log a Claude account in or out, or remove the
registration without deleting its config directory. A known readiness blocker
disables moving agents; the server still checks each restart.
Claude sign-in uses a temporary unfocused pane, the account's `CLAUDE_CONFIG_DIR`,
and an unset `CLAUDE_CODE_OAUTH_TOKEN`. A changed account email confirms success,
never terminal success wording; re-authenticating an unchanged identity remains
unconfirmed. Closing the sheet retires its own pane, even if a newer sheet has
opened. Closing Settings or changing host/session invalidates its requests.
Linux native-window checks exercised create, rejected code, identity-confirmed
sign-in, pane cleanup, logout and remove against the isolated SSH fixture. They
did not authenticate with a real provider or restart a live agent.
Shared lists people by name from the home box, its federated peers and the MCP
gateway: how they use what is shared (chat, AI app), on which agents, when last,
and links not opened yet. Stop sharing ends every entry under the name after a
confirmation that lists them; Cancel link ends both parts of one link. AI app
connections no share is known for are matched by name only and may be the owner's
own, so Stop sharing leaves them unless ticked. Gram-sharing
switches serialize rapid changes and retain the latest choice. Unavailable stores
and unreadable logs remain visible rather than appearing empty. The owner name is
saved on this device.
The `fakeherdr -guests` fixture provides independent local/peer guest stores with
overlapping IDs, a retrying relay and an unavailable peer, without real relay
credentials or grants. Native Linux checks exercised sharing on/off, rapid
reversal, peer invite cancellation, confirmed peer revocation and owner-name
persistence across an app restart; server reads verified the other machine stayed
unchanged. The regression check also covers same-ID cross-machine isolation.
Agent actions → Share with someone creates a one-use invite for the selected
agent, including federated machine routing. The first share asks for the owner's
name; guest names follow the daemon's 32-character ASCII rule. Share Gram starts
off. The result shows the daemon's actual Gram grant, an app-link QR and a copyable
web link; legacy fragment links are converted to the path form used by Messages.
Closing or replacing the agent view invalidates its create requests. An uncertain
create result is never retried automatically.
Linux native-window checks created an invite through the isolated SSH fixture,
decoded the displayed QR and checked the clipboard link against its stored record.
This does not establish live relay redemption. Swift's native Send share sheet
still needs an approved Windows/Linux route; the app does not substitute email.
CI `41156524463` at `8755c1e` passed the same native invite scenario on Windows
and Linux. Both captured QR codes decoded independently to their fixture link;
both receipts showed default-off and opted-in Gram grants and a successful copy.
Notifications has four device-local choices: input requests, process exits,
finished turns and arriving Gram messages. "An agent finishes" is Off, Only my
requests or Always, as on iOS. Only my requests stays quiet for a turn herdr
marks as started by someone else (`turn_origin: "other"` on the
`pane.turn_completed` event that triggers the alert: gitmoot, scripts, other
agents, guests); a turn of unknown origin still alerts. On a herdr without the
`turn_origin` capability the row says that every finish will alert. A finishes
switch saved by an earlier build reads as Always. Choices are saved atomically and a
failed save restores the prior state. A test button requests an actual
desktop alert; API support does not establish OS permission or visible delivery.
The app must stay running and connected. Exit/finished-turn alerts require live
daemon events; closing or filtering out a pane is not an exit. Existing rosters
and replayed completed turns do not alert. Gram alerts use the hidden-page unread
poll, without notifying for existing unread messages on connection.
Native Linux checks used an isolated SSH fixture and a real desktop notification
daemon: all four categories delivered, disabled categories stayed silent, keyboard
switch changes and restart persistence worked, and a failed write left the prior
choice intact. The lifecycle regression passes with the race detector and fails
on the prior implementation. Windows notification interaction is not verified.
Received files open with the system's default app for their type: HTML and SVG
in the default browser, as on any download (owner, 2026-11-08). The browser
opens the downloaded copy as a local file, with its own rules for scripts and
network loads; the app no longer has a preview window of its own. Programs and
scripts remain save-only. Save to Files starts in the Downloads folder
(`XDG_DOWNLOAD_DIR` on Linux), or the home folder when there is none; the
browser guest's save picker asks for Downloads too.
Settings › About ends with “Share anonymous usage”, on by default: once a UTC
day, when the app starts or its window regains focus, it POSTs
`{"v":1,"install":…,"app":"desktop-macos|desktop-linux|desktop-windows|android","version":…,"build":…}`
to the guest relay's `/v1/ping` (`usage_ping.go`). The install ID is 16 random bytes
(base64url) kept in `usage-ping.json` in the app's data directory with the date of
the last accepted ping; `version` and `build` are both the app version, as the
desktop has no separate build number. A failed ping (including a 404 while the
endpoint is not live) waits for the next start or focus; there is no retry loop.
Turning the switch off ends a ping in flight and deletes the ID; turning it on
makes a new one. Only release builds outside CI, Go tests, smoke/reference runs
and `HERDRUP_NO_TELEMETRY=1` send to the relay, unless `HERDRUP_USAGE_PING_URL`
names a stub endpoint, which then replaces the relay.
For new installs only, the same switch also counts first steps such as connecting
during the first 14 days. Each step is accepted once, with at most five attempts.
The steps and what is left to send are kept in `first-steps.json` beside
`usage-ping.json`; `HERDRUP_FIRST_STEP_URL` names a stub endpoint for them.
Turning sharing off clears unsent steps. No agent names or message content are sent.
The browser guest counts itself daily as `"app":"web"` but does not send first steps
or crash reports (Web guest).
A Linux native-window check against a local stub saw one ping on start with the
contract body, none on a same-day X focus change, `{"off":true}` and no ping after
switching off, and a new ID pinged on the next day's focus after switching on.
macOS and Windows pings are not verified.
The same switch covers crash reports (`crash_reports.go`, herdrup #671's relay
contract, `POST /v1/crash`). While it is on, each launch sends Go crashes to its own
file in `crash-reports/` (`debug.SetCrashOutput`, traceback `system`, so each frame
has its `pc=`). The next launch reads that file only for how the crash ended
(`go panic`, `go fatal error`, `go signal SIGSEGV`, `go exception 0x…`) and every
goroutine's program counters, then deletes it: never the panic's message. Frames are
`[0, pc − image base]`, the base read at launch (`/proc/self/maps`, `GetModuleHandleW`,
`_dyld_get_image_header`). Binary 0 is `herdrup`, with the first 16 bytes of the
SHA-256 of the executable file as its uuid (`sha256sum` of a release binary finds
it; computed once a launch, only while the switch is on). To symbolize, add the
release binary's preferred base (ELF's first `PT_LOAD`, `0x400000` today; Mach-O
`__TEXT` vmaddr; PE `ImageBase`) and pass the addresses to `go tool addr2line`;
`.gopclntab` survives the release's stripped symbol table. A web content process
that ends (mygo `OnRenderProcessGone`) is reported at once with no stack
(`webview process crashed`, etc.). At most 5 reports go out a UTC day. 20 wait
in `crash-reports/queue/` for a relay that answered 429 or 5xx, or none; another
4xx drops a report. Off stops the crash file and deletes the directory. Smoke and
reference runs send nothing unless `HERDRUP_CRASH_REPORT_URL` names a stub.
This is not complete Settings parity: additional preferences, daemon updates,
native invite sending and full reference comparison remain.

The sidebar can minimise to the native 64 pt rail and expand with its button or
⌘K/Ctrl+K. Rail section buttons select and expand; the Gram unread badge stays
live. Activity counts use the roster's strict needs-you count, not uncertain
agents, and its complete working count, including closed folders. Zero counts
and their separator are hidden. Linux native reference capture exercised the
accepted three-needs-you/twenty-working state; final pixel comparison is pending.
Its square column paints the ground directly, as Swift does, rather than through
a zero-radius SVG and clip path. Native Linux tab changes and keyboard rail
collapse/expand retain the correct ground pixels and column geometry.

Pane attachments upload when picked, then post to the named agent on Send. One
prompt references the whole batch. A rejected prompt retains the posted file IDs:
retrying does not upload or post those files again. Saved prompts are device-local;
selecting one sends it immediately, as in Swift.
In the transcript, a prompt that is exactly herdr's Gram attachment envelope shows its caption
and an "N attachments" bundle, as Swift's `ChatAttachmentBundle`; each file opens through
Gram's cache by message ID. The parser ports `GramAttachmentPrompt.parse` and accepts only text
that re-renders identically, so edited or lookalike text stays visible as typed.
Native file-drop events share the picker/upload path in Chat and Gram. The vendored
MyGo correction accepts real Linux GTK URI-list drops even when WebKit exposes no
DOM File, and prevents an outside drop from navigating away. Only native-selected
paths authorize file access: plain URI text, synthetic events and in-page drags do
not. Chat and Gram also accept native clipboard files and images. File lists take
precedence over accompanying text; otherwise plain text keeps browser paste/undo.
WebKit image pastes with empty DOM metadata are resolved through the OS clipboard,
not by treating text as a local path. Pasted bytes use a private temporary source:
failed sends retain it for retry, while removal, successful sending and composer
closure retire it after upload/cache readers close. Picker/drop files stay borrowed
and are never deleted. Linux native-window checks covered file/image paste, matching
received hashes, plain-URI text, and staged-source cleanup; Windows clipboard
interaction acceptance remains outstanding.
The parity branch also has a shared offline microphone control for Chat and Gram.
The local helper captures audio and streams partial text. It recognizes with TinyASR
once the language's pack is on disk (about 32 MB, fetched once after the first
dictation from a pinned URL and checked against its SHA-256), and with whisper.cpp
until then and for languages without a pack; no audio
provider, network upload or cloud fallback is used. Linux native-window smoke has
exercised recognition through an isolated PulseAudio monitor and microphone release
when leaving Chat. This is not physical-microphone or Windows acceptance. Linux
resource packaging also passes a native-window capture-start smoke. Windows CI
built the speech helper and installer and launched the app against the sample SSH
backend; it did not exercise Windows speech capture. macOS packaging and the
remaining visual comparison still need verification.

This is not the completed first release: full Settings/preferences, visual parity,
and remaining federation UI are unfinished. Guest invitation acceptance and saved
shared connections are implemented, but do not establish whole-app parity.
The native Linux interaction checks use an isolated sample SSH backend; macOS and
Windows desktop interaction acceptance remains separate from cross-platform builds.
Mac and Windows builds are not developer-signed; macOS notarization and real Mac/Windows
tray/notification acceptance are still outstanding. Use the preview to evaluate the implemented
features, not as a claim that those release gates have passed.

## Phone and kiosk

At 700 px wide and narrower (a phone, or a narrow window, as small as 320 × 420), herdrup takes
the iPhone app's layout: one column with the floating tab bar.
- **Agents:** an agent's page covers the screen, with its back button.
- **Gram:** sits between the top bar and the tab bar.
- **Settings:** a page covers the index, with a back to it.

Touch targets are at least 44 px, and holding a finger on anything that has a right-click menu
opens that menu. When an on-screen keyboard shrinks the window, the composer stays above it.

`HERDRUP_KIOSK=1` is for a device where herdrup is the only app, such as RoverOS on a phone under
the cage compositor. The window fills the screen with no title bar and no minimum size. herdrup
never updates itself there and never reads GitHub for a newer release: Settings, App updates
says it is updated with the system it runs on. The phone layout follows the window's width in
logical pixels, so a high-density screen needs its scale set: under cage (Wayland) `GDK_SCALE` has
no effect, so set the output scale with `wlr-randr --output <name> --scale 2` (RoverOS: a 720 × 1560
screen at scale 2 is 360 × 780).

## Install

Each [release](https://github.com/jerryfane/herdrup-desktop/releases) has the installers and their
`SHA256SUMS` (`sha256sum -c --ignore-missing SHA256SUMS` checks the files you downloaded):

- **macOS** (Apple silicon and Intel): `herdrup-<version>.dmg`. Open it and drag Herdrup to
  Applications. The app is not yet signed with a Developer ID or notarized, so Gatekeeper blocks its
  first launch: open it once, then System Settings > Privacy & Security > Open Anyway.
  Only approve this specific app if you trust the download; do not disable Gatekeeper.
- **Windows** (x64): `herdrup-setup-<version>-amd64.exe` installs for the current user in
  `%LOCALAPPDATA%\Programs\Herdrup`, without administrator rights, with a Start menu shortcut and an
  uninstaller in Settings > Apps. It is not signed: SmartScreen asks first (More info > Run anyway).
  `/S` installs silently.
- **Linux** (x64, and arm64 such as a Raspberry Pi 4/5 with a 64-bit OS: use the `arm64` files),
  either:
  - the Debian package, for Debian and Ubuntu: `sudo apt install ./herdrup_<version>_amd64.deb`
    installs the app in `/opt/herdrup`, with its entry in the applications menu, and pulls in
    GTK 4.14+ (`libgtk-4-1`) and WebKitGTK 6.0 (`libwebkitgtk-6.0-4`); Debian 12 and Ubuntu 22.04
    are not supported;
  - or, on any distribution, without root: download `herdrup-<version>-linux-amd64.tar.gz` and
    `install.sh` into one folder and run `sh install.sh`. It installs the app in
    `~/.local/herdrup.app` with its menu entry (`sh install.sh --uninstall` removes it and keeps your
    settings). The app needs GTK 4.14+ and WebKitGTK 6.0 (`libgtk-4-1`, `libwebkitgtk-6.0-4`);
    Debian 12 and Ubuntu 22.04 are not supported, and `install.sh` checks GTK before installing.
    Linux GTK 4 builds publish and read `update-linux-gtk4-<arch>.json` rather than the legacy
    GTK 3 `update-linux-<arch>.json` feed so earlier 0.7.1 installs on Debian 12 / Ubuntu 22.04
    never self-update into a build they cannot start.

## How it talks to herdr

Like the iOS app, it logs in over SSH and runs herdr's bridge on the machine:

- on a herdr whose `ping` advertises `api_bridge_multi`, requests go one per line through a single
  `herdr api-bridge --multi` process per herdr session, at most 16 in flight (more wait their turn), and
  replies are matched by `id`;
- every other request gets its own `herdr api-bridge <base64>` exec: while the capability is unknown, on an
  older herdr, when the `--multi` process will not start (retried after 30 s), for requests over 1 MiB, and
  for the streaming methods herdr refuses on `--multi`;
- `events.subscribe` with `events_v2` runs on its own exec channel; every event re-lists the board, with a
  30 s backstop (polling every 5 s on a herdr without `events_v2`);
- herdr sessions come from `herdr session list --json` (default only on an older herdr); switching session
  keeps the SSH connection;
- saved machines come from `machine.status`; opting one into federation or out of it runs
  `herdr machine federate|unfederate <profile id>` on its own exec channel (the id must be 32 lowercase
  hex digits, output is capped at 64 KiB), then re-reads `machine.status`. Federation peers are the
  board's agents grouped by `machine_id`;
- the owner's writes to an agent or pane (Chat prompts, terminal typing and paste, and the commands
  Settings types for logins and updates) carry `input_source: "app"`, so herdr counts the turns they
  start as the owner's (`turn_origin: "mine"`). A guest's writes, from the app or the browser, and
  `herdrup-cli` never carry it;
- the host key is pinned on first contact (SHA-256 of the key, per `host:port`); a changed key is refused.

Log in with an Ed25519, ECDSA or RSA key file, or a password. The password is never saved; the saved
machines (`machines.json` in the app's data folder, one of them active) hold only the key file's path. A
`machine.json` from an earlier build is read as the active machine until `machines.json` exists.

Gram loads older messages separately from head refreshes. If an older page changes
the cached unread count, the next head poll fetches a full answer rather than
reusing the head digest. This settles delayed page counts even when a read was
already confirmed by an intervening refresh.

Successful Gram sends clear only the submitted draft revision. Text edited while
a send is pending stays in the composer, and reconnecting resets the send
acknowledgement baseline.

### Tray, notifications and menus

A tray icon (the menu bar on macOS, with the count beside it; the tooltip elsewhere) counts the agents
that need you, the board's needs-you section. Its menu opens the window, opens the window on one of
those agents, or quits. When an agent moves into needs you, a notification says so as herdr's push
does ("jarvis needs attention", over the row's subtitle): once per move, not for agents already
waiting as the app connects or switches session, and again only after the agent has left needs you.
Clicking it returns to the originating machine and session before revealing the agent.
If the agent has since been archived, its Archived disclosure opens to reveal the card.
A launch-time click waits for the window and destination board; a password-only
machine asks for credentials in the connection form. With a tray, closing the window
hides it there; quit from the tray or the menu bar (App, File, Edit and Window). On Linux the tray
uses D-Bus StatusNotifierItem (`libayatana-appindicator3-1` is no longer required); when the desktop
has no StatusNotifierWatcher, the app runs without a tray icon and closing the window quits.

Right-click an agent row for herdrup's agent menu: Stop agent, Rename, Avatar…, Star, Move to
folder, Restart agent, Switch harness, Swap subscription and Archive (native, with SF Symbol icons on
macOS). Rename opens herdrup's sheet with the "Will be saved as" preview; Restart and Swap ask first;
Avatar… offers Use default, the twelve mascots and a photo moved and scaled to a 256 px JPEG; Switch
harness prepares, reviews and confirms a session transfer. The agent page's ••• is the same native
menu as herdrup's: Copy screen, Copy recent output, Copy selection, Text size, Share with someone,
Avatar…, Mute notifications and Close agent. A muted agent shows a struck bell in place of the dots
and raises no desktop notification; the mute is this device's, kept per pane id as `mutedPanes` in
`notifications.json`.

### herdr API types

`internal/herdrapi` holds herdr's API on the wire. `types_gen.go` is generated from herdr's schema
(`docs/next/api/herdr-api.schema.json` in jerryfane/herdr), pinned to one herdr commit:

- `third_party/herdr/PROVENANCE.json` records that commit, the schema's sha256, and its `protocol` and
  `schema_version`;
- `third_party/herdr/herdr-api.schema.json` is the pinned copy, byte for byte;
- `methods.go` is the method table the schema lacks (each method's params, result `type` tags, gating
  capability and whether it streams), and `streams.go` types `pane.stream` and `gram.upload.stream`, which
  the schema skips. Both are written by hand and cite herdr's source.

Tagged unions (`ResponseResult`, `EventData`, `SubscriptionControlLine`, ...) decode to a wrapper whose
`Value` holds the variant struct; the package doc says how each schema shape maps to Go. Never edit
`types_gen.go` or the pinned schema. To follow a newer herdr, move the pin to its commit:

```sh
go run ./cmd/herdr-api-gen -commit <full herdr commit>
```

then fix whatever stops compiling and check `methods.go` against herdr's `src/api/schema.rs`.
`go run ./cmd/herdr-api-gen -generate` regenerates from the pinned copy, and
`go run ./cmd/herdr-api-gen -check -upstream` (in CI) fails when the copy differs from its record or from
herdr at the pin, or when `types_gen.go` is stale or hand-edited.

## Develop

Needs Go 1.27.3+ and Bun. On Linux, the app needs GTK 4.14+ and WebKitGTK 6.0 at run time (`libgtk-4-1`, `libwebkitgtk-6.0-4`; Debian 12 and Ubuntu 22.04 are not supported). The tray icon uses D-Bus StatusNotifierItem.

```sh
bun install
bun run dev        # app with hot reload
go test ./...      # Go tests, against an in-process SSH server (internal/fakeherdr)
bun run typecheck
# For an installer with offline speech, build one target at a time:
export WHISPER_SOURCE=/path/to/whisper.cpp
export TINYASR_SOURCE=/path/to/tinyasr
export HERDRUP_SPEECH_RESOURCES=/path/to/owned/local-build-scratch/speech-linux
bun speech/build.ts linux/amd64
bun run build -- -platform linux/amd64
```

The speech sources must be at the commits in `speech/whisper.rev` (v1.9.4) and
`speech/tinyasr.rev` (built with Rust), which
`speech/build.ts` checks and CI checks out (`.github/actions/speech`).
The resource builder requires CMake and a C++17 compiler. It verifies the model's
SHA-256 and bundles the helper, multilingual tiny model and license notices.
Model downloads use a backpressured Node stream pipeline: Bun 1.3.14 on Linux
can stall when writing the redirected HTTP response directly with `Bun.write`.
Set `HERDRUP_SPEECH_MODEL` to reuse an existing verified model instead of downloading
it during the build. There is no model download or audio upload at app runtime.
Use a separate resource directory per target. Build Windows speech on Windows with
Visual Studio's C++ tools and a current Windows SDK; Ubuntu's MinGW headers lack
required thread power-throttling APIs. The macOS universal build needs Xcode.
The Windows helper defines `NOMINMAX` so the native audio headers do not replace
the standard C++ `min` and `max` functions with Windows macros.
Release CI prepares these resources before building each installer.

`go run ./cmd/herdrup-probe -host <host> -user <user>` connects the way the app does and prints the
board as JSON, with no window; `-watch 1m` keeps printing updates.

`go run ./cmd/herdrup-cli -host <host> -user <user> [-session <name>] <method> '<json params>'` calls
one herdr API method through `internal/engine` and prints the result as JSON (`sessions`, `machines`, `watch`,
`pane-stream <pane_id>` and `gram.upload <file>` too; `-for 10s` bounds the streams). Pointed at
`cmd/fakeherdr` it exercises the write methods without touching a real herdr; `-machines <file>` gives the
fake saved machines (a JSON array with `machine.status`'s fields) and a `herdr machine federate|unfederate`
that changes them (`-machine-fail <stderr>` makes it fail).

### MyGo dependency corrections

Go builds use the committed `vendor/` tree. `third_party/mygo/upstream.json` pins
MyGo v1.0.0-beta.15, its upstream commit and module checksum. `native-drop.patch` keeps
the `e.isTrusted`, non-empty `FileList`, and `dragenter` guards for
[#72](https://github.com/jerryfane/herdrup-desktop/issues/72) on top of upstream's WebKitGTK
`text/uri-list` drop fix; `frame-navigation.patch` adds the subframe navigation veto required by
[#75](https://github.com/jerryfane/herdrup-desktop/issues/75). The preview applies
the same policy to top-level and subframe navigations, allowing only its initial
`about:srcdoc` document. The existing top-level navigation API keeps its semantics.
On Windows it also installs the document-source request filter before navigation:
the navigation veto alone can run after a remote iframe request has escaped.
The filter covers this window's documents, frames and dedicated workers without
installing environment-wide shared/service-worker filters.
Original TypeScript build inputs are retained with the rebuilt embedded bridge,
so application builds need no patch step.

To change Go dependencies or regenerate the corrections, use Bun **1.3.14**, Go and
GNU patch, then run `bun run vendor:mygo`. This replaces `vendor/` from `go.mod`,
checks the MyGo base, applies the patches listed in `third_party/mygo/vendor.ts` without fuzz and rebuilds the bridge.
Do not run plain `go mod vendor` or build with `-mod=mod`: those remove or bypass
the corrections. CI regenerates the tree and rejects any difference.

Acceptance uses a real GTK drag into Chat and Gram, a posted-file byte/hash
read-back, an outside-composer drop, and rejected synthetic, in-page, plain-text
URI and non-file URI cases. A synthetic DOM `File` alone does not test this path.
The recorded Linux scenarios do not establish Windows physical-device acceptance.


## Design tokens and shared assets

How screens should look, what is banned, how to build components and the screenshot check every UI PR
runs are in herdrup's [`design/STYLE.md`](https://github.com/themartianapp/herdrup/blob/main/design/STYLE.md).
It covers this app and the web chat too.

Colours, fonts, the mascots, the app icon and the mermaid renderer are shared with the iOS app. Their
source of truth is herdrup ([`design/tokens.json`](https://github.com/jerryfane/herdrup/blob/main/design/tokens.json)
and the files listed in `Assets` in `internal/design/sync.go`); this repo holds copies pinned to one
herdrup commit:

- `third_party/herdrup/PROVENANCE.json` records that commit and the sha256 of every copied file;
- `third_party/herdrup/design/tokens.json` is the copied tokens file, and `public/fonts/` holds the Geist and
  IBM Plex Mono faces with their OFL licences;
- `public/herdrup/` holds `mascots.svg` (the 12 approved mascots, Herdy included, one `<symbol id="p-<id>">`
  each) and the app icon SVG; `resources/icon.png` is herdrup's 1024 px app icon, from which mygo builds every
  platform's icon;
- `public/mermaid/` holds herdrup's bundled mermaid 11.17.2 with its MIT licence and README;
- `src/tokens.css` (CSS variables and `@font-face`) and `internal/design/tokens_gen.go` (window colours)
  are generated from the tokens.

`public/` belongs to the sync: everything in it ships with the app, so `-check` fails on any file there that
the pin did not record, and on any folder it cannot read.

Never edit those files here. To change one, change it in herdrup, then move the pin to the
merged commit:

```sh
go run ./cmd/herdrup-sync -commit <full herdrup commit>
```

`go run ./cmd/herdrup-sync -check -upstream` (in CI) fails when a synced file differs from its recorded
hash or from herdrup at the pin, when a generated file is stale or hand-edited, and when a stylesheet in
`src/` uses a colour literal instead of a token variable or gives a card a coloured side stripe.

Owner colour decisions under the machine UI rule (2026-11-01), so the rule is not reinterpreted:

- The Gram unread count on the sidebar tab and rail stays grey. herdrup draws it system red
  (`HerdrApp.swift` 2896-2905); parity counts those pixels and does not mask them.
- Tappable text actions are violet (`--color-brand`): Settings' Reconnect now, Copy diagnostics, the
  typing-latency Copy report and Reset, and Federate/Unfederate, as herdrup's
  `groupedActionRow`/`actionRow` (`HerdrApp.swift` 9441-9466) and its app-wide `.tint(Palette.brand)`
  (2548) draw them. Icon-led rows (Add account and the like) keep the text colour, as herdrup's
  `richActionRow` does. Nothing else takes status or accent colour.

## Symbols

herdrup draws its icons with Apple's SF Symbols, which Apple licenses for its own platforms only. The
`Symbols` service gives the page each icon as a white-on-transparent image to tint with CSS `mask-image`,
with the box and baseline SwiftUI gives `Image(systemName:).font(.system(size:weight:))`:

- on macOS, `symbols_darwin.go` draws the real symbol with AppKit at run time; no SF Symbols artwork is in
  this repository or in any build;
- on Windows and Linux, `symbols_other.go` draws the nearest [Phosphor](https://phosphoricons.com) icon
  (`third_party/phosphor/`, MIT, with its licence), fitted to the box where macOS draws the symbol's ink.
  Those boxes are measured on macOS into `symbols_sfmetrics.go`; only the symbols listed there have a
  stand-in.
  Additional web-only glyphs in `third_party/phosphor/web` are pinned to
  `@phosphor-icons/core@2.1.1` and use the same MIT licence.
  Settings uses the gauge, outbound arrow, bar chart, waveform and check from that package for Typing
  latency, external links, the usage count, the Voice row and the Voice engine's choice. Internal split-view page rows omit navigation chevrons, as
  Swift does. A Linux native-window check covered keyboard opening of Typing
  latency, selection state, reset and return to Machines; both pages were inspected.

The `Symbols` workflow (on demand, macOS) checks the AppKit images against SwiftUI's at 1x, 2x and 3x,
checks `symbols_sfmetrics.go` against AppKit, and uploads every image.

## Web guest

`bun run build:guest-web` builds the guest screens for a browser into `dist-web/`, served by the
guest relay at `https://guest.herdrup.app/web/`. There is no Go behind the page:
`vite.web.config.ts` points `src/mygo.ts` and `mygo-runtime` at `src/web/`, whose `Desk` is the
guest subset of the Go Desk (invite, status, board, agent view, chat, read-only terminal, Gram) on
the `src/webguest/` transport; every other method rejects with "Not available in the browser".
Symbols come from `src/web/symbols.data.ts` (`go run ./cmd/websymbols`, `-check` in CI); dictation
is not offered.

- The invite arrives as `/web/#<payload>` (the long v1 payload, a short link's 34-character segment
  on the same relay, or a whole link). The page removes the fragment with `history.replaceState`
  before anything else, redeems it, and keeps the grant and a non-extractable WebCrypto key in
  IndexedDB: one browser holds one guest. Later visits resume it; without one the page says whose
  invite link to open.
- A composer's draft, its unsent line and a send's text until its outcome is known are each tab's
  own (sessionStorage, src/composerDraft.ts): they outlive a reload of the tab, not its close, and
  two tabs on one pane have a draft each, as two desktop windows would. The desktop keeps them in
  localStorage, as before. A page going away (pagehide) gives up each send it never dispatched, in
  the page at once and then in storage: that send never dispatches, and comes back as Not sent
  (after a reload, in a duplicated tab, or in the page itself back from the back/forward cache,
  even when storage refused the mark). A page back from the back/forward cache reads its records
  again first, and every write starts from the record as stored (a revision in it): another page
  of the tab may have recovered and edited the draft meanwhile, and its newer record stands. Any
  other send found later (a duplicated tab's copy, a crash, a refused write, a dispatch that was
  out) shows as "Might have been sent", never as the draft. A duplicate leaves the original's
  send alone while its dispatch holds the send lock
  (`herdrup.send.<id>`); its open composer waits for that lock (the wait given up when it closes)
  and then shows the send by those rules, if it is still there. An older page's draft
  (localStorage `herdrup.prompt.<target>`) is never moved into a tab's draft: a composer shows it
  as one muted read-only line, "Older draft: …", with Copy (the whole text to the clipboard) and
  Dismiss (removes the key while it still holds the text shown; a newer text there is shown
  instead); it can't be sent. Every tab on the pane shows the same line, redrawn when another tab
  changes it. The desktop moves it into the record.
- The build is deterministic and writes `dist-web/manifest.json` (source commit, build command,
  SHA-256 of every file) for the relay's copy. No inline script and no `eval`: the relay sends
  `default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src 'self' wss://guest.herdrup.app wss://guest.herdrup.themartian.app; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
  and `web/index.html` repeats it as a meta policy (without `frame-ancestors`).
- The anonymous usage count is the desktop's (`src/web/usagePing.ts` follows `usage_ping.go`):
  once a UTC day, once the shell has drawn its first screen with Settings in reach (the shell's
  `firstRender`, `src/shellRendered.ts`; on the signed-in owner's page also once the account
  service has confirmed its session, so a stale owner handoff the service signs out never counts;
  never the welcome screen) and when its window regains focus, it POSTs
  `{"v":1,"install":…,"app":"web","version":…,"build":…}` to `/v1/ping` on its own origin (the
  relay serving it), without cookies, referrer or redirects, and only the relay's 204 counts;
  `version` and `build` are both the `package.json` version. The install ID is 16 random bytes
  from `crypto.getRandomValues` (base64url), kept with the date of the last accepted ping in
  localStorage `herdrup.usagePing`. A failed ping (refused, unreachable, or no answer within
  10 s) waits for the next focus; one tab's ping out keeps the others' from starting (Web Locks),
  and every change to the setting takes a cross-tab state lock, so Off saved in any tab wins. The
  switch is Settings › About's “Share anonymous usage count” and follows other tabs'
  changes, also those that come while it is saving; off ends this page's ping in flight and
  deletes the ID, on (from off) makes a new one. Only the release build pings:
  `vite.web.config.ts` defines `__HERDRUP_USAGE_PING__` true for `vite build`
  (`bun run build:guest-web`, the build the guest relay's vendor workflow copies) and false for
  the dev server, and bun test runs without it; even that build pings only when served from an
  origin in `internal/webrelay/relays.json`, so a local copy of the bundle (the relay's tests, a
  reference run) sends nothing.
- `bun run dev:guest-web` serves it on port 24750. `test/webDeskLive.test.ts` runs it against
  `cmd/fakeherdr -interactions -guest-relay 127.0.0.1:0`.

## Layout

| Path | What |
|---|---|
| `app/main.go`, `app/desk.go` | the window and the `Desk` service the page calls (connect, board, state) |
| `app/tray.go`, `app/presence.go`, `app/trayicon/` | the tray icon and menu, needs-you notifications and the menu bar |
| `app/symbols*.go`, `third_party/phosphor` | the `Symbols` service: SF Symbols on macOS, Phosphor stand-ins elsewhere |
| `internal/bridge` | SSH, host key pinning, `api-bridge --multi`, streams and duplex channels |
| `internal/herdrapi`, `cmd/herdr-api-gen` | herdr's API types, generated from its pinned schema, and the method table |
| `internal/engine`, `cmd/herdrup-cli` | the typed herdr client (capability gating, event stream, pane stream, gram upload, saved machines and federation peers) and its CLI |
| `internal/herdr` | the iOS board grouping |
| `internal/live` | keeps a board current from events |
| `internal/fakeherdr`, `cmd/fakeherdr` | a canned herdr over SSH, for tests, the CI window smoke, parity (`-mode populated\|empty\|loading`), saved machines (`-machines`), a Gram inbox (`-grams sample` or a fixture file; `internal/fakeherdr/gram.go` answers every owner `gram.*` method as herdr does) and CLI write smoke; `-agents <file>` serves that agent list and re-reads it whenever it changes, telling the app over its event stream, so editing an agent's `agent_status` moves it live |
| `refshot*.go`, `cmd/refdiff` | parity with herdrup's iPad references: capture a reference state, compare it pixel by pixel |
| `internal/design`, `cmd/herdrup-sync` | design tokens: sync from herdrup, generate CSS and Go, drift checks |
| `src/` | the page (TypeScript); `src/mygo.ts` is generated by `bun run generate` |

`fakeherdr -accounts` enables an isolated Accounts fixture for native-window smoke.
It never runs auth commands or contacts providers. The code `native-smoke-code`
changes only its in-memory email; `phrase-only` prints success wording without
changing identity, for checking that the app does not falsely confirm sign-in.

## CI

Every push runs the Go and TypeScript checks and cross-builds macOS, Windows and Linux on Ubuntu,
except a push to `main` whose exact tree already passed (usually on its pull request): that runs only
the macOS window smoke. The
window smoke job builds the app with a test hook (`-X main.smoke=1`, never in releases), opens the real
window against `cmd/fakeherdr` on Linux and Windows, and on macOS on `main`, on demand and on pull
requests labelled `macos-smoke` (GitHub's hosted Macs are shared with herdrup's iOS CI), and uploads a
screenshot of each. The parity check below also runs on GitHub's hosted macOS, whose version the pixel
match was made on.
Smoke builds capture early script/resource errors and unhandled promise rejections
before the frontend module starts. Startup errors fail the window smoke even when
the expected rows eventually appear. Diagnostics include script URLs, document
readiness and page text; release builds omit the hook. Connection events retain
their data during startup, but rendering waits for the view dependencies to be
initialized. This drawing barrier is separate from notification-activation readiness.
The existing Linux and Windows smoke jobs also compile the pinned offline speech
helper and package its model and licences. That checks the platform toolchain and
bundle contents; the board screenshot is not microphone or dictation acceptance.

The current pin is Swift merge `edb64db55a8e73a1a2a80c307210873b3ffca459` (#594).
The reference manifests retain each screenshot's producing head; that delivery
commit is not a claim that the desktop matches all 64 native reference images.

The parity workflow (`.github/workflows/parity.yml`, on demand and on `feat/parity-*` branches) checks
the board, Gram, Settings and detail against all 64 accepted iPad screenshots under
`design/reference/{agent-list,gram,settings,detail}` at the pinned `REFERENCES`, checked against their manifest hashes. On macOS it opens
the smoke build once per reference state and size, with `HERDRUP_REF_STATE`, `HERDRUP_REF_SIZE` (the
page area in points: the reference minus its 32 pt status bar) and `HERDRUP_REF_SCALE=2`, which makes
the web view render at 2 pixels per point although the runner's display is 1x. The page signals a drawn
state through `window.herdrupRef`. `cmd/refdiff` then compares each capture with its reference below
the status bar. Board comparisons exclude the rectangles in `cmd/refdiff/masks`: the tab bar's Liquid Glass capsule and
iPadOS's resize corner in every state, and, for `loading` only (a rect's `states`, passed as `-state`),
the detail column's glyph field, which herdrup's capture froze before its first picture.
Capture processes use `-AppleShowScrollBars WhenScrolling` to match the iPad's
overlay scroll indicators. The hosted runner's default reserves 17 pt inside
scroll views; that is not part of the native reference viewport. This argument
does not change the runner's global preference or normal desktop launches.

After each scenario, capture follows the native stability contract: three
byte-identical PNGs half a second apart, within 30 seconds. An unsettled surface
fails and keeps its last frame for inspection; no motion is masked to pass.
Gram composer captures also wait for on-screen image previews to decode before
attaching: a preview decoding after the composer grows shifts the feed by the card's
16 pt placeholder difference, which made that capture alternate between two results.
Native Linux checks covered a delayed Gram read acknowledgement and a deliberately
changing window, plus board, Terminal, Settings and attachment-composer captures.

The accepted manifest now drives all 24 board captures, including folders,
avatars, sessions, federation and both needs-you states. `fakeherdr -responses`
serves the manifest-verified native response fixtures over SSH; its session and
avatar replies use the same production client paths as a real host. Reference
runs pin wall time to the manifest's `2026-10-28T09:41:00Z`, leaving timers live.
Each smoke/reference run uses a fresh asset origin as well as a fresh Go data
directory, so one capture cannot leave sidebar, composer or other web preferences
in the next capture or the user's regular application.

The Gram manifest adds 22 captures: latest, image, folded report, code, Saved,
search results/no matches, addressed/ambiguous attachments, empty and loading.
The fixture adapter seeds the real stateful Gram daemon store, including read
transitions, decoded files and uploads. The reference file chooser supplies only
the native fixture's verified bytes; paperclip staging and upload remain real.
Before composing, the driver waits for fonts, initial rendering and a visible
latest-message row, matching the native driver's hittable-message precondition.
Native Linux addressed and ambiguous attachment scenarios pass; the addressed
scenario retains its transcript scroll position while the composer grows.
Saved capture setup uses the production local-save action after opening the inbox;
it is not native context-menu acceptance. Visible image previews must finish
decoding before capture. Older-content captures use the native driver's 160 pt
scroll steps only while the complete target is obscured; already-visible images
stay at the latest-message position. Gram's ground extends beneath the home
inset without changing the feed or expanded writer's available height.
Gram comparisons use no masks.

Eight Settings captures cover the Machines index, all six saved federation
profiles plus the unsaved guest peer, empty federation, and inline About.
The Linux capture driver exercises both independent scroll containers and checks
the agent-derived totals (5 machines, 5 agents, 1 offline), not profile counts.
Federation status uses the native 26 pt outlined Wi-Fi-off badge for offline
peers and 8 pt dots for reachable/degraded peers, with accessible status labels.
The offline symbol uses SF Symbols on macOS and the existing Phosphor fallback
elsewhere; connection-summary dots remain separate.
Before choosing a Settings scroll boundary, the driver waits for fonts and the
update live region's initial load to finish. Machine-status rows can arrive
before the update card changes the page height; the live region reports
`aria-busy` until that scope's first read settles, even when unsupported or failed.
Settings comparisons also use no masks. Reference host naming is connection
metadata; the renderer still receives the real SSH fixture's machine statuses.

Ten detail captures cover Chat, Terminal, the collapsed/expanded inline writer,
and saved-host selection. `fakeherdr` ports the pinned native mock transcript and
terminal reset onto the real SSH transport. Source checksums are verified from
the detail manifest; these are synthetic inputs, not a live agent session.
The Chat scenario also opens, closes and reopens the agent, checking that its
rounded sidebar selection clears on Back and returns on reopening.
It also checks the latest reply's Geist font and semibold emphasis; browser-default
serif/sans fallbacks are not the native Chat typography.
Writer captures wait for the pasted draft's layout before activating the handle,
then check the same textarea, retained draft and unclipped expanded card.
Extra writer lines overlay the conversation and terminal, reserving only the
resting composer height. Captures check unchanged viewport heights during typing,
expansion and mode switching, retained drafts, and the floating key row's hit target.
Terminal uses the native horizontal-only 8 pt inset; the mode switch's stroke
does not increase its 32 pt height. Chat and Gram share 40 pt action circles
inside 44 pt targets, including the microphone while its icon changes.
The terminal's 16 ANSI colors, theme-derived 240 indexed colors and caret come
from `third_party/herdrup/terminal-theme.json`, with source hashes in the adjacent
provenance file. The parity workflow compiles `cmd/terminal-palette/main.swift`
with the reference pin's SwiftTerm `Colors.swift`, executes the native algorithm,
and compares its output byte-for-byte with the bundled palette.
Chat's composer, plan and question outlines are inset strokes, not extra layout
space. Plan rows use the font's natural line height; the transcript ends with its
12 pt padding rather than an additional last-row margin.
Replies use Swift's 8 pt block and 6 pt list-item gaps, with added leading only
between text lines. Historical plan rows retain their spacing while the current
plan appears once at the end. Question options show at most two lines.
Plan disclosures and status marks use SF Symbols on macOS, with licensed
Phosphor 2.1.1 substitutes elsewhere. Completed marks use `ChatStyle.ok` from
the pinned Swift source, not the different shared agent-state green. Plan headings,
phases, rows and the remaining-item count all follow Chat's text-size setting.
Host selection seeds only saved metadata before page startup and does not connect.
Its saved-host column uses Swift's system-font roles and application text scale,
with the native 22 pt outer inset and 60 pt minimum machine rows. It no longer
inherits the old connection form's additional 24 pt top margin. The ground
continues below the home inset. Pairing-code scanning and guest invitation acceptance
are implemented. Their device/platform limits above still prevent full onboarding acceptance.
Detail comparisons use no masks; captures do not claim native sidebar or layout parity.

refdiff counts pixels over the tolerance, and it also looks for displaced content: in 24 pt tiles it
tries moving the capture by up to 24 device pixels, and reports a tile (in the summary and the report's
`shifted`) when a move fits it much better than leaving it in place. Anti-aliasing and glyph-shape
differences change pixels in place and no move removes them; something drawn off is fitted almost
exactly by moving it back. Any displaced tile fails the comparison. The workflow uploads the captures,
diff pictures (red: over the tolerance; blue: masked; magenta: size mismatch), the reports and a
summary table. The thresholds remain `PARITY_TOL` (2) and
`PARITY_MAX_OVER_PCT` (0.15 %): the earlier 12-image baseline left at most 0.13 %
anti-aliasing differences. The full comparison at desktop `aa8828b` captured all
64 states but failed all 64 unchanged pixel/displacement gates (run `41168371428`).
Capture coverage is not visual parity. The five detail scenarios also ran in the
Linux native webview. The selected-row fix failed its native smoke
against the old frontend and passed after rebuilding, including Back/reopen.
No threshold or existing mask was relaxed.

## Releases

`.github/workflows/release.yml` builds the installers with `mygo build`: the universal macOS disk image
on GitHub's hosted macOS (its only macOS job), the Windows installer (NSIS), and the Linux Debian
package, archive and `install.sh` for x64 on Ubuntu and for arm64 (Raspberry Pi) on GitHub's Arm
Ubuntu runner, each with its offline speech engine. It then checks each on its OS: the macOS job
mounts the disk image, checks the app's architectures and signature and runs it; a Windows job installs
silently (`/S`), runs the app and uninstalls it; for each Linux architecture a fresh Ubuntu 24.04
container installs the Debian package with apt, runs the app under Xvfb, and installs and uninstalls
with `install.sh` as a user. A last job writes `SHA256SUMS` of all the files.

To release, set `version` in `package.json`, commit, and push the tag `v<version>` (the workflow fails
on a tag that does not match). The files and `SHA256SUMS` go on the tag's GitHub release, published
as soon as every check passes. A stable tag (`vX.Y.Z`) is marked the latest release; a preview tag
(any `-` in it, such as `v0.1.1-preview.1`) is published as a prerelease, not the latest, so the
guest invite page's Get HerdrUp for desktop, which opens `releases/latest`, always gets the newest
stable release, and installed apps take previews only with Get previews on. Run on demand
(`gh workflow run release.yml --ref <branch>`), the workflow builds and checks the same files and
keeps them as artifacts of the run, with no release. With [signed app updates](#signing-app-updates),
each platform's update archive, deltas and `update-<platform>.json` go on the release too. Every
release also carries `v0.1.2-preview.27`'s `update-linux-<arch>.json` manifests unchanged (fetched
in the `checksums` job so `SHA256SUMS` has one writer and on-demand runs cover the step) so older
GTK 3 installs still reach the bridge; the `v0.1.2-preview.27` release must not be deleted.

### Signing app updates

Installed apps update themselves only from releases signed with the update key (mygo's
[auto-updates](https://github.com/egoist/mygo/blob/main/docs/updates.md)). Until the key exists,
builds have no updates and Settings says "This build can't update itself."; releases are as before.
To turn updates on, on the owner's Mac:

```sh
bun x mygo keygen -o ~/herdrup-update-keys   # writes mygo-update.key (secret) and mygo-update.pub
gh secret set MYGO_UPDATER_PRIVATE_KEY --repo jerryfane/herdrup-desktop < ~/herdrup-update-keys/mygo-update.key
```

Keep `mygo-update.key` out of the repository, in a password manager: installed apps accept only
updates signed with it, so losing it strands them. Then commit the public key, this one line of
`mygo.config.ts`, with the contents of `mygo-update.pub` in place of `""`:

```ts
const updatePublicKey = process.env.HERDRUP_UPDATE_PUBLIC_KEY ?? "";
```

The release workflow passes the secret to `mygo build`, which signs each platform's archive
(`herdrup-<version>-<platform>.tar.gz`, now also for macOS and Windows), writes delta updates from
the last two published releases (`deltas: 2` in `mygo.config.ts`), and writes the manifest
`update-<platform>.json`, which the
workflow attaches to the release with the installers. Apps read the manifests of the latest release,
or with Get previews on of the release of the highest version, previews included, through the
GitHub API. Without the secret a build with the key
still succeeds (mygo warns that it signs nothing), but its release has no manifests for apps to
update to. Release notes in the app come from a `## <version>` section of `CHANGELOG.md` when that
file exists (it must then have one for every released version); without it the app links to the
GitHub release. `HERDRUP_UPDATE_PUBLIC_KEY` overrides the key for local test builds.
MyGo v1.0.0-beta.15 replaced its quadratic `qsufsort` bsdiff with a linear hash-index bsdiff
(guarded by `app/bsdiff_regression_test.go`), keeping the delta wire format unchanged so
already-installed apps apply the deltas directly. `release.yml` builds the patched `mygo` CLI via
`third_party/mygo/build-cli.ts`, which applies `third_party/mygo/delta-prerelease-bases.patch` so
`mygo build` generates deltas against both the latest stable release and the highest-version
prerelease (within `deltas: 2`) instead of only GitHub's latest non-prerelease.

### Signing macOS builds

macOS builds are signed ad hoc for now. Developer ID signing and notarization are wired but off: the
step "Import the Developer ID certificate and notary credentials" runs only when the repository
variable `MACOS_SIGNING_IDENTITY` is set. To turn them on, add (see mygo's
[GitHub Actions](https://github.com/egoist/mygo/blob/main/docs/github-actions.md#signing-and-notarizing-macos-apps)
guide):

```sh
gh variable set MACOS_SIGNING_IDENTITY --body "Developer ID Application: <name> (<TEAMID>)"
base64 -i certificate.p12 | gh secret set MACOS_CERTIFICATE
gh secret set MACOS_CERTIFICATE_PASSWORD   # the password of the .p12
gh secret set APPLE_ID
gh secret set APPLE_TEAM_ID
gh secret set APPLE_APP_PASSWORD           # an app-specific password of the Apple ID
```

The step imports the certificate into a keychain of the job, stores the notary credentials there as
the profile `notary`, and sets `HERDRUP_SIGNING_IDENTITY` and `HERDRUP_NOTARY_KEYCHAIN`, which
`mygo.config.ts` turns into `macos.signingIdentity` and `macos.notarize`: `mygo build` then signs
with the hardened runtime, notarizes the disk image and staples it. Locally, `HERDRUP_SIGNING_IDENTITY`
alone signs; `HERDRUP_NOTARY_KEYCHAIN` set to the keychain holding a `notary` profile also notarizes.

A signed `mygo build` also embeds the Developer ID provisioning profile
`resources/herdrup-desktop.provisionprofile` (app id `FXQ5Z9HHY6.com.jerryfane.herdrup-desktop`) and
signs with `resources/app.signed.entitlements.plist`: the plain entitlements plus the application and
team identifiers and `keychain-access-groups`, which include the iPhone app's group
`FXQ5Z9HHY6.com.jerryfane.herdr`. That lets the Mac share the iPhone's iCloud Keychain item of the
OpenRouter key (service `dev.herdr.voice`, account `openrouter-api-key`; Settings › Voice says
"iCloud Keychain"). Those entitlements are restricted: without the profile macOS refuses to launch
the app, so ad hoc builds and `mygo dev` keep `resources/app.entitlements.plist`, and their key stays
in the computer's keychain ("Keychain"), as it does on Linux and Windows. A signed app whose item
can't be used (`errSecMissingEntitlement`) falls back to that keychain too, without an error.

The release step "Check the disk image" mounts the image once and checks its app
(`codesign --verify --deep --strict --verbose=2`, both architectures, and that it starts). With signing
on, it also fails the build unless, for that app and its `Contents/Resources/herdrup-speech`:

- `codesign -d --verbose=2` shows the hardened runtime (`flags=…(runtime)`) and a secure timestamp
  (`Timestamp=`) on both;
- `com.apple.security.device.audio-input` is boolean `true` in the entitlements of both
  (`codesign -d --entitlements :-`, converted with `plutil -convert json` and checked with `jq`, so a
  string `"true"` fails): the helper records the microphone, and macOS checks the entitlement of the
  app, its responsible process, too (`NSMicrophoneUsageDescription` is the text it asks with);
- the app has `Contents/embedded.provisionprofile` and its entitlements' `keychain-access-groups`
  hold `FXQ5Z9HHY6.com.jerryfane.herdr` (a profile macOS refuses stops the app, which the start
  check catches);
- `spctl -a -vv -t exec` on the app and `spctl -a -vv -t open --context context:primary-signature`
  on the disk image say `source=Notarized Developer ID`;
- `xcrun stapler validate` accepts, each on its own, the disk image, the app mygo built and stapled
  (`build/darwin-universal/herdrup.app`, which must be the only app there and have the name of the
  image's app) and, with signed updates, the app in each update archive
  (`build/darwin-universal/*.tar.gz`), which must be that bundle as the archive's only root entry,
  as the updater requires. The app inside the image stays unstapled (mygo staples the image, not
  its copy of the app), so its staple is not checked.

## License

Apache-2.0
