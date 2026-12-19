package main

// Fixes the length that players read from an MP3 made of several encoded
// segments glued together, as OpenRouter's Kokoro speech endpoint returns
// for longer text. Ported from iOS Sources/HerdrKit/MP3StreamHeader.swift.
//
// Every segment starts with its own Xing/Info frame. Players (AVAudioPlayer,
// WebKit/Chromium HTMLAudioElement) trust the first one, so a 34 s reply
// reports the first segment's 2–5 s as its duration and clamps playback
// progress to it. normalizeMP3ForPlayback rewrites the first Xing/Info
// frame's frame count, byte count and seek table to cover the whole stream.
// Audio frames are never touched; anything that is not a Layer III stream
// led by a Xing/Info frame comes back unchanged.

import "encoding/binary"

// mp3Scan is what a frame walk of an MP3 stream found.
type mp3Scan struct {
	firstFrameOffset int
	leadingTagOffset int // -1 if the first frame does not carry a Xing/Info tag
	audioFrames      int // frames after the leading Xing/Info frame
	streamBytes      int // bytes from the first frame to the end of the last whole frame
	tagFrames        int // Xing/Info frames found anywhere in the stream
	sampleRate       int
	samplesPerFrame  int
}

// duration returns the playing time of the audio frames in seconds.
func (s mp3Scan) duration() float64 {
	if s.sampleRate <= 0 {
		return 0
	}
	return float64(s.audioFrames*s.samplesPerFrame) / float64(s.sampleRate)
}

type mp3FrameHeader struct {
	length          int
	sampleRate      int
	samplesPerFrame int
	sideInfoLength  int
}

var (
	mp3MPEG1Rates = [16]int{0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0}
	mp3MPEG2Rates = [16]int{0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0}
	mp3BaseRates  = [3]int{44100, 48000, 32000}
)

func parseMP3FrameHeader(b []byte, i int) (mp3FrameHeader, bool) {
	if i < 0 || i+4 > len(b) || b[i] != 0xFF || b[i+1]&0xE0 != 0xE0 {
		return mp3FrameHeader{}, false
	}
	version := (b[i+1] >> 3) & 0x3 // 0: MPEG 2.5, 2: MPEG 2, 3: MPEG 1
	layer := (b[i+1] >> 1) & 0x3   // 1: Layer III
	bitrateIndex := int(b[i+2] >> 4)
	rateIndex := int((b[i+2] >> 2) & 0x3)
	padding := int((b[i+2] >> 1) & 0x1)
	mono := (b[i+3] >> 6) == 0x3
	if version == 1 || layer != 1 || bitrateIndex == 0 || bitrateIndex == 15 || rateIndex == 3 {
		return mp3FrameHeader{}, false
	}
	mpeg1 := version == 3
	var kbps int
	if mpeg1 {
		kbps = mp3MPEG1Rates[bitrateIndex]
	} else {
		kbps = mp3MPEG2Rates[bitrateIndex]
	}
	baseRate := mp3BaseRates[rateIndex]
	var sampleRate int
	switch version {
	case 3:
		sampleRate = baseRate
	case 2:
		sampleRate = baseRate / 2
	default:
		sampleRate = baseRate / 4
	}
	samplesPerFrame := 576
	frameScale := 72
	sideInfo := 17
	if mpeg1 {
		samplesPerFrame = 1152
		frameScale = 144
		if mono {
			sideInfo = 17
		} else {
			sideInfo = 32
		}
	} else if mono {
		sideInfo = 9
	}
	length := frameScale*kbps*1000/sampleRate + padding
	if length <= 4 {
		return mp3FrameHeader{}, false
	}
	return mp3FrameHeader{
		length:          length,
		sampleRate:      sampleRate,
		samplesPerFrame: samplesPerFrame,
		sideInfoLength:  sideInfo,
	}, true
}

func mp3HasTag(b []byte, i int) bool {
	if i < 0 || i+8 > len(b) {
		return false
	}
	return (b[i] == 'X' && b[i+1] == 'i' && b[i+2] == 'n' && b[i+3] == 'g') ||
		(b[i] == 'I' && b[i+1] == 'n' && b[i+2] == 'f' && b[i+3] == 'o')
}

