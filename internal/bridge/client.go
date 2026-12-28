package bridge

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/crypto/ssh"
)

const (
	defaultConnectTimeout = 15 * time.Second
	defaultCallTimeout    = 60 * time.Second
	// openPingTimeout bounds the opening ping of a --multi channel. A herdr
	// without --multi exits instead of answering.
	openPingTimeout    = 10 * time.Second
	keepAliveInterval  = 15 * time.Second
	keepAliveTimeout   = 10 * time.Second
	keepAliveMaxMissed = 2
	// MaxReplyLineBytes bounds one reply line. agent.list on a busy machine runs
	// to megabytes; anything near this is a broken stream.
	MaxReplyLineBytes = 64 << 20
	// maxArgRequestBytes keeps a base64 request under Linux's 128 KiB limit
	// for one argument.
	maxArgRequestBytes = 90 << 10
	// maxFileChannels caps concurrent SSH exec channels used for file reads,
	// stats, ranges, and thumbnails so default OpenSSH MaxSessions (10)
	// always keeps room for terminals, event streams, and chat RPCs.
	maxFileChannels = 3
	// maxSessionWait bounds how long a new session waits for a free channel.
	maxSessionWait = 20 * time.Second
)

// Config describes one machine and how to log in to it.
type Config struct {
	Host string
	Port int // 22 when zero
	User string
	// KeyPEM is an OpenSSH or PEM private key. Passphrase unlocks it when
	// it is encrypted.
	KeyPEM     []byte
	Passphrase []byte
	// Password is used when KeyPEM is empty.
	Password string
	// Session is the herdr session name; empty or "default" selects the
	// default session.
	Session string
	// Pins stores host key fingerprints. Required.
	Pins PinStore
	// HostKeyAlgorithms overrides negotiation order; nil preserves SSH defaults.
	HostKeyAlgorithms []string
	// ConnectTimeout bounds the TCP connect and SSH handshake (15 s when
	// zero).
	ConnectTimeout time.Duration
}

// APIError is an error reply from herdr.
type APIError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	// Raw is the whole error object as herdr sent it, for the fields some
	// errors add beyond code and message (agent.groups.set's
	// groups_conflict carries "current").
	Raw json.RawMessage `json:"-"`
}

func (e *APIError) Error() string { return "herdr: " + e.Code + ": " + e.Message }

// UnmarshalJSON decodes code and message and keeps the object in Raw.
func (e *APIError) UnmarshalJSON(b []byte) error {
	type plain APIError
	if err := json.Unmarshal(b, (*plain)(e)); err != nil {
		return err
	}
	e.Raw = append(json.RawMessage(nil), b...)
	return nil
}

// ErrChannelClosed is returned when an api-bridge channel closes before
// answering.
var ErrChannelClosed = errors.New("herdr api-bridge channel closed")

// ErrNotSent means a request was not written, so herdr cannot have it: on
// the --multi channel, Call then sends it down the per-request path
// instead, unless its context has ended, when it fails with it (Unsent's
// error).
var ErrNotSent = errors.New("herdr api-bridge --multi channel unavailable")

// ErrRequestTooLarge means a request is too large to go as one exec
// argument, which the per-request path needs: it is never sent (Unsent).
var ErrRequestTooLarge = errors.New("too large for an exec argument")

// Unsent is the error of a request that was never written, the one way
// every unsent exit fails, the bridge's and the guest transport's: ErrNotSent,
// with reason (why it was not written, such as the transport's failure)
// when there is one, and with ctx's end when ctx has ended, so errors.Is
// finds context.Canceled or DeadlineExceeded whichever exit gave up.
// Without either it is ErrNotSent alone: a herdr with no --multi channel to
// give.
func Unsent(ctx context.Context, reason error) error {
	err := ErrNotSent
	switch {
	case reason == nil:
	case errors.Is(reason, ErrNotSent):
		err = reason
	default:
		err = fmt.Errorf("%w: %w", ErrNotSent, reason)
	}
	if cause := ctx.Err(); cause != nil && !errors.Is(err, cause) {
		err = fmt.Errorf("%w: %w", err, cause)
	}
	return err
}

