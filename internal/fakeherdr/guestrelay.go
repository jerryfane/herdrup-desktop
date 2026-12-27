package fakeherdr

import (
	"bytes"
	"cmp"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/flynn/noise"
)

// GuestRelay is a herdr guest relay and the host's guest gate in one, for
// exercising a HerdrUp guest without a real relay, grant or host. It serves
// the relay's guest socket (`/v1/guest/<host id>`, Noise IK with the host's
// key), redeems the one invitation InviteLink prints, and answers each
// authenticated request the way herdr's gate does
// (jerryfane/herdr src/api/server/guest_gate.rs at d78b91c, herdr #352):
// only the granted agent, forwarded to Handle (the owner's API), and
// guest_forbidden for everything else.
//
// A guest answers the agent's questions as the owner can: agent.answer, and
// menu keys through pane.send_keys while the agent waits on a menu.
// OwnerOnlyAnswers makes it a host older than that, which refuses both and
// withholds pending_ask.answerable from the guest.
type GuestRelay struct {
	// Handle answers the requests the gate forwards, as the owner's herdr.
	Handle func(method string, params json.RawMessage) (any, *APIError)
	// Streams answers streaming methods on the granted pane (pane.stream).
	Streams map[string]StreamFunc
	// Grant is the shared agent: its terminal id and name.
	TerminalID, AgentName string
	// FolderID and FolderName turn the grant into a dynamic folder share.
	FolderID, FolderName string
	// Who shares it, from where, with whom.
	OwnerName, MachineLabel, GuestName string
	// OwnerOnlyAnswers is a herdr older than guest answers.
	OwnerOnlyAnswers bool
	// WebOrigins are page origins (host[:port] patterns) whose WebSockets the
	// relay accepts besides its own: the web guest served from another local
	// port. The real relay serves /web/ from its own origin.
	WebOrigins []string
	// NoGuestRunning is a host older than guest_running, which leaves it out
	// of the agents it lists.
	NoGuestRunning bool
	// Gram is the share-gram switch: features.gram, and the gate serves the
	// guest Gram methods (gram.list's guest projection, gram.mark_read,
	// gram.post to the granted agent, uploads and file chunks).
	Gram bool
	// GuestTools advertises capabilities.guest_tools, fs_read_file,
	// pane_show_tool, agent_transcript_review, agent_transcript_ci, serves
	// fs.read_file from FsFiles, and allows gram.upload_chunk/discard/post
	// without Gram (matching herdr guest_gate.rs).
	GuestTools bool
	// FsFiles maps requested paths to file bytes for guest fs.read_file.
	FsFiles map[string][]byte
	// OnRequest hears every guest request's method as it arrives, refused
	// ones included.
	OnRequest func(method string)
	// OnParams hears every guest request's params as the guest sent them,
	// before the gate puts the granted pane in place of its target.
	OnParams func(method string, params json.RawMessage)
	// Now is the relay's clock for LimitConnects and Connects; nil is the
	// wall clock.
	Now func() time.Time
	// OnConnect hears each guest connect as it is admitted or refused. It
	// runs with the relay locked.
	OnConnect func(GuestConnect)
	// OnSessionEnd hears each admitted session end, with its connect's
	// index in Connects. It runs with the relay locked.
	OnSessionEnd func(index int, c GuestConnect)
	// MultiRequest is a herdr that serves requests in turn on one guest
	// session (jerryfane/herdr#356, guest_gate.rs serve_session) and says so
	// as features.multi_request; without it a session answers one request.
	MultiRequest bool
	// IdleLimit is how long a MultiRequest session waits for its next
	// request (herdr's SESSION_IDLE_TIMEOUT); 0 is herdr's 60 s.
	IdleLimit time.Duration
	// DropReply makes the gate serve a request and then end the session
	// without its reply, as a connection lost after herdr acted on it.
	DropReply func(method string) bool
	// Accounts is a herdr whose invitation says "acct":1 and which binds a
	// redemption whose hello carries a statement, as herdr#440 does
	// (src/guest/store.rs admit_in, admit_returning). CheckStatement
	// checks one, given the session's authenticated (Noise) device key,
	// against which herdr checks the statement's dev claim
	// (src/guest/account.rs verify): the account it names (sub) and its
	// exp, or herdr's refusal code. A bound share's hellos all need a
	// statement for its account; its sessions take
	// {"t":"account.refresh","account":<jws>} in band
	// (src/guest/link/session.rs), a refused one ending the session with
	// its code.
	Accounts       bool
	CheckStatement func(jws string, device []byte) (sub string, exp time.Time, code string)
	// AccountDeadline, when set, is a bound session's deadline for a
	// statement expiring at exp (the hello reply's deadline_unix); herdr's
	// is exp + 60 s (src/guest/mod.rs).
	AccountDeadline func(exp time.Time) time.Time

	hostID   string
	host     noise.DHKey
	inviteID string
	secret   string
	// issues is the guest id redeeming the invitation issues; empty is
	// fake-guest-1, or with Accounts accountGuest: 16 random bytes in
	// unpadded base64url, as herdr's (src/guest/store.rs), which a bound
	// share's shares item id needs.
	issues       string
	accountGuest string
	srv          *http.Server

	mu      sync.Mutex
	guestID string
	// guestKeys are the device keys the grant admits: the redeeming one,
	// and each one a bound share took in by its account's statement.
	guestKeys [][]byte
	calls     []GuestCall
	// holdReply, when set (HoldReply), runs before each hello's answer is
	// written.
	holdReply func()
	// connects are the guest's relay connects; past connectLimit in a minute
	// the relay refuses one with 429 rate_limited (LimitConnects).
	connects     []GuestConnect
	connectLimit int
	// ends ends each live session as herdr does on a revoke or its stop
	// (EndSessions), by connect index.
	ends map[int]context.CancelFunc
	// paused is the share paused (Pause).
	paused bool
	// commit is the granted agent's state_change_seq when a guest batch last
	// committed a menu choice; committed says one has.
	commit    uint64
	committed bool
	// account is the bound share's account (sub); empty for a plain share.
	account string
	// hellos and refreshes are the statements guests sent: each hello's
	// (empty when it had none) and each in-band refresh's.
	hellos    []string
	refreshes []string
}

