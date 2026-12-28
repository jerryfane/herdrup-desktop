package siteproxy

import (
	"bytes"
	"errors"
	"image"
	"image/draw"
	"image/png"
)

// CropPNG decodes a PNG screenshot captured by the native window (Page.CapturePage)
// and crops it strictly at our own coordinates (x, y, w, h) in pixels, clamping to
// the image bounds. Never trusts a page-supplied canvas.
func CropPNG(pngBytes []byte, x, y, w, h int) ([]byte, error) {
	if len(pngBytes) == 0 {
		return nil, errors.New("empty screenshot")
	}
	if w <= 0 || h <= 0 {
		return nil, errors.New("crop dimensions must be positive")
	}
	src, err := png.Decode(bytes.NewReader(pngBytes))
	if err != nil {
		return nil, err
	}
	bounds := src.Bounds()
	rect := image.Rect(bounds.Min.X+x, bounds.Min.Y+y, bounds.Min.X+x+w, bounds.Min.Y+y+h)
	clamped := rect.Intersect(bounds)
	if clamped.Empty() {
		return nil, errors.New("crop rect outside image bounds")
	}
	dst := image.NewNRGBA(image.Rect(0, 0, clamped.Dx(), clamped.Dy()))
	draw.Draw(dst, dst.Bounds(), src, clamped.Min, draw.Src)
	var out bytes.Buffer
	if err := png.Encode(&out, dst); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}