// Client is a view of one SSH connection to a machine running herdr,
// addressing one herdr session. ForSession makes views of other sessions
// that share the connection.
type Client struct {
	cfg Config
	*conn
}

// conn is the state every session view of one SSH connection shares.
type conn struct {
	ssh         *ssh.Client
	seq         atomic.Uint64
	done        chan struct{}
	pool        pool
	lastInbound *atomic.Int64
	// remoteBridge is true when this host's herdr has no `api-bridge`
	// subcommand and requests must ride `remote-api-bridge` instead.
	// bridgeSettled is true once oneShot or a ping has determined whether
	// `api-bridge` is present on this connection.
	remoteBridge  atomic.Bool
	bridgeSettled atomic.Bool
	// fileSlots bounds concurrent SSH file-read exec channels on this connection.
	fileSlotsOnce sync.Once
	fileSlots     chan struct{}
	// hostKey is the key the server proved it holds in the first
	// handshake, after it matched the pin kept under hostAddr (the exact
	// "host:port" dialled), or was pinned there. A rekey never changes it.
	hostKey  ssh.PublicKey
	hostAddr string
}

// UsingRemoteBridge reports whether this host is using `remote-api-bridge`
// because `api-bridge` is absent (ordinary herdr).
func (c *Client) UsingRemoteBridge() bool { return c.remoteBridge.Load() }

// acquireFileSlot acquires one of the bounded file-read channel slots on this
// SSH connection. If ctx ends while waiting, it fails unsent (Unsent).
func (c *Client) acquireFileSlot(ctx context.Context) (func(), error) {
	if ctx.Err() != nil {
		return nil, Unsent(ctx, nil)
	}
	c.fileSlotsOnce.Do(func() {
		c.fileSlots = make(chan struct{}, maxFileChannels)
	})
	select {
	case c.fileSlots <- struct{}{}:
		var once sync.Once
		return func() {
			once.Do(func() { <-c.fileSlots })
		}, nil
	case <-ctx.Done():
		return nil, Unsent(ctx, nil)
	case <-c.done:
		return nil, Unsent(ctx, errors.New("ssh: connection closed"))
	}
}

// isSessionLimitError reports whether err is a temporary SSH channel-open
// rejection (for example OpenSSH MaxSessions reached: "open failed" /
// "no more sessions" / ResourceShortage).
func isSessionLimitError(err error) bool {
	var openErr *ssh.OpenChannelError
	if !errors.As(err, &openErr) {
		return false
	}
	if openErr.Reason == ssh.ResourceShortage {
		return true
	}
	msg := strings.ToLower(openErr.Message)
	return strings.Contains(msg, "open failed") || strings.Contains(msg, "no more sessions")
}