// GuestConnect is one guest connect to the relay: one WebSocket and Noise
// handshake, which a guest opens for every request unless the host serves
// several on one (MultiRequest).
type GuestConnect struct {
	At time.Time
	// Refused is the relay's 429 rate_limited.
	Refused bool
	// Requests counts the request lines its session served.
	Requests int
	// Overlapped says the guest sent on the session while a request was
	// still being answered, which herdr reads as the guest leaving.
	Overlapped bool
	// End says why an admitted session ended, once it has: "guest" (the
	// guest closed it), "reply" (one request answered, no MultiRequest),
	// "idle", "guest_paused", "guest_revoked", "invalid_request", "stream",
	// "dropped" (DropReply), "ended" (EndSessions) or "handshake".
	End string
}

// GuestCall is one request a guest made: its method, its params as the gate
// forwarded them (nil when it was refused) and the refusal code, if any.
type GuestCall struct {
	Method  string
	Params  json.RawMessage
	Refusal string
}

// NewGuestRelay makes a relay with a fresh host key and one invitation.
func NewGuestRelay() (*GuestRelay, error) {
	host, err := noise.DH25519.GenerateKeypair(rand.Reader)
	if err != nil {
		return nil, err
	}
	random := func(n int) string {
		b := make([]byte, n)
		_, _ = rand.Read(b)
		return base64.RawURLEncoding.EncodeToString(b)
	}
	return &GuestRelay{host: host, hostID: random(16), inviteID: random(16), secret: random(32), accountGuest: random(16)}, nil
}

// Listen serves the relay on addr and returns its http:// base URL, which
// HerdrUp accepts for a loopback relay.
func (r *GuestRelay) Listen(addr string) (string, error) {
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return "", err
	}
	r.srv = &http.Server{Handler: http.HandlerFunc(r.serve), ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = r.srv.Serve(ln) }()
	return "http://" + ln.Addr().String(), nil
}

// Close stops the relay.
func (r *GuestRelay) Close() error {
	if r.srv == nil {
		return nil
	}
	return r.srv.Close()
}

// InviteLink is the invitation's app link (herdrup://guest-invite#…), v1 as
// herdr's guest.invite.create writes it.
func (r *GuestRelay) InviteLink(relay string, expires time.Time) string {
	fields := map[string]any{
		"v": 1, "relay": relay, "host_id": r.hostID,
		"host_pub":  base64.RawURLEncoding.EncodeToString(r.host.Public),
		"invite_id": r.inviteID, "secret": r.secret,
		"machine_label": r.MachineLabel, "owner_name": r.OwnerName,
		"guest_name": r.GuestName,
		"expires_unix": expires.Unix(),
	}
	if r.FolderID != "" {
		fields["folder_id"] = r.FolderID
		if r.FolderName != "" {
			fields["folder_name"] = r.FolderName
		}
	} else {
		fields["agent_name"] = r.AgentName
	}
	if r.Accounts {
		fields["acct"] = 1
	}
	payload, _ := json.Marshal(fields)
	return "herdrup://guest-invite#" + base64.RawURLEncoding.EncodeToString(payload)
}

// Calls returns every request a guest made, in order.
func (r *GuestRelay) Calls() []GuestCall {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.calls)
}

// HostID is the relay's host id, as statements name it (aud).
func (r *GuestRelay) HostID() string { return r.hostID }

// Hellos returns the statement each guest hello carried ("" for none), in
// order.
func (r *GuestRelay) Hellos() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.hellos)
}

// Refreshes returns the statements of the in-band refreshes, in order.
func (r *GuestRelay) Refreshes() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.refreshes)
}

// Bound is the account the share is bound to, "" for a plain share.
func (r *GuestRelay) Bound() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.account
}

// Devices counts the device keys the grant admits.
func (r *GuestRelay) Devices() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.guestKeys)
}