// mp3ID3v2Length returns the length of a leading ID3v2 tag (header, synchsafe
// size, optional footer), or 0.
func mp3ID3v2Length(b []byte) int {
	if len(b) < 10 || b[0] != 'I' || b[1] != 'D' || b[2] != '3' {
		return 0
	}
	size := (int(b[6]&0x7F) << 21) | (int(b[7]&0x7F) << 14) | (int(b[8]&0x7F) << 7) | int(b[9]&0x7F)
	footer := 0
	if b[5]&0x10 != 0 {
		footer = 10
	}
	total := 10 + size + footer
	if total > len(b) {
		return len(b)
	}
	return total
}

func mp3Resync(b []byte, start int, first mp3FrameHeader) (int, bool) {
	for i := start; i+4 <= len(b); i++ {
		h, ok := parseMP3FrameHeader(b, i)
		if !ok || h.sampleRate != first.sampleRate || h.samplesPerFrame != first.samplesPerFrame {
			continue
		}
		next := i + h.length
		if next == len(b) {
			return i, true
		}
		if _, ok := parseMP3FrameHeader(b, next); ok {
			return i, true
		}
	}
	return 0, false
}

// scanMP3 walks the MPEG Layer III audio frames of data. Returns ok=false
// when data does not start (after an optional ID3v2 tag) with a Layer III
// frame header.
func scanMP3(data []byte) (mp3Scan, bool) {
	offset := mp3ID3v2Length(data)
	first, ok := parseMP3FrameHeader(data, offset)
	if !ok {
		return mp3Scan{}, false
	}
	firstOffset := offset
	result := mp3Scan{
		firstFrameOffset: firstOffset,
		leadingTagOffset: -1,
		sampleRate:       first.sampleRate,
		samplesPerFrame:  first.samplesPerFrame,
	}
	isFirst := true
	for offset < len(data) {
		header, ok := parseMP3FrameHeader(data, offset)
		if !ok || header.sampleRate != first.sampleRate || header.samplesPerFrame != first.samplesPerFrame {
			next, found := mp3Resync(data, offset+1, first)
			if !found {
				break
			}
			offset = next
			continue
		}
		if offset+header.length > len(data) {
			break
		}
		tag := offset + 4 + header.sideInfoLength
		isTag := mp3HasTag(data, tag)
		if isTag {
			result.tagFrames++
		}
		if isFirst && isTag {
			result.leadingTagOffset = tag
		} else {
			result.audioFrames++
		}
		isFirst = false
		offset += header.length
		result.streamBytes = offset - firstOffset
	}
	return result, true
}

// normalizeMP3ForPlayback rewrites the leading Xing/Info frame's frame count,
// byte count, and seek table to cover the whole stream when multiple Xing/Info
// segments are glued together. Returns the normalized bytes (or data itself if
// unchanged) and the scanned duration in seconds (0 if not an MP3).
func normalizeMP3ForPlayback(data []byte) ([]byte, float64) {
	scan, ok := scanMP3(data)
	if !ok {
		return data, 0
	}
	if scan.leadingTagOffset < 0 || scan.tagFrames <= 1 {
		return data, scan.duration()
	}
	out := make([]byte, len(data))
	copy(out, data)
	tag := scan.leadingTagOffset
	flags := binary.BigEndian.Uint32(out[tag+4 : tag+8])
	field := tag + 8
	if flags&0x1 != 0 && field+4 <= len(out) {
		binary.BigEndian.PutUint32(out[field:field+4], clampUint32(scan.audioFrames))
		field += 4
	}
	if flags&0x2 != 0 && field+4 <= len(out) {
		binary.BigEndian.PutUint32(out[field:field+4], clampUint32(scan.streamBytes))
		field += 4
	}
	if flags&0x4 != 0 && field+100 <= len(out) {
		// Linear TOC: byte position grows with time.
		for i := range 100 {
			out[field+i] = byte(i * 256 / 100)
		}
	}
	return out, scan.duration()
}

func clampUint32(v int) uint32 {
	if v <= 0 {
		return 0
	}
	return uint32(v)
}