// Dial connects and authenticates. The host key is pinned on first contact
// and must match afterwards.
func Dial(ctx context.Context, cfg Config) (*Client, error) {
	if cfg.Pins == nil {
		return nil, errors.New("bridge: Config.Pins is required")
	}
	if !ValidSession(cfg.Session) {
		return nil, fmt.Errorf("invalid herdr session name %q", cfg.Session)
	}
	auth, err := authMethods(cfg)
	if err != nil {
		return nil, err
	}
	port := cfg.Port
	if port == 0 {
		port = 22
	}
	timeout := cfg.ConnectTimeout
	if timeout == 0 {
		timeout = defaultConnectTimeout
	}
	addr := net.JoinHostPort(cfg.Host, strconv.Itoa(port))
	dctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	var d net.Dialer
	tcp, err := d.DialContext(dctx, "tcp", addr)
	if err != nil {
		return nil, err
	}
	deadline, _ := dctx.Deadline()
	_ = tcp.SetDeadline(deadline)
	// The first key that passed the pin check is the one the server then
	// proved it holds: the handshake fails after the callback otherwise.
	// A rekey runs the check again but leaves the record as it was.
	pinned := pinningCallback(cfg.Pins)
	var first sync.Once
	var hostKey ssh.PublicKey
	var hostAddr string
	lastInbound := new(atomic.Int64)
	lastInbound.Store(time.Now().UnixNano())
	tracked := &activityConn{Conn: tcp, lastInbound: lastInbound, now: time.Now}
	sc, chans, reqs, err := ssh.NewClientConn(tracked, addr, &ssh.ClientConfig{
		User: cfg.User,
		Auth: auth,
		HostKeyCallback: func(hostname string, remote net.Addr, key ssh.PublicKey) error {
			if err := pinned(hostname, remote, key); err != nil {
				return err
			}
			first.Do(func() { hostKey, hostAddr = key, hostname })
			return nil
		},
		HostKeyAlgorithms: cfg.HostKeyAlgorithms,
	})
	if err != nil {
		tcp.Close()
		return nil, err
	}
	_ = tcp.SetDeadline(time.Time{})
	c := &Client{cfg: cfg, conn: &conn{
		ssh:         ssh.NewClient(sc, chans, reqs),
		hostKey:     hostKey,
		hostAddr:    hostAddr,
		done:        make(chan struct{}),
		pool:        pool{openRetryAfter: defaultOpenRetryAfter},
		lastInbound: lastInbound,
	}}
	go func() {
		_ = c.ssh.Wait()
		close(c.done)
	}()
	go c.keepAlive()
	return c, nil
}

// AuthFailed reports a login the machine refused, or a private key that
// cannot be used.
func AuthFailed(err error) bool {
	return err != nil && (strings.Contains(err.Error(), "unable to authenticate") ||
		strings.Contains(err.Error(), "read private key"))
}

// Permanent reports a failure that connecting again cannot fix.
func Permanent(err error) bool {
	var changed *HostKeyChangedError
	return errors.As(err, &changed) || errors.Is(err, ErrHerdrNotInstalled) ||
		errors.Is(err, ErrHerdrIncompatible) || AuthFailed(err)
}

func authMethods(cfg Config) ([]ssh.AuthMethod, error) {
	if len(cfg.KeyPEM) > 0 {
		var signer ssh.Signer
		var err error
		if len(cfg.Passphrase) > 0 {
			signer, err = ssh.ParsePrivateKeyWithPassphrase(cfg.KeyPEM, cfg.Passphrase)
		} else {
			signer, err = ssh.ParsePrivateKey(cfg.KeyPEM)
		}
		if err != nil {
			return nil, fmt.Errorf("read private key: %w", err)
		}
		return []ssh.AuthMethod{ssh.PublicKeys(signer)}, nil
	}
	if cfg.Password != "" {
		pw := cfg.Password
		return []ssh.AuthMethod{
			ssh.Password(pw),
			ssh.KeyboardInteractive(func(_, _ string, questions []string, _ []bool) ([]string, error) {
				answers := make([]string, len(questions))
				for i := range answers {
					answers[i] = pw
				}
				return answers, nil
			}),
		}, nil
	}
	return nil, errors.New("bridge: a private key or a password is required")
}

// activityConn wraps a net.Conn and records the time of the most recent
// inbound read so keepAlive can skip or defer probing while data is arriving.
type activityConn struct {
	net.Conn
	lastInbound *atomic.Int64
	now         func() time.Time
}

func (a *activityConn) Read(p []byte) (int, error) {
	n, err := a.Conn.Read(p)
	if n > 0 {
		a.lastInbound.Store(a.now().UnixNano())
	}
	return n, err
}

type keepAliveHooks struct {
	interval    time.Duration
	timeout     time.Duration
	maxMissed   int
	now         func() time.Time
	newTicker   func(time.Duration) (<-chan time.Time, func())
	after       func(time.Duration) <-chan time.Time
	sendProbe   func() error
	closeConn   func()
	lastInbound func() time.Time
	done        <-chan struct{}
}