// HoldReply runs hold, with the relay unlocked, once herdr has answered each
// later hello (its admission done) and before the answer is written: a
// test holds the reply there. nil stops it.
func (r *GuestRelay) HoldReply(hold func()) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.holdReply = hold
}

// Connects returns every guest connect to the relay, refused ones included,
// in order.
func (r *GuestRelay) Connects() []GuestConnect {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.connects)
}

// LimitConnects makes the relay refuse a guest connect with 429 rate_limited
// once n connects (refused ones included) arrived in the minute before it,
// as the relay's GUEST_CONNECT_LIMIT does a network's; 0 lifts the limit.
func (r *GuestRelay) LimitConnects(n int) {
	r.mu.Lock()
	r.connectLimit = n
	r.mu.Unlock()
}

// admit records a guest connect and says whether the limit lets it through,
// and its index in Connects.
func (r *GuestRelay) admit() (int, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := time.Now()
	if r.Now != nil {
		now = r.Now()
	}
	recent := 0
	for _, earlier := range r.connects {
		if now.Sub(earlier.At) < time.Minute {
			recent++
		}
	}
	connect := GuestConnect{At: now, Refused: r.connectLimit > 0 && recent >= r.connectLimit}
	r.connects = append(r.connects, connect)
	if r.OnConnect != nil {
		r.OnConnect(connect)
	}
	return len(r.connects) - 1, !connect.Refused
}

// Revoke takes the grant from its guest, as the owner does: open sessions end
// and every later hello is refused as unknown.
func (r *GuestRelay) Revoke() {
	r.mu.Lock()
	r.guestKeys, r.account = nil, ""
	r.mu.Unlock()
	r.EndSessions()
}

// EndSessions ends every live guest session as herdr does when it stops or
// the guest is revoked while idle: the host closes it.
func (r *GuestRelay) EndSessions() {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, end := range r.ends {
		end()
	}
}

// session tracks the connect at index while its session lives: its requests
// and, when it is over, why it ended.
func (r *GuestRelay) session(index int, end context.CancelFunc) (served, overlapped func(), ended func(string)) {
	r.mu.Lock()
	if r.ends == nil {
		r.ends = map[int]context.CancelFunc{}
	}
	r.ends[index] = end
	r.mu.Unlock()
	served = func() {
		r.mu.Lock()
		r.connects[index].Requests++
		r.mu.Unlock()
	}
	overlapped = func() {
		r.mu.Lock()
		r.connects[index].Overlapped = true
		r.mu.Unlock()
	}
	ended = func(why string) {
		r.mu.Lock()
		delete(r.ends, index)
		r.connects[index].End = why
		if r.OnSessionEnd != nil {
			r.OnSessionEnd(index, r.connects[index])
		}
		r.mu.Unlock()
	}
	return served, overlapped, ended
}

func (r *GuestRelay) serve(w http.ResponseWriter, req *http.Request) {
	if req.URL.Path != "/v1/guest/"+r.hostID {
		http.NotFound(w, req)
		return
	}
	index, admitted := r.admit()
	if !admitted {
		w.Header().Set("X-Herdr-Guest-Error", "rate_limited")
		http.Error(w, `{"error":"rate_limited"}`, http.StatusTooManyRequests)
		return
	}
	end, stop := context.WithCancel(req.Context())
	defer stop()
	served, overlapped, ended := r.session(index, stop)
	why := "guest"
	defer func() { ended(why) }()
	socket, handshake, hello, ok := acceptGuest(w, req, r.hostID, r.host, r.WebOrigins)
	if !ok {
		return
	}
	defer socket.CloseNow()
	why = r.converse(req.Context(), end, socket, handshake, hello, served, overlapped)
}

// guestHello is a guest's handshake payload: the invitation it redeems, or
// the guest id it returns as.
type guestHello struct {
	InviteID string `json:"invite_id"`
	Secret   string `json:"secret"`
	GuestID  string `json:"guest_id"`
	// Account is the hello's statement (herdr src/guest/mod.rs:523-527).
	Account string `json:"account"`
}

// acceptGuest accepts a guest's WebSocket to the host hostID, keyed key, and
// reads the guest's first Noise IK message: its hello. ok is false when the
// socket failed, and is closed.
func acceptGuest(w http.ResponseWriter, req *http.Request, hostID string, key noise.DHKey, origins []string) (socket *websocket.Conn, handshake *noise.HandshakeState, hello guestHello, ok bool) {
	socket, err := websocket.Accept(w, req, &websocket.AcceptOptions{OriginPatterns: origins})
	if err != nil {
		return nil, nil, hello, false
	}
	socket.SetReadLimit(65535)
	handshake, err = noise.NewHandshakeState(noise.Config{
		CipherSuite: noise.NewCipherSuite(noise.DH25519, noise.CipherChaChaPoly, noise.HashSHA256),
		Pattern:     noise.HandshakeIK, Prologue: []byte("herdr-guest/1:" + hostID), StaticKeypair: key,
	})
	if err == nil {
		var message, plain []byte
		if _, message, err = socket.Read(req.Context()); err == nil {
			if plain, _, _, err = handshake.ReadMessage(nil, message); err == nil {
				_ = json.Unmarshal(plain, &hello)
				return socket, handshake, hello, true
			}
		}
	}
	socket.CloseNow()
	return nil, nil, hello, false
}

