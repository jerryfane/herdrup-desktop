package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"image"
	"image/png"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/siteproxy"
)

// webImageSite serves example.com over TLS on this computer. The client it
// returns reaches the site through dial and every other host as the app does.
func webImageSite(t *testing.T, handler http.HandlerFunc, dial func(ctx context.Context, network, addr string) (net.Conn, error)) *http.Client {
	t.Helper()
	srv := httptest.NewTLSServer(handler)
	t.Cleanup(srv.Close)
	client := newWebImageClient(func(ctx context.Context, network, addr string) (net.Conn, error) {
		if addr == "example.com:443" {
			return dial(ctx, network, srv.Listener.Addr().String())
		}
		return siteproxy.PublicDialer().DialContext(ctx, network, addr)
	})
	client.Transport.(*http.Transport).TLSClientConfig = srv.Client().Transport.(*http.Transport).TLSClientConfig
	return client
}

func webImagePNG(t *testing.T) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewGray(image.Rect(0, 0, 3, 2))); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestWebImageFetchRules(t *testing.T) {
	picture := webImagePNG(t)
	huge := bytes.Clone(picture)
	binary.BigEndian.PutUint32(huge[16:], 10_000)
	binary.BigEndian.PutUint32(huge[20:], 5_001)
	// The header's checksum, so that only the size is wrong.
	binary.BigEndian.PutUint32(huge[29:], crc32.ChecksumIEEE(huge[12:29]))
	var sent atomic.Int64
	client := webImageSite(t, func(w http.ResponseWriter, r *http.Request) {
		for _, name := range []string{"Cookie", "Referer", "Authorization"} {
			if r.Header.Get(name) != "" {
				t.Errorf("%s: sent %s %q", r.URL, name, r.Header.Get(name))
			}
		}
		// What the site says about the file does not count.
		w.Header().Set("Content-Type", "image/png")
		switch r.URL.Path {
		case "/hop":
			n, _ := strconv.Atoi(r.URL.Query().Get("n"))
			to := "/a.png"
			if n > 1 {
				to = "/hop?n=" + strconv.Itoa(n-1)
			}
			http.SetCookie(w, &http.Cookie{Name: "seen", Value: "1"})
			http.Redirect(w, r, to, http.StatusFound)
		case "/to":
			http.Redirect(w, r, r.URL.Query().Get("u"), http.StatusFound)
		case "/a.png":
			w.Header().Set("Content-Type", "text/plain")
			_, _ = w.Write(picture)
		case "/endless":
			_, _ = w.Write(picture)
			block := make([]byte, 64*1024)
			for sent.Load() < 4*maxWebImageBytes {
				n, err := w.Write(block)
				if err != nil {
					return
				}
				sent.Add(int64(n))
			}
		case "/declared":
			w.Header().Set("Content-Length", strconv.Itoa(maxWebImageBytes+1))
			_, _ = w.Write(picture)
		case "/huge":
			_, _ = w.Write(huge)
		case "/svg":
			_, _ = w.Write([]byte(`<svg xmlns="http://www.w3.org/2000/svg" width="3" height="2"/>`))
		case "/html":
			_, _ = w.Write([]byte("<!doctype html><img src=a.png>"))
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write(picture)
		}
	}, (&net.Dialer{}).DialContext)

	for address, want := range map[string]error{
		"/a.png":                         nil,
		"/hop?n=5":                       nil,
		"/hop?n=6":                       errWebImageRedirects,
		"/endless":                       errWebImageTooLarge,
		"/declared":                      errWebImageTooLarge,
		"/huge":                          errWebImageTooLarge,
		"/svg":                           errWebImageFormat,
		"/html":                          errWebImageFormat,
		"/missing":                       errWebImageFailed,
		"/to?u=http://example.com/a.png": errWebImageAddress,
		"/to?u=https://user:pw@example.com/a.png": errWebImageAddress,
		"/to?u=https://printer.local/a.png":       errWebImageAddress,
		"/to?u=https://192.168.1.5/a.png":         errWebImageAddress,
		"/to?u=https://[::1]/a.png":               errWebImageAddress,
	} {
		got, err := fetchWebImage(t.Context(), client, "https://example.com"+address)
		if !errors.Is(err, want) {
			t.Errorf("%s: error %v, want %v", address, err, want)
		}
		if want == nil && (got.Mime != "image/png" || got.Width != 3 || got.Height != 2 || !got.Full ||
			got.DataBase64 != base64.StdEncoding.EncodeToString(picture)) {
			t.Errorf("%s: got %+v", address, got)
		}
	}
	if n := sent.Load(); n >= 4*maxWebImageBytes {
		t.Errorf("read on to the end of an endless answer: %d bytes", n)
	}
}