// keepAlive closes the connection when the server stops answering, so a
// dead network shows up instead of hanging. Active inbound traffic defers
// probing, and consecutive missed probes are required before closing so a
// saturated download does not trip a false disconnect.
func (c *conn) keepAlive() {
	runKeepAlive(keepAliveHooks{
		interval:  keepAliveInterval,
		timeout:   keepAliveTimeout,
		maxMissed: keepAliveMaxMissed,
		now:       time.Now,
		newTicker: func(d time.Duration) (<-chan time.Time, func()) {
			t := time.NewTicker(d)
			return t.C, t.Stop
		},
		after: time.After,
		sendProbe: func() error {
			_, _, err := c.ssh.SendRequest("keepalive@openssh.com", true, nil)
			return err
		},
		closeConn: func() { _ = c.ssh.Close() },
		lastInbound: func() time.Time {
			return time.Unix(0, c.lastInbound.Load())
		},
		done: c.done,
	})
}

func runKeepAlive(h keepAliveHooks) {
	ticks, stop := h.newTicker(h.interval)
	defer stop()

	hasRecentInbound := func() bool {
		return h.now().Sub(h.lastInbound()) < h.interval
	}

	var inFlight chan error
	missed := 0
	for {
		select {
		case <-h.done:
			return
		case err := <-inFlight:
			inFlight = nil
			if err != nil {
				h.closeConn()
				return
			}
			missed = 0
			continue
		case <-ticks:
		}

		if inFlight != nil {
			select {
			case err := <-inFlight:
				inFlight = nil
				if err != nil {
					h.closeConn()
					return
				}
				missed = 0
			default:
			}
		}

		if hasRecentInbound() {
			missed = 0
			continue
		}

		if inFlight == nil {
			ch := make(chan error, 1)
			inFlight = ch
			go func() {
				ch <- h.sendProbe()
			}()
		}

		select {
		case err := <-inFlight:
			inFlight = nil
			if err != nil {
				h.closeConn()
				return
			}
			missed = 0
		case <-h.after(h.timeout):
			select {
			case err := <-inFlight:
				inFlight = nil
				if err != nil {
					h.closeConn()
					return
				}
				missed = 0
				continue
			default:
			}
			if hasRecentInbound() {
				missed = 0
				continue
			}
			missed++
			if missed >= h.maxMissed {
				h.closeConn()
				return
			}
		case <-h.done:
			return
		}
	}
}

// Done is closed when the SSH connection ends.
func (c *Client) Done() <-chan struct{} { return c.done }

// Close ends the connection and every channel on it, for every session
// view of it.
func (c *Client) Close() error { return c.ssh.Close() }

// Session returns the herdr session this client addresses; "" is the
// default session.
func (c *Client) Session() string { return c.cfg.Session }

// HostKey is the machine's host key as this connection's first handshake
// verified it, and addr the exact "host:port" dialled, which its pin is
// kept under (PinStore): the key that matched that pin (or was pinned on
// first contact) and that the server proved it holds. A rekey leaves both
// as they were; every session view has the same.
func (c *Client) HostKey() (key ssh.PublicKey, addr string) { return c.hostKey, c.hostAddr }

// ForSession returns a client for another herdr session on the same
// machine. It shares this client's SSH connection, so switching costs no
// handshake, but it can only ever address its own session. Closing either
// closes the shared connection.
func (c *Client) ForSession(session string) (*Client, error) {
	if !ValidSession(session) {
		return nil, fmt.Errorf("invalid herdr session name %q", session)
	}
	cfg := c.cfg
	cfg.Session = session
	return &Client{cfg: cfg, conn: c.conn}, nil
}

func (c *Client) nextID(method string) string {
	return "herdrup:" + method + ":" + strconv.FormatUint(c.seq.Add(1), 10)
}

// EncodeRequest builds the API envelope shared by SSH and guest relay transports.
func EncodeRequest(id, method string, params any) ([]byte, error) {
	if params == nil {
		params = struct{}{}
	}
	return json.Marshal(struct {
		ID     string `json:"id"`
		Method string `json:"method"`
		Params any    `json:"params"`
	}{id, method, params})
}

type replyLine struct {
	ID     string          `json:"id"`
	Result json.RawMessage `json:"result"`
	Error  *APIError       `json:"error"`
}