// converse answers the guest's hello and then serves its session's requests
// until it ends, and says why it ended (GuestConnect.End).
func (r *GuestRelay) converse(ctx, end context.Context, socket *websocket.Conn, handshake *noise.HandshakeState, hello guestHello, served, overlapped func()) string {
	reply, request, bound := r.hello(hello, handshake.PeerStatic())
	r.mu.Lock()
	hold := r.holdReply
	r.mu.Unlock()
	if hold != nil {
		hold()
	}
	answer, receive, send, err := handshake.WriteMessage(nil, reply)
	if err != nil || socket.Write(ctx, websocket.MessageBinary, answer) != nil {
		return "guest"
	}
	if !request {
		_ = socket.Close(websocket.StatusNormalClosure, "")
		return "handshake"
	}
	why := "guest"
	// The guest's frames, decrypted in order, until it leaves. A bound
	// session's in-band refresh is herdr's, never the API's.
	chunks := make(chan []byte)
	go func() {
		defer close(chunks)
		for {
			_, message, err := socket.Read(ctx)
			if err != nil {
				return
			}
			chunk, err := receive.Decrypt(nil, nil, message)
			if err != nil {
				return
			}
			if bound {
				if jws, ok := refreshStatement(chunk); ok {
					if code := r.refresh(jws, handshake.PeerStatic()); code != "" {
						_ = socket.Close(websocket.StatusNormalClosure, code)
						return
					}
					continue
				}
			}
			select {
			case chunks <- chunk:
			case <-ctx.Done():
				return
			}
		}
	}()
	var buffer []byte
	// A reply line goes out in Noise messages of at most 65535 bytes, as herdr's gate and
	// internal/guest/session.go write them (a Gram file chunk's line is larger).
	emit := func(out []byte) error {
		// A guest sends its next request only after the reply: a line, or a
		// frame waiting, before the reply goes out overlaps this request.
		select {
		case chunk, open := <-chunks:
			if open {
				buffer = append(buffer, chunk...)
			}
		default:
		}
		if len(buffer) > 0 {
			overlapped()
		}
		for line := append(out, '\n'); len(line) > 0; {
			n := min(len(line), 65535-16)
			sealed, err := send.Encrypt(nil, nil, line[:n])
			if err != nil {
				return err
			}
			if err := socket.Write(ctx, websocket.MessageBinary, sealed); err != nil {
				return err
			}
			line = line[n:]
		}
		return nil
	}
	idle := r.IdleLimit
	if idle == 0 {
		idle = 60 * time.Second
	}
	for {
		timer := time.NewTimer(idle)
		for bytes.IndexByte(buffer, '\n') < 0 && why == "guest" {
			select {
			case chunk, open := <-chunks:
				if !open {
					timer.Stop()
					return why
				}
				buffer = append(buffer, chunk...)
			case <-timer.C:
				why = "idle"
			case <-end.Done():
				why = "ended"
			}
		}
		timer.Stop()
		if why != "guest" {
			break
		}
		at := bytes.IndexByte(buffer, '\n')
		line := bytes.TrimSpace(buffer[:at])
		buffer = buffer[at+1:]
		served()
		if why = r.request(ctx, line, emit); why == "dropped" {
			return why
		}
		if why == "" && !r.MultiRequest {
			why = "reply"
		}
		if why != "" {
			break
		}
		why = "guest"
	}
	_ = socket.Close(websocket.StatusNormalClosure, "")
	return why
}

// claims says the hello is for this grant: its invitation, or its guest.
func (r *GuestRelay) claims(hello guestHello) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if hello.InviteID != "" {
		return hello.InviteID == r.inviteID
	}
	return hello.GuestID != "" && hello.GuestID == r.guestID
}