func TestWebImageRefusesPrivateHosts(t *testing.T) {
	var asked atomic.Int32
	// The name example.com leads to this computer: the dialer sees where it leads.
	client := webImageSite(t, func(http.ResponseWriter, *http.Request) { asked.Add(1) }, siteproxy.PublicDialer().DialContext)
	for _, address := range []string{
		"https://example.com/a.png",
		"https://localhost/a.png", "https://app.LOCALHOST./a.png", "https://printer.local/a.png", "https://db.internal/a.png",
		"https://127.0.0.1/a.png", "https://10.0.0.1/a.png", "https://172.16.0.1/a.png", "https://169.254.169.254/a.png",
		"https://[::1]/a.png", "https://[fe80::1]/a.png", "https://[fd00::1]/a.png", "https://[::ffff:192.168.1.5]/a.png",
		"http://example.com/a.png", "https://user:pw@example.com/a.png", "https:///a.png", "file:///etc/hosts",
	} {
		if _, err := fetchWebImage(t.Context(), client, address); !errors.Is(err, errWebImageAddress) {
			t.Errorf("%s: error %v, want %v", address, err, errWebImageAddress)
		}
	}
	if asked.Load() != 0 {
		t.Error("a private address was asked")
	}
}

func TestWebImageTimeout(t *testing.T) {
	client := webImageSite(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("\x89PNG"))
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}, (&net.Dialer{}).DialContext)
	client.Timeout = 200 * time.Millisecond
	if _, err := fetchWebImage(t.Context(), client, "https://example.com/slow.png"); !errors.Is(err, errWebImageTimeout) {
		t.Fatalf("error %v, want %v", err, errWebImageTimeout)
	}
}

func TestWebImageReadsWebPSize(t *testing.T) {
	webp := func(chunk, body string) []byte {
		return []byte("RIFF\x40\x00\x00\x00WEBP" + chunk + "\x20\x00\x00\x00" + body + strings.Repeat("\x00", 16))
	}
	for name, c := range map[string]struct {
		data          []byte
		width, height uint32
		err           error
	}{
		"extended": {webp("VP8X", "\x00\x00\x00\x00\x02\x01\x00\x01\x00\x00"), 259, 2, nil},
		"lossless": {webp("VP8L", "\x2f\x02\x41\x00\x00"), 259, 2, nil},
		"lossy":    {webp("VP8 ", "\x00\x00\x00\x9d\x01\x2a\x03\x01\x02\x00"), 259, 2, nil},
		"too many": {webp("VP8X", "\x00\x00\x00\x00\xff\xff\x00\xff\xff\x00"), 0, 0, errWebImageTooLarge},
		"unknown":  {webp("JUNK", ""), 0, 0, errWebImageFormat},
		"cut off":  {[]byte("RIFF\x40\x00\x00\x00WEBPVP8X"), 0, 0, errWebImageFormat},
	} {
		_, width, height, err := webImageSize(c.data)
		if width != c.width || height != c.height || !errors.Is(err, c.err) {
			t.Errorf("%s: %dx%d, %v; want %dx%d, %v", name, width, height, err, c.width, c.height, c.err)
		}
	}
}