// DecodeReply decodes a complete API response, preserving structured API errors.
func DecodeReply(line []byte, result any) error {
	var r replyLine
	if err := json.Unmarshal(line, &r); err != nil {
		return fmt.Errorf("decode herdr reply: %w", err)
	}
	if r.Error != nil {
		return r.Error
	}
	if result == nil {
		return nil
	}
	if err := json.Unmarshal(r.Result, result); err != nil {
		return fmt.Errorf("decode herdr result: %w", err)
	}
	return nil
}

// Call sends one request and decodes its result into result.
//
// On a herdr that advertises api_bridge_multi, requests share one
// `api-bridge --multi` channel per session. Otherwise, while that is not
// yet known, when the channel cannot open, and for requests --multi cannot
// carry, each request gets its own exec channel. A request never fails only
// because the --multi channel is unavailable.
func (c *Client) Call(ctx context.Context, method string, params, result any) error {
	// A request whose context has already ended is never sent. The channel's
	// select would otherwise pick at random between a free slot and Done, and
	// sometimes send it (a cancelled history page came back as a page).
	if ctx.Err() != nil {
		return fmt.Errorf("%s: %w", method, Unsent(ctx, nil))
	}
	if _, ok := ctx.Deadline(); !ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, defaultCallTimeout)
		defer cancel()
	}
	id := c.nextID(method)
	line, err := EncodeRequest(id, method, params)
	if err != nil {
		return err
	}
	reply, err := c.viaMulti(ctx, method, id, line)
	if errors.Is(err, ErrNotSent) {
		if ctx.Err() != nil {
			// The context ended, so the request takes no other path: it
			// fails unsent, keeping why (#492).
			err = Unsent(ctx, err)
		} else {
			reply, err = c.oneShot(ctx, line)
		}
	}
	if err != nil {
		return fmt.Errorf("%s: %w", method, err)
	}
	if method == "ping" {
		c.learnCapability(reply)
	}
	return DecodeReply(reply, result)
}

func (c *Client) oneShot(ctx context.Context, line []byte) ([]byte, error) {
	if c.remoteBridge.Load() {
		return c.oneShotViaRemote(ctx, line)
	}
	s, err := c.openStreamAPIBridge(ctx, line)
	if err != nil {
		return nil, err
	}
	reply, err := s.Next()
	missing := s.missingAPIBridge
	_ = s.Close()
	if err != nil && missing && ctx.Err() == nil {
		reply2, err2 := c.oneShotViaRemote(ctx, line)
		if err2 == nil || !errors.Is(err2, ErrHerdrIncompatible) {
			c.remoteBridge.Store(true)
			c.bridgeSettled.Store(true)
		}
		return reply2, err2
	}
	if err == nil {
		c.bridgeSettled.Store(true)
	}
	return reply, err
}

func (c *Client) oneShotViaRemote(ctx context.Context, line []byte) ([]byte, error) {
	d, err := c.OpenDuplex(ctx)
	if err != nil {
		return nil, err
	}
	defer d.Close()
	writeErr := d.WriteLine(line)
	if writeErr == nil {
		writeErr = d.CloseWrite()
	}
	// A herdr that answers fast ends the channel before CloseWrite, which then
	// fails with io.EOF: an answer that arrived counts, whatever the write said.
	reply, err := d.Next()
	if errors.Is(err, io.EOF) && writeErr != nil {
		return nil, writeErr
	}
	return reply, err
}

// Stream is a long-lived request, such as events.subscribe, on its own exec
// channel. Every line herdr writes is returned by Next.
type Stream struct {
	sess             *ssh.Session
	r                *bufio.Reader
	stderr           *tailBuffer
	stop             func() bool
	once             sync.Once
	missingAPIBridge bool
	gotLine          bool
}

// OpenStream starts a streaming request. The stream closes when ctx ends.
func (c *Client) OpenStream(ctx context.Context, method string, params any) (*Stream, error) {
	line, err := EncodeRequest(c.nextID(method), method, params)
	if err != nil {
		return nil, err
	}
	return c.openStream(ctx, line)
}