// hello answers the guest's handshake payload as herdr does
// (src/guest/store.rs admit_in, admit_returning): the invitation or grant
// is selected first, then the account's refusals apply. An invitation is
// redeemed once; a statement in its redemption binds the share to its
// account, and one refused (CheckStatement's code) leaves the invitation
// unused. A returning guest's grant is selected by its id and either a
// device key the grant holds or, for a bound share, a verified statement
// of its account, which takes the new device in; every hello for a bound
// share then needs a statement for that account (account_required, the
// statement's own refusal, account_mismatch). request says a request line
// follows (a returning guest's), and bound that the session is an
// account-bound one's. Without Accounts a statement is ignored, as by a
// herdr older than accounts.
func (r *GuestRelay) hello(hello guestHello, key []byte) (reply []byte, request, bound bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.hellos = append(r.hellos, hello.Account)
	refuse := func(code string) ([]byte, bool, bool) {
		b, _ := json.Marshal(map[string]any{"ok": false, "error": code})
		return b, false, false
	}
	var sub, refused string
	var exp time.Time
	if r.Accounts && hello.Account != "" {
		sub, exp, refused = r.CheckStatement(hello.Account, key)
		if refused != "" {
			sub = ""
		}
	}
	if hello.InviteID != "" {
		switch {
		case hello.InviteID != r.inviteID || hello.Secret != r.secret:
			return refuse("invite_invalid")
		case r.guestID != "":
			return refuse("invite_used")
		case refused != "":
			return refuse(refused)
		}
		issued := cmp.Or(r.issues, "fake-guest-1")
		if r.issues == "" && r.Accounts {
			issued = r.accountGuest
		}
		r.guestID, r.guestKeys, r.account = issued, [][]byte{slices.Clone(key)}, sub
	} else {
		held := slices.ContainsFunc(r.guestKeys, func(k []byte) bool { return bytes.Equal(k, key) })
		if hello.GuestID == "" || hello.GuestID != r.guestID || !held && (r.account == "" || sub != r.account) {
			return refuse("unknown")
		}
		if r.account != "" {
			switch {
			case hello.Account == "":
				return refuse("account_required")
			case refused != "":
				return refuse(refused)
			case sub != r.account:
				return refuse("account_mismatch")
			}
			if !held {
				r.guestKeys = append(r.guestKeys, slices.Clone(key))
			}
		}
	}
	// An older herdr says nothing of multi_request.
	features := map[string]bool{"gram": r.Gram}
	if r.MultiRequest {
		features["multi_request"] = true
	}
	if r.FolderID != "" {
		features["folder"] = true
	}
	answer := map[string]any{
		"ok": true, "guest_id": r.guestID, "name": r.GuestName,
		"owner_name": r.OwnerName, "agent": map[string]string{"name": r.AgentName, "target": r.TerminalID},
		"features": features,
	}
	if r.FolderID != "" {
		answer["folder"] = map[string]any{"id": r.FolderID, "name": r.FolderName, "deleted": false}
	}
	// An older herdr's reply may name no machine.
	if r.MachineLabel != "" {
		answer["machine_label"] = r.MachineLabel
	}
	bound = r.account != ""
	if bound {
		deadline := exp.Add(60 * time.Second)
		if r.AccountDeadline != nil {
			deadline = r.AccountDeadline(exp)
		}
		answer["account"] = map[string]int64{"deadline_unix": deadline.Unix()}
	}
	b, _ := json.Marshal(answer)
	return b, hello.InviteID == "", bound
}

// refreshStatement is the statement in a bound session's in-band refresh,
// {"t":"account.refresh","account":"<jws>"} as one whole message (herdr
// src/guest/link/session.rs:24-42).
func refreshStatement(chunk []byte) (string, bool) {
	if len(chunk) == 0 || chunk[0] != '{' {
		return "", false
	}
	var refresh struct {
		T       string `json:"t"`
		Account string `json:"account"`
	}
	if json.Unmarshal(chunk, &refresh) != nil || refresh.T != "account.refresh" {
		return "", false
	}
	return refresh.Account, true
}

// refresh records a bound session's in-band statement and checks it: the
// code that ends the session, or "" when it holds.
func (r *GuestRelay) refresh(jws string, device []byte) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.refreshes = append(r.refreshes, jws)
	sub, _, code := r.CheckStatement(jws, device)
	if code == "" && sub != r.account {
		code = "account_mismatch"
	}
	return code
}

