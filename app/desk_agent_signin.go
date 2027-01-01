package main

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

// Signing an omp agent in from its chat (herdr#1320). Owner only, for the
// connected host's own agents: the page offers it where AgentView.AgentSignin
// says so. A submitted value is a code, an address or a key: it goes to herdr
// and nowhere else, neither in a log nor in an error.

var (
	errAgentSigninUnavailable = errors.New("Signing in from here isn't available for this agent.")
	errAgentSigninAddress     = errors.New("HerdrUp opens only secure (https) sign-in pages.")
)

const (
	// agentSigninTimeout: a start takes herdr up to 20 s, a submit up to 10 s.
	agentSigninTimeout = 30 * time.Second
	// agentSigninLifetime is when herdr gives an unfinished sign-in up.
	agentSigninLifetime = 15 * time.Minute
)

// AgentSigninOptions lists the AI services the agent can sign in to.
func (d *Desk) AgentSigninOptions(ctx context.Context, token string) ([]herdrapi.AgentSigninProvider, error) {
	return signinCall(ctx, d, token, func(ctx context.Context, c *engine.Client, target string) ([]herdrapi.AgentSigninProvider, error) {
		options, err := c.AgentSigninOptions(ctx, herdrapi.AgentSigninTarget{Target: target})
		return options.Providers, err
	})
}

// AgentSigninStart starts a sign-in, which ends the one that ran on the server
// before.
func (d *Desk) AgentSigninStart(ctx context.Context, token, provider string) (*herdrapi.AgentSignin, error) {
	return signinCall(ctx, d, token, func(ctx context.Context, c *engine.Client, target string) (*herdrapi.AgentSignin, error) {
		d.signinReturn.stop()
		return c.AgentSigninStart(ctx, herdrapi.AgentSigninStartParams{Target: target, Provider: provider})
	})
}

// AgentSigninSubmit hands over what the sign-in asked for.
func (d *Desk) AgentSigninSubmit(ctx context.Context, token, signinID, value string) (*herdrapi.AgentSignin, error) {
	return signinCall(ctx, d, token, func(ctx context.Context, c *engine.Client, target string) (*herdrapi.AgentSignin, error) {
		s, err := c.AgentSigninSubmit(ctx, herdrapi.AgentSigninSubmitParams{Target: target, SigninID: signinID, Value: value})
		return d.signinSeen(target, s, err)
	})
}

// AgentSigninStatus is the agent's sign-in as it stands, nil when there is none.
func (d *Desk) AgentSigninStatus(ctx context.Context, token string) (*herdrapi.AgentSignin, error) {
	return signinCall(ctx, d, token, func(ctx context.Context, c *engine.Client, target string) (*herdrapi.AgentSignin, error) {
		s, err := c.AgentSigninStatus(ctx, herdrapi.AgentSigninTarget{Target: target})
		return d.signinSeen(target, s, err)
	})
}

// AgentSigninCancel ends the sign-in.
func (d *Desk) AgentSigninCancel(ctx context.Context, token, signinID string) error {
	_, err := signinCall(ctx, d, token, func(ctx context.Context, c *engine.Client, target string) (*herdrapi.AgentSignin, error) {
		d.signinReturn.stop()
		return c.AgentSigninCancel(ctx, herdrapi.AgentSigninCancelParams{Target: target, SigninID: signinID})
	})
	return err
}

// OpenAgentSignin opens a sign-in's page in the system browser. A page that
// ends on a loopback address (callback) is awaited there first, so the address
// reaches herdr by itself; where the port is taken, omp may run on this very
// computer and take it, and the field in the page stays.
func (d *Desk) OpenAgentSignin(token, signinID, address string, callback *herdrapi.AgentSigninCallback) error {
	v, target, err := d.signinView(token)
	if err != nil {
		return err
	}
	u, err := url.Parse(address)
	if err != nil || u.Scheme != "https" || u.Host == "" {
		return errAgentSigninAddress
	}
	if callback != nil {
		d.mu.Lock()
		// Not the view's context: the user may look at another chat meanwhile.
		ctx := v.at.link.lifetime()
		d.mu.Unlock()
		owner := signinOwner{target: target, signinID: signinID, state: u.Query().Get("state")}
		_ = d.signinReturn.await(ctx, owner, *callback, func(ctx context.Context, address string) {
			_, _ = v.client.AgentSigninSubmit(ctx, herdrapi.AgentSigninSubmitParams{Target: target, SigninID: signinID, Value: address})
		})
	}
	return d.openBrowser(address)
}

// signinSeen stops awaiting the return of a sign-in that ended or was
// replaced. herdr answers for one agent: an agent without a sign-in says
// nothing about the one that runs for another.
func (d *Desk) signinSeen(target string, s *herdrapi.AgentSignin, err error) (*herdrapi.AgentSignin, error) {
	switch {
	case err != nil:
	case s == nil || s.State == "done" || s.State == "failed":
		d.signinReturn.ended(target)
	default:
		d.signinReturn.keepOnly(s.ID)
	}
	return s, err
}