func (c *Client) settleBridge(ctx context.Context) error {
	ping, err := EncodeRequest(c.nextID("ping"), "ping", nil)
	if err != nil {
		return err
	}
	reply, err := c.oneShot(ctx, ping)
	if err != nil {
		return err
	}
	c.learnCapability(reply)
	return nil
}

// openStream sends line on a new exec channel (the per-request path). Every
// failure before the exec request is made fails unsent (Unsent), with why:
// a line too large for one exec argument (ErrRequestTooLarge), an invalid
// session, or a channel that would not open (newSession, start).
func (c *Client) openStream(ctx context.Context, line []byte) (*Stream, error) {
	if !c.bridgeSettled.Load() {
		if err := c.settleBridge(ctx); err != nil {
			return nil, Unsent(ctx, err)
		}
	}
	if c.remoteBridge.Load() {
		return c.openStreamViaRemote(ctx, line)
	}
	return c.openStreamAPIBridge(ctx, line)
}

func (c *Client) openStreamAPIBridge(ctx context.Context, line []byte) (*Stream, error) {
	if len(line) > maxArgRequestBytes {
		return nil, Unsent(ctx, fmt.Errorf("request of %d bytes: %w", len(line), ErrRequestTooLarge))
	}
	cmd, err := remoteCommand(c.cfg.Session, "api-bridge", base64.StdEncoding.EncodeToString(line))
	if err != nil {
		return nil, Unsent(ctx, err)
	}
	s, _, err := c.start(ctx, cmd, false)
	return s, err
}

func (c *Client) openStreamViaRemote(ctx context.Context, line []byte) (*Stream, error) {
	d, err := c.OpenDuplex(ctx)
	if err != nil {
		return nil, err
	}
	if err := d.WriteLine(line); err != nil {
		d.Close()
		return nil, err
	}
	return d.Stream, nil
}

// newSession opens an exec channel, failing unsent (Unsent) when it cannot
// (the connection closed, say), and as soon as ctx ends:
// ssh.Client.NewSession waits for the server's channel-open reply, which a
// stalled server may never send. No request has gone on the channel yet (it
// goes with the command, after). A channel that opens after ctx ended is
// closed.
func (c *Client) newSession(ctx context.Context) (*ssh.Session, error) {
	if ctx.Err() != nil {
		return nil, Unsent(ctx, nil)
	}
	type opened struct {
		sess *ssh.Session
		err  error
	}
	backoff := 25 * time.Millisecond
	const maxBackoff = 250 * time.Millisecond
	giveUp := time.Now().Add(maxSessionWait) // for callers whose ctx has no end
	var lastErr error
	for {
		done := make(chan opened, 1)
		go func() {
			sess, err := c.ssh.NewSession()
			done <- opened{sess, err}
		}()
		select {
		case o := <-done:
			if o.err == nil {
				return o.sess, nil
			}
			if !isSessionLimitError(o.err) || time.Now().After(giveUp) {
				return nil, Unsent(ctx, o.err)
			}
			lastErr = o.err
		case <-ctx.Done():
			go func() {
				if o := <-done; o.sess != nil {
					o.sess.Close()
				}
			}()
			return nil, Unsent(ctx, lastErr)
		}
		timer := time.NewTimer(backoff)
		select {
		case <-timer.C:
			if backoff < maxBackoff {
				backoff *= 2
				if backoff > maxBackoff {
					backoff = maxBackoff
				}
			}
		case <-ctx.Done():
			timer.Stop()
			return nil, Unsent(ctx, lastErr)
		case <-c.done:
			timer.Stop()
			return nil, Unsent(ctx, lastErr)
		}
	}
}