// request answers one guest request as herdr's guest gate (serve_request,
// guest_gate.rs:703-1060), for the methods a HerdrUp guest uses. ends says
// why the session ends after it, or is empty when the session may go on
// (serve_session in jerryfane/herdr#356): a guest_paused refusal, a line
// that is not a request, a stream, or DropReply's lost reply.
func (r *GuestRelay) request(ctx context.Context, line []byte, emit func([]byte) error) (ends string) {
	var req struct {
		ID     string          `json:"id"`
		Method string          `json:"method"`
		Params json.RawMessage `json:"params"`
	}
	if err := json.Unmarshal(line, &req); err != nil {
		b, _ := json.Marshal(map[string]any{"id": "", "error": APIError{Code: "invalid_request", Message: "invalid request: " + err.Error()}})
		_ = emit(b)
		return "invalid_request"
	}
	if r.OnRequest != nil {
		r.OnRequest(req.Method)
	}
	if r.OnParams != nil {
		r.OnParams(req.Method, req.Params)
	}
	if len(req.Params) == 0 {
		req.Params = json.RawMessage("{}")
	}
	var p struct {
		Target   string   `json:"target"`
		PaneID   string   `json:"pane_id"`
		Subagent *string  `json:"subagent"`
		Text     string   `json:"text"`
		Message  *string  `json:"message"`
		Keys     []string `json:"keys"`
	}
	_ = json.Unmarshal(req.Params, &p)
	write := func(value any, apiErr *APIError) {
		if r.DropReply != nil && r.DropReply(req.Method) {
			ends = "dropped"
			return
		}
		out := map[string]any{"id": req.ID, "result": value}
		if apiErr != nil {
			out = map[string]any{"id": req.ID, "error": apiErr}
		}
		b, _ := json.Marshal(out)
		_ = emit(b)
	}
	refuse := func(code string) {
		r.record(GuestCall{Method: req.Method, Refusal: code})
		write(nil, &APIError{Code: code, Message: "guests can't do that"})
		if code == "guest_paused" && ends == "" {
			ends = code
		}
	}
	// forward sends the request on to the owner's herdr with the granted
	// pane in place of the guest's name for it.
	forward := func(params map[string]any) (map[string]any, *APIError) {
		raw, _ := json.Marshal(params)
		r.record(GuestCall{Method: req.Method, Params: raw})
		value, apiErr := r.Handle(req.Method, raw)
		if apiErr != nil {
			return nil, apiErr
		}
		b, _ := json.Marshal(value)
		var result map[string]any
		_ = json.Unmarshal(b, &result)
		return result, nil
	}
	params := func() map[string]any {
		var m map[string]any
		_ = json.Unmarshal(req.Params, &m)
		if m == nil {
			m = map[string]any{}
		}
		return m
	}
	r.mu.Lock()
	paused, gram, guestTools, fsFiles, terminalID, agentName := r.paused, r.Gram, r.GuestTools, r.FsFiles, r.TerminalID, r.AgentName
	r.mu.Unlock()
	agent, found := r.granted(terminalID)
	live := found && !paused
	pane, _ := agent["pane_id"].(string)
	names := func(target string) bool {
		return target == terminalID || target == agentName || (live && target == pane)
	}
	switch req.Method {
	case "fs.read_file":
		if !guestTools {
			refuse("guest_forbidden")
			return
		}
		if paused {
			refuse("guest_paused")
			return
		}
		m := params()
		reqPath, _ := m["path"].(string)
		data, ok := fsFiles[reqPath]
		if !ok {
			write(nil, &APIError{Code: "not_found", Message: "file not found"})
			return
		}
		name := reqPath
		if slash := strings.LastIndex(name, "/"); slash >= 0 {
			name = name[slash+1:]
		}
		write(map[string]any{
			"type":        "file_read",
			"path":        reqPath,
			"name":        name,
			"size":        len(data),
			"data_base64": base64.StdEncoding.EncodeToString(data),
		}, nil)
	case "gram.list", "gram.mark_read", "gram.post", "gram.upload_chunk", "gram.upload.discard", "gram.get_file_chunk":
		uploadOrPost := req.Method == "gram.post" || req.Method == "gram.upload_chunk" || req.Method == "gram.upload.discard"
		if !gram && !(guestTools && uploadOrPost) {
			refuse("guest_forbidden")
			return
		}
		if paused {
			refuse("guest_paused")
			return
		}
		m := params()
		switch req.Method {
		case "gram.list":
			limit, _ := m["limit"].(float64)
			if limit < 1 || limit > 500 {
				write(nil, &APIError{Code: "invalid_params", Message: "limit must be 1 to 500"})
				return
			}
			m = map[string]any{"limit": limit, "before_id": m["before_id"]}
		case "gram.mark_read":
			m = map[string]any{"ids": m["ids"]}
		case "gram.post":
			m["to"] = agentName
		}
		result, apiErr := forward(m)
		if apiErr != nil || req.Method != "gram.list" {
			write(result, apiErr)
			return
		}
		// The guest projection: no owner read mark, claim or recipient.
		listed, _ := result["messages"].([]any)
		messages := make([]any, 0, len(listed))
		for _, v := range listed {
			o, _ := v.(map[string]any)
			read, _ := o["read_by_owner"].(bool)
			if o["direction"] != "agent_to_owner" {
				read = true
			}
			g := map[string]any{"id": o["id"], "direction": o["direction"], "from": o["from"], "text": o["text"], "created_unix_ms": o["created_unix_ms"], "read": read}
			for _, k := range []string{"file", "expired_file"} {
				if o[k] != nil {
					g[k] = o[k]
				}
			}
			messages = append(messages, g)
		}
		write(map[string]any{"messages": messages, "has_more": result["has_more"] == true}, nil)
	case "ping":
		// project_pong (guest_gate.rs:421-435): only what the gate serves.
		caps := map[string]bool{"agent_transcript": true, "agent_avatar": true, "agent_topics": true, "agent_transcript_topic": true, "agent_topic_suggestions": true}
		if guestTools {
			caps["guest_tools"] = true
			caps["fs_read_file"] = true
			caps["pane_show_tool"] = true
			caps["agent_transcript_review"] = true
			caps["agent_transcript_ci"] = true
		}
		write(map[string]any{"type": "pong", "version": "fake", "protocol": 22, "capabilities": caps}, nil)
	case "agent.list":
		agents := []any{}
		if live {
			agents = append(agents, r.guestView(agent))
		} else if found {
			// paused_view (guest_gate.rs:308-320): the grant alone, not running.
			agents = append(agents, map[string]any{"terminal_id": terminalID, "pane_id": agent["pane_id"], "name": agentName,
				"agent": agent["agent"], "display_agent": nil, "agent_status": "unknown", "guest_running": false})
		}
		write(map[string]any{"type": "agent_list", "agents": agents}, nil)
	case "agent.get":
		if !names(p.Target) {
			refuse("guest_forbidden")
		} else if !live {
			refuse("guest_paused")
		} else {
			write(map[string]any{"type": "agent_info", "agent": r.guestView(agent)}, nil)
		}
	case "agent.transcript":
		if p.Subagent != nil || !names(p.Target) {
			refuse("guest_forbidden")
			return
		}
		if !live {
			refuse("guest_paused")
			return
		}
		m := params()
		m["target"] = pane
		page, apiErr := forward(m)
		if apiErr == nil {
			projectTranscript(page, r.OwnerOnlyAnswers)
		}
		write(page, apiErr)
	case "agent.prompt":
		if !names(p.Target) {
			refuse("guest_forbidden")
			return
		}
		if !live {
			refuse("guest_paused")
			return
		}
		m := params()
		m["target"], m["text"] = pane, r.GuestName+" (via HerdrUp): "+p.Text
		write(forward(m))
	case "agent.topics.list", "agent.topics.new", "agent.topics.send", "agent.topics.close", "agent.topics.reopen", "agent.topics.rename",
		"agent.topics.accept_suggestion", "agent.topics.dismiss_suggestion", "agent.topics.organise":
		// guest_gate.rs (herdr #475, #490): the granted agent's topics, with the
		// owner's access; a message is capped and labelled as a prompt is, and
		// omp records a suggestion's Start, Not now or Organise as by the guest.
		if p.Message != nil && len(*p.Message) > 32*1024 {
			write(nil, &APIError{Code: "invalid_params", Message: "guest messages are limited to 32 KiB"})
			return
		}
		if !names(p.Target) {
			refuse("guest_forbidden")
			return
		}
		if !live {
			refuse("guest_paused")
			return
		}
		m := params()
		m["target"] = pane
		if p.Message != nil {
			m["message"] = r.GuestName + " (via HerdrUp): " + *p.Message
		}
		if strings.Contains(req.Method, "suggestion") || req.Method == "agent.topics.organise" {
			m["acting_guest"] = r.GuestName
		}
		write(forward(m))
	case "agent.answer", "agent.answer_form", "agent.dismiss_ask":
		// guest_gate.rs:972-991; refused before herdr #352. agent.answer_form
		// and agent.dismiss_ask (herdr #484) follow agent.answer's rules.
		if r.OwnerOnlyAnswers || !names(p.Target) {
			refuse("guest_forbidden")
			return
		}
		if !live {
			refuse("guest_paused")
			return
		}
		m := params()
		m["target"] = pane
		result, apiErr := forward(m)
		if apiErr == nil && req.Method == "agent.answer" {
			result = map[string]any{"type": "agent_answer", "status": result["status"]}
		}
		write(result, apiErr)
	case "pane.send_keys":
		// guest_gate.rs:992-1038; refused before herdr #352.
		keys, ok := GuestMenuBatch(p.Keys)
		if r.OwnerOnlyAnswers || !ok || !names(p.PaneID) {
			refuse("guest_forbidden")
			return
		}
		if !live {
			refuse("guest_paused")
			return
		}
		seq, _ := agent["state_change_seq"].(float64)
		r.mu.Lock()
		stale := r.committed && uint64(seq) <= r.commit
		if stale || !awaitsMenuInput(agent) {
			r.mu.Unlock()
			refuse("guest_forbidden")
			return
		}
		r.committed = false
		if CommitsMenu(keys[len(keys)-1]) {
			r.commit, r.committed = uint64(seq), true
		}
		r.mu.Unlock()
		result, apiErr := forward(map[string]any{"pane_id": pane, "keys": keys})
		if apiErr == nil {
			result = map[string]any{"type": "ok"}
		}
		write(result, apiErr)
	default:
		stream, ok := r.Streams[req.Method]
		if !ok || !names(p.PaneID) {
			refuse("guest_forbidden")
			return
		}
		if !live {
			refuse("guest_paused")
			return
		}
		m := params()
		m["pane_id"] = pane
		raw, _ := json.Marshal(m)
		r.record(GuestCall{Method: req.Method, Params: raw})
		stream(ctx, req.ID, raw, emit)
		ends = "stream"
	}
	return ends
}