// signinView is the open view whose agent can be signed in, and its target.
func (d *Desk) signinView(token string) (*interaction, string, error) {
	v, err := d.agentView(token)
	if err != nil {
		return nil, "", err
	}
	if !v.AgentSignin {
		return nil, "", errAgentSigninUnavailable
	}
	target, err := v.viewTarget()
	return v, target, err
}

func signinCall[T any](ctx context.Context, d *Desk, token string, call func(context.Context, *engine.Client, string) (T, error)) (T, error) {
	var zero T
	v, target, err := d.signinView(token)
	if err != nil {
		return zero, err
	}
	ctx, cancel := viewRequest(ctx, v.ctx)
	defer cancel()
	ctx, stop := context.WithTimeout(ctx, agentSigninTimeout)
	defer stop()
	return call(ctx, v.client, target)
}

// signinOwner names the sign-in a return belongs to. state is what the opened
// page has to bring back, "" when its address holds none.
type signinOwner struct{ target, signinID, state string }

// signinReturn awaits the one request a sign-in page ends on, on this
// computer's loopback address. herdr runs one sign-in at a time, so there is
// one listener at most.
type signinReturn struct {
	mu    sync.Mutex
	owner signinOwner
	done  func()
}

// await listens until the page returned, ctx ended, the sign-in's time ran out
// or stop. take gets the full address the page ended on, once.
func (r *signinReturn) await(ctx context.Context, owner signinOwner, callback herdrapi.AgentSigninCallback, take func(context.Context, string)) error {
	r.stop()
	if callback.Port < 1 || callback.Port > 65535 || !strings.HasPrefix(callback.Path, "/") {
		return errors.New("no return address")
	}
	port := strconv.Itoa(callback.Port)
	ln, err := net.Listen("tcp4", net.JoinHostPort("127.0.0.1", port))
	if err != nil {
		return err
	}
	lifetime, cancel := context.WithTimeout(ctx, agentSigninLifetime)
	srv := &http.Server{ReadHeaderTimeout: 5 * time.Second, WriteTimeout: 5 * time.Second}
	done := func() {
		cancel()
		_ = ln.Close() // at once: Close alone may come before Serve
		_ = srv.Close()
	}
	var once sync.Once
	srv.Handler = http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		// Another page in the browser can reach this port too, under a name
		// of its own (Host), and a browser asks for an icon.
		if req.Host != "localhost:"+port && req.Host != "127.0.0.1:"+port {
			http.Error(w, "not found", http.StatusMisdirectedRequest)
			return
		}
		if req.Method != http.MethodGet || req.URL.Path != callback.Path || req.URL.RawQuery == "" {
			http.NotFound(w, req)
			return
		}
		// Any page can ask for this address; only the sign-in's own knows the state.
		if owner.state != "" && req.URL.Query().Get("state") != owner.state {
			http.NotFound(w, req)
			return
		}
		taken := false
		once.Do(func() { taken = true })
		if !taken {
			http.NotFound(w, req)
			return
		}
		_ = ln.Close()
		h := w.Header()
		h.Set("Content-Length", strconv.Itoa(len(signinReturnPage)))
		h.Set("Content-Type", "text/html; charset=utf-8")
		h.Set("Content-Security-Policy", "default-src 'none'")
		h.Set("Cache-Control", "no-store")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Connection", "close")
		_, _ = io.WriteString(w, signinReturnPage)
		_ = http.NewResponseController(w).Flush()
		address := "http://localhost:" + port + req.URL.RequestURI()
		go func() {
			defer done()
			ctx, cancel := context.WithTimeout(ctx, agentSigninTimeout)
			defer cancel()
			take(ctx, address)
		}()
	})
	r.mu.Lock()
	r.owner, r.done = owner, done
	r.mu.Unlock()
	context.AfterFunc(lifetime, done)
	go func() { _ = srv.Serve(ln) }()
	return nil
}

func (r *signinReturn) stop() { r.stopIf(func(signinOwner) bool { return true }) }

// ended stops awaiting the sign-in of the agent target.
func (r *signinReturn) ended(target string) {
	r.stopIf(func(o signinOwner) bool { return o.target == target })
}

// keepOnly stops awaiting any sign-in but signinID.
func (r *signinReturn) keepOnly(signinID string) {
	r.stopIf(func(o signinOwner) bool { return o.signinID != signinID })
}

func (r *signinReturn) stopIf(which func(signinOwner) bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.done != nil && which(r.owner) {
		r.done()
		r.done = nil
	}
}

const signinReturnPage = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>HerdrUp</title><p>You can close this page.`