// start runs cmd on a new exec channel, with a stdin pipe when stdin is
// set. The channel closes when ctx ends. A failure before the exec request
// is made fails unsent (Unsent); one making it (sess.Start) may have
// reached herdr, and stays as it is.
func (c *Client) start(ctx context.Context, cmd string, stdin bool) (*Stream, io.WriteCloser, error) {
	sess, err := c.newSession(ctx)
	if err != nil {
		return nil, nil, err
	}
	var in io.WriteCloser
	if stdin {
		if in, err = sess.StdinPipe(); err != nil {
			sess.Close()
			return nil, nil, Unsent(ctx, err)
		}
	}
	stdout, err := sess.StdoutPipe()
	if err != nil {
		sess.Close()
		return nil, nil, Unsent(ctx, err)
	}
	s := &Stream{sess: sess, r: bufio.NewReaderSize(stdout, 64<<10), stderr: &tailBuffer{}}
	sess.Stderr = s.stderr
	if err := sess.Start(cmd); err != nil {
		sess.Close()
		return nil, nil, err
	}
	// The callback may run at once on another goroutine, so it must not
	// read s.stop, which is assigned here.
	s.stop = context.AfterFunc(ctx, func() { sess.Close() })
	return s, in, nil
}

// Duplex is a two-way channel to the herdr API socket, `herdr
// remote-api-bridge`: what is written goes to the socket as is, and every
// line herdr writes back comes from Next. A streaming method that reads
// from the client after its acknowledgement, such as gram.upload.stream,
// needs one; api-bridge only forwards the one request.
type Duplex struct {
	*Stream
	in io.WriteCloser
}

// OpenDuplex starts a duplex channel. The caller writes the request line
// first. It closes when ctx ends.
func (c *Client) OpenDuplex(ctx context.Context) (*Duplex, error) {
	cmd, err := remoteCommand(c.cfg.Session, "remote-api-bridge")
	if err != nil {
		return nil, Unsent(ctx, err)
	}
	s, in, err := c.start(ctx, cmd, true)
	if err != nil {
		return nil, err
	}
	return &Duplex{Stream: s, in: in}, nil
}

// WriteLine writes line and a newline.
func (d *Duplex) WriteLine(line []byte) error {
	_, err := d.in.Write(append(line[:len(line):len(line)], '\n'))
	return err
}

// CloseWrite ends what the client sends; herdr sees end of file, and Next
// still returns what it writes after that.
func (d *Duplex) CloseWrite() error { return d.in.Close() }

// Next returns the next line. When the remote command ends it returns the
// classified exit error, or io.EOF after a clean exit.
func (s *Stream) Next() ([]byte, error) {
	line, err := readLine(s.r)
	if err == nil {
		s.gotLine = true
		return line, nil
	}
	if !errors.Is(err, io.EOF) {
		return nil, err
	}
	waitErr := s.sess.Wait()
	stderr := s.stderr.String()
	if !s.gotLine && isMissingAPIBridge(stderr, waitErr) {
		s.missingAPIBridge = true
	}
	if waitErr == nil && stderr == "" {
		return nil, io.EOF
	}
	return nil, classifyExit(stderr, waitErr)
}

// Close ends the stream.
func (s *Stream) Close() error {
	s.once.Do(func() {
		s.stop()
		s.sess.Close()
	})
	return nil
}

// readLine reads one newline-terminated line without its terminator.
func readLine(r *bufio.Reader) ([]byte, error) {
	var buf []byte
	for {
		chunk, err := r.ReadSlice('\n')
		buf = append(buf, chunk...)
		if len(buf) > MaxReplyLineBytes {
			return nil, fmt.Errorf("herdr reply line over %d bytes", MaxReplyLineBytes)
		}
		switch {
		case err == nil:
			return buf[:len(buf)-1], nil
		case errors.Is(err, bufio.ErrBufferFull):
			continue
		case errors.Is(err, io.EOF) && len(buf) > 0:
			return buf, nil
		default:
			return nil, err
		}
	}
}

// tailBuffer keeps the last few KiB written to it.
type tailBuffer struct {
	mu  sync.Mutex
	buf []byte
}

const tailBytes = 8 << 10

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.buf = append(t.buf, p...)
	if len(t.buf) > tailBytes {
		t.buf = append(t.buf[:0], t.buf[len(t.buf)-tailBytes:]...)
	}
	return len(p), nil
}

func (t *tailBuffer) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return string(t.buf)
}
