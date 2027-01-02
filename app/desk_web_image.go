package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/siteproxy"
)

const (
	maxWebImageBytes     = 10 * 1024 * 1024
	maxWebImageRedirects = 5
	webImageTimeout      = 15 * time.Second
	// maxWebImagePixels is herdr's limit for a local reply image it decodes
	// (gram_thumbnail.rs MAX_SOURCE_PIXELS).
	maxWebImagePixels = 50_000_000
)

var (
	errWebImageAddress   = errors.New("HerdrUp does not load images from this address.")
	errWebImageRedirects = errors.New("The site redirects too many times.")
	errWebImageTooLarge  = errors.New("The image is too large to show.")
	errWebImageFormat    = errors.New("The file is not a PNG, JPEG, GIF or WebP image.")
	errWebImageTimeout   = errors.New("The site took too long to answer.")
	errWebImageFailed    = errors.New("The image could not be loaded.")
)

var webImageClient = newWebImageClient(siteproxy.PublicDialer().DialContext)

// ChatWebImage fetches a picture an agent's reply shows from the web, once the
// reader asks for it. The site gets no cookies, credentials or Referer, and
// nothing is kept on disk.
func (d *Desk) ChatWebImage(ctx context.Context, address string) (ChatReplyImage, error) {
	return fetchWebImage(ctx, webImageClient, address)
}

// newWebImageClient has no cookie jar and no system proxy: dial alone decides
// which addresses are reached.
func newWebImageClient(dial func(ctx context.Context, network, addr string) (net.Conn, error)) *http.Client {
	return &http.Client{
		Timeout: webImageTimeout,
		Transport: &http.Transport{
			DialContext: dial, ForceAttemptHTTP2: true, DisableKeepAlives: true, DisableCompression: true,
		},
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) > maxWebImageRedirects {
				return errWebImageRedirects
			}
			req.Header.Del("Referer")
			return checkWebImageURL(req.URL)
		},
	}
}

// checkWebImageURL refuses what the address alone shows to be wrong. The dialer
// refuses private addresses, written as numbers or behind a name.
func checkWebImageURL(u *url.URL) error {
	host := "." + strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if u.Scheme != "https" || host == "." || u.User != nil ||
		strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal") {
		return errWebImageAddress
	}
	return nil
}

func fetchWebImage(ctx context.Context, client *http.Client, address string) (ChatReplyImage, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return ChatReplyImage{}, errWebImageAddress
	}
	if err := checkWebImageURL(req.URL); err != nil {
		return ChatReplyImage{}, err
	}
	req.Header.Set("User-Agent", "HerdrUp")
	req.Header.Set("Accept", "image/png,image/jpeg,image/gif,image/webp")
	res, err := client.Do(req)
	if err != nil {
		return ChatReplyImage{}, webImageError(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return ChatReplyImage{}, errWebImageFailed
	}
	if res.ContentLength > maxWebImageBytes {
		return ChatReplyImage{}, errWebImageTooLarge
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, maxWebImageBytes+1))
	if err != nil {
		return ChatReplyImage{}, webImageError(err)
	}
	if len(data) > maxWebImageBytes {
		return ChatReplyImage{}, errWebImageTooLarge
	}
	format, width, height, err := webImageSize(data)
	if err != nil {
		return ChatReplyImage{}, err
	}
	return ChatReplyImage{
		Name: "image." + format, Mime: "image/" + format, Size: uint64(len(data)),
		Width: width, Height: height, DataBase64: base64.StdEncoding.EncodeToString(data), Full: true,
	}, nil
}

// webImageError words a failed request without the address in it.
func webImageError(err error) error {
	for _, known := range []error{errWebImageAddress, errWebImageRedirects} {
		if errors.Is(err, known) {
			return known
		}
	}
	if errors.Is(err, siteproxy.ErrNotPublic) {
		return errWebImageAddress
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return errWebImageTimeout
	}
	return errWebImageFailed
}

// webImageSize reads the format and size from the file's own first bytes,
// whatever the site calls it.
func webImageSize(data []byte) (format string, width, height uint32, err error) {
	switch http.DetectContentType(data) {
	case "image/png", "image/jpeg", "image/gif":
		cfg, name, err := image.DecodeConfig(bytes.NewReader(data))
		if err != nil {
			return "", 0, 0, errWebImageFormat
		}
		format, width, height = name, uint32(cfg.Width), uint32(cfg.Height)
	case "image/webp":
		format = "webp"
		width, height = webpSize(data)
	}
	if width == 0 || height == 0 {
		return "", 0, 0, errWebImageFormat
	}
	if uint64(width)*uint64(height) > maxWebImagePixels {
		return "", 0, 0, errWebImageTooLarge
	}
	return format, width, height, nil
}

// webpSize reads a WebP's size from its first chunk (RFC 9649), 0 when it has
// none: the standard library has no WebP decoder.
func webpSize(data []byte) (width, height uint32) {
	if len(data) < 30 {
		return 0, 0
	}
	switch string(data[12:16]) {
	case "VP8X":
		return 1 + (binary.LittleEndian.Uint32(data[24:]) & 0xffffff), 1 + (binary.LittleEndian.Uint32(data[26:]) >> 8)
	case "VP8L":
		if data[20] == 0x2f {
			bits := binary.LittleEndian.Uint32(data[21:])
			return 1 + bits&0x3fff, 1 + bits>>14&0x3fff
		}
	case "VP8 ":
		if data[23] == 0x9d && data[24] == 0x01 && data[25] == 0x2a {
			return uint32(binary.LittleEndian.Uint16(data[26:])) & 0x3fff, uint32(binary.LittleEndian.Uint16(data[28:])) & 0x3fff
		}
	}
	return 0, 0
}