func (r *GuestRelay) record(call GuestCall) {
	r.mu.Lock()
	r.calls = append(r.calls, call)
	r.mu.Unlock()
}

// granted finds the shared agent in the owner's agent.list for terminalID;
// found is false when it is gone.
func (r *GuestRelay) granted(terminalID string) (map[string]any, bool) {
	value, apiErr := r.Handle("agent.list", json.RawMessage("{}"))
	if apiErr != nil {
		return nil, false
	}
	b, _ := json.Marshal(value)
	var list struct {
		Agents []map[string]any `json:"agents"`
	}
	_ = json.Unmarshal(b, &list)
	for _, agent := range list.Agents {
		if agent["terminal_id"] == terminalID {
			return agent, true
		}
	}
	return nil, false
}

// Pause pauses the share as herdr does when the agent leaves its pane's
// foreground (GrantState::Paused, guest_gate.rs:254): agent.list shows it
// with guest_running false, and the agent's methods refuse guest_paused.
func (r *GuestRelay) Pause(paused bool) {
	r.mu.Lock()
	r.paused = paused
	r.mu.Unlock()
}

// SetGram flips the share-gram switch while guests are connected: the gate
// refuses the Gram methods at once, and the next admission's hello says so.
func (r *GuestRelay) SetGram(on bool) {
	r.mu.Lock()
	r.Gram = on
	r.mu.Unlock()
}

// SetMachineLabel renames the machine as herdr's guest.update {machine_label}
// does (herdr #519): the next admission's hello names it so; "" is an older
// herdr's hello, which names no machine.
func (r *GuestRelay) SetMachineLabel(label string) {
	r.mu.Lock()
	r.MachineLabel = label
	r.mu.Unlock()
}

// SetAgent rebinds the grant to a new terminal id and agent name as herdr
// does when the shared agent's pane is recreated: the next admission's hello
// and the gate's agent matching use them.
func (r *GuestRelay) SetAgent(target, name string) {
	r.mu.Lock()
	r.TerminalID = target
	r.AgentName = name
	r.mu.Unlock()
}

// guestView is the only agent fields a guest sees (GuestAgentView,
// guest_gate.rs:282-306); input_pending is left out when false, and
// guest_running too for a host older than it (NoGuestRunning).
func (r *GuestRelay) guestView(agent map[string]any) map[string]any {
	view := map[string]any{}
	if !r.NoGuestRunning {
		view["guest_running"] = true
	}
	for _, key := range []string{"terminal_id", "pane_id", "name", "agent", "display_agent", "agent_status", "avatar"} {
		view[key] = agent[key]
	}
	if pending, _ := agent["input_pending"].(bool); pending {
		view["input_pending"] = true
	}
	if hibernated, _ := agent["hibernated"].(bool); hibernated {
		view["hibernated"] = true
		if since, ok := agent["hibernated_since_unix_ms"]; ok && since != nil {
			view["hibernated_since_unix_ms"] = since
		}
	}
	return view
}

// projectTranscript leaves out what a guest may not see (project_transcript,
// guest_gate.rs:565-640): notes, step details, plan blockers and subagents'
// assignments and conversations. A host older than guest answers also
// withholds answerable.
func projectTranscript(page map[string]any, ownerOnly bool) {
	entries, _ := page["entries"].([]any)
	kept := make([]any, 0, len(entries))
	for _, value := range entries {
		entry, _ := value.(map[string]any)
		if entry["kind"] == "note" {
			continue
		}
		delete(entry, "detail")
		delete(entry, "blocker")
		kept = append(kept, entry)
	}
	page["entries"] = kept
	if plan, ok := page["plan"].([]any); ok {
		for _, item := range plan {
			if m, ok := item.(map[string]any); ok {
				delete(m, "blocker")
			}
		}
	}
	if subagents, ok := page["subagents"].([]any); ok {
		for _, value := range subagents {
			if m, ok := value.(map[string]any); ok {
				delete(m, "task")
				m["has_transcript"] = false
			}
		}
	}
	if ask, ok := page["pending_ask"].(map[string]any); ok && ownerOnly {
		ask["answerable"] = false
	}
}

// GuestMenuBatch is herdr's guest_menu_batch (guest_gate.rs:472-507): 1 to 32
// menu keys in the form herdr parses, named keys in any case and 1-9, y, n
// exactly, at most one of them committing the menu and that one last.
func GuestMenuBatch(keys []string) ([]string, bool) {
	if len(keys) < 1 || len(keys) > 32 {
		return nil, false
	}
	out := make([]string, len(keys))
	for i, key := range keys {
		named := slices.IndexFunc([]string{"up", "down", "left", "right", "enter", "tab", "escape", "space"}, func(name string) bool { return strings.EqualFold(name, key) })
		switch {
		case named >= 0:
			out[i] = strings.ToLower(key)
		case len(key) == 1 && (key[0] >= '1' && key[0] <= '9' || key == "y" || key == "n"):
			out[i] = key
		default:
			return nil, false
		}
		if i < len(keys)-1 && CommitsMenu(out[i]) {
			return nil, false
		}
	}
	return out, true
}

// CommitsMenu is a menu key, as GuestMenuBatch returns it, that chooses,
// confirms or dismisses the menu (guest_gate.rs:485-488).
func CommitsMenu(key string) bool {
	return !slices.Contains([]string{"up", "down", "left", "right", "tab", "space"}, key)
}

// awaitsMenuInput is herdr's awaits_menu_input (guest_gate.rs:509-518): a
// confirm or select prompt, or a blocked agent whose prompt kind is unknown.
func awaitsMenuInput(agent map[string]any) bool {
	switch agent["input_prompt_kind"] {
	case "confirm", "select":
		return true
	case "free_text":
		return false
	}
	return agent["agent_status"] == "blocked"
}
