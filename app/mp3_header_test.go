package main

import (
	"bytes"
	"encoding/binary"
	"math"
	"math/rand"
	"testing"
)

type testMP3Spec struct {
	version      byte // 0: MPEG 2.5, 2: MPEG 2, 3: MPEG 1
	bitrateIndex byte // 1..14
	rateIndex    byte // 0..2
	padding      byte // 0 or 1
	mono         bool
}

func makeMP3Frame(spec testMP3Spec, fill byte) []byte {
	b1 := byte(0xE0) | ((spec.version & 0x3) << 3) | (1 << 1) // Layer III
	b2 := ((spec.bitrateIndex & 0xF) << 4) | ((spec.rateIndex & 0x3) << 2) | ((spec.padding & 0x1) << 1)
	b3 := byte(0x00)
	if spec.mono {
		b3 = 0xC0
	}
	hdrBytes := []byte{0xFF, b1, b2, b3}
	hdr, ok := parseMP3FrameHeader(hdrBytes, 0)
	if !ok {
		panic("invalid test MP3 spec")
	}
	frame := make([]byte, hdr.length)
	copy(frame, hdrBytes)
	for i := 4; i < len(frame); i++ {
		frame[i] = fill
	}
	return frame
}

func makeXingFrame(spec testMP3Spec, tagID string, flags uint32, frames, totalBytes uint32) []byte {
	frame := makeMP3Frame(spec, 0x00)
	hdr, _ := parseMP3FrameHeader(frame, 0)
	tag := 4 + hdr.sideInfoLength
	if tag+8 > len(frame) {
		panic("frame too small for Xing header")
	}
	copy(frame[tag:tag+4], tagID)
	binary.BigEndian.PutUint32(frame[tag+4:tag+8], flags)
	field := tag + 8
	if flags&0x1 != 0 && field+4 <= len(frame) {
		binary.BigEndian.PutUint32(frame[field:field+4], frames)
		field += 4
	}
	if flags&0x2 != 0 && field+4 <= len(frame) {
		binary.BigEndian.PutUint32(frame[field:field+4], totalBytes)
		field += 4
	}
	if flags&0x4 != 0 && field+100 <= len(frame) {
		for i := range 100 {
			frame[field+i] = byte(255 - i)
		}
	}
	return frame
}

func makeID3v2Tag(payloadLen int, footer bool) []byte {
	flags := byte(0)
	footerLen := 0
	if footer {
		flags = 0x10
		footerLen = 10
	}
	out := make([]byte, 10+payloadLen+footerLen)
	copy(out[0:3], "ID3")
	out[3] = 4 // v2.4
	out[5] = flags
	out[6] = byte((payloadLen >> 21) & 0x7F)
	out[7] = byte((payloadLen >> 14) & 0x7F)
	out[8] = byte((payloadLen >> 7) & 0x7F)
	out[9] = byte(payloadLen & 0x7F)
	return out
}

func TestMP3NormalizeGluedKokoroSegments(t *testing.T) {
	// MPEG 2 Layer III 24 kHz mono (what Kokoro returns via OpenRouter):
	// version=2 (MPEG 2), rateIndex=1 (48000/2 = 24000 Hz), bitrateIndex=12 (128 kbps), mono=true.
	spec := testMP3Spec{version: 2, bitrateIndex: 12, rateIndex: 1, mono: true}
	var seg1, seg2 []byte
	seg1 = append(seg1, makeXingFrame(spec, "Xing", 0x7, 10, 3840)...)
	for i := range 10 {
		seg1 = append(seg1, makeMP3Frame(spec, byte(0x10+i))...)
	}
	seg2 = append(seg2, makeXingFrame(spec, "Info", 0x7, 20, 7680)...)
	for i := range 20 {
		seg2 = append(seg2, makeMP3Frame(spec, byte(0x40+i))...)
	}
	glued := append(append([]byte{}, seg1...), seg2...)

	norm, dur := normalizeMP3ForPlayback(glued)
	if len(norm) != len(glued) {
		t.Fatalf("len=%d, want %d", len(norm), len(glued))
	}
	// Total audio frames after leading Xing: 10 (seg1) + 1 (seg2 Info) + 20 (seg2) = 31.
	wantFrames := uint32(31)
	wantDur := float64(31*576) / 24000.0
	if math.Abs(dur-wantDur) > 1e-9 {
		t.Fatalf("duration=%v, want %v", dur, wantDur)
	}
	scan, ok := scanMP3(norm)
	if !ok {
		t.Fatal("scanMP3(norm) failed")
	}
	if scan.audioFrames != int(wantFrames) || scan.streamBytes != len(glued) || scan.tagFrames != 2 {
		t.Fatalf("scan=%+v, want audioFrames=%d streamBytes=%d tagFrames=2", scan, wantFrames, len(glued))
	}
	tag := scan.leadingTagOffset
	gotFrames := binary.BigEndian.Uint32(norm[tag+8 : tag+12])
	gotBytes := binary.BigEndian.Uint32(norm[tag+12 : tag+16])
	if gotFrames != wantFrames || gotBytes != uint32(len(glued)) {
		t.Fatalf("rewritten Xing frames=%d bytes=%d, want %d %d", gotFrames, gotBytes, wantFrames, len(glued))
	}
	// TOC was rewritten linearly.
	for i := range 100 {
		if norm[tag+16+i] != byte(i*256/100) {
			t.Fatalf("TOC[%d]=%d, want %d", i, norm[tag+16+i], byte(i*256/100))
		}
	}
	// Audio frames after the leading Xing frame are byte-for-byte untouched.
	firstFrameLen := len(makeMP3Frame(spec, 0))
	if !bytes.Equal(norm[firstFrameLen:], glued[firstFrameLen:]) {
		t.Fatal("audio frames after leading Xing frame were modified")
	}
}

func TestMP3NormalizeSingleSegmentUnchanged(t *testing.T) {
	spec := testMP3Spec{version: 3, bitrateIndex: 9, rateIndex: 0, mono: false} // MPEG1 44.1kHz 128kbps stereo
	var data []byte
	data = append(data, makeID3v2Tag(32, true)...)
	data = append(data, makeXingFrame(spec, "Xing", 0x7, 4, 2000)...)
	for range 4 {
		data = append(data, makeMP3Frame(spec, 0x55)...)
	}
	norm, dur := normalizeMP3ForPlayback(data)
	if !bytes.Equal(norm, data) {
		t.Fatal("single-segment MP3 was modified")
	}
	wantDur := float64(4*1152) / 44100.0
	if math.Abs(dur-wantDur) > 1e-9 {
		t.Fatalf("duration=%v, want %v", dur, wantDur)
	}
}

func TestMP3NormalizeNonMP3Unchanged(t *testing.T) {
	for _, sample := range [][]byte{nil, {}, []byte("RIFF\x00\x00\x00\x00WAVE"), []byte("ID3\x04\x00\x00\x00\x00\x00\x04test")} {
		norm, dur := normalizeMP3ForPlayback(sample)
		if !bytes.Equal(norm, sample) || dur != 0 {
			t.Fatalf("sample %q: got norm=%q dur=%v", sample, norm, dur)
		}
	}
}

func TestMP3NormalizeResyncsPastInterSegmentID3(t *testing.T) {
	spec := testMP3Spec{version: 3, bitrateIndex: 9, rateIndex: 0, mono: true}
	var data []byte
	data = append(data, makeXingFrame(spec, "Xing", 0x3, 2, 1000)...)
	data = append(data, makeMP3Frame(spec, 0x11)...)
	data = append(data, makeMP3Frame(spec, 0x22)...)
	// Inter-segment ID3 tag between Kokoro segments.
	data = append(data, makeID3v2Tag(16, false)...)
	data = append(data, makeXingFrame(spec, "Xing", 0x3, 3, 1500)...)
	data = append(data, makeMP3Frame(spec, 0x33)...)
	data = append(data, makeMP3Frame(spec, 0x44)...)
	data = append(data, makeMP3Frame(spec, 0x55)...)

	norm, dur := normalizeMP3ForPlayback(data)
	scan, ok := scanMP3(norm)
	if !ok {
		t.Fatal("scanMP3 failed")
	}
	// 2 audio frames + 1 second Xing + 3 audio frames = 6
	if scan.audioFrames != 6 || scan.tagFrames != 2 {
		t.Fatalf("scan=%+v, want audioFrames=6 tagFrames=2", scan)
	}
	wantDur := float64(6*1152) / 44100.0
	if math.Abs(dur-wantDur) > 1e-9 {
		t.Fatalf("dur=%v, want %v", dur, wantDur)
	}
}

// Seeded 300-case property test covering valid glued MP3s, single-segment MP3s,
// ID3v2 headers/footers, inter-segment garbage, truncated tails, and random fuzz bytes.
func TestMP3StreamHeaderProperties(t *testing.T) {
	rng := rand.New(rand.NewSource(20261219))
	versions := []byte{0, 2, 3}
	tagIDs := []string{"Xing", "Info"}

	for tc := range 300 {
		switch tc % 5 {
		case 0, 1, 2:
			// Valid glued multi-segment (or single-segment) MP3 with varying headers and flags.
			version := versions[rng.Intn(len(versions))]
			rateIndex := byte(rng.Intn(3))
			mono := rng.Intn(2) == 0
			// Pick a bitrate index large enough for Xing+frames+bytes+TOC (160+ bytes):
			// MPEG1: index >= 7 (96 kbps -> >=313B), MPEG2/2.5: index >= 10 (96 kbps -> >=288B).
			minBitrate := 10
			if version == 3 {
				minBitrate = 7
			}
			bitrateIndex := byte(minBitrate + rng.Intn(15-minBitrate))
			spec := testMP3Spec{
				version:      version,
				bitrateIndex: bitrateIndex,
				rateIndex:    rateIndex,
				padding:      byte(rng.Intn(2)),
				mono:         mono,
			}

			var data []byte
			if rng.Intn(2) == 0 {
				data = append(data, makeID3v2Tag(rng.Intn(64), rng.Intn(2) == 0)...)
			}
			firstOffset := len(data)
			segments := 1 + rng.Intn(4) // 1..4 segments
			flags := uint32(rng.Intn(8))
			hasLeadingTag := rng.Intn(5) != 0 // 80% have leading Xing/Info
			expectedAudioFrames := 0
			expectedTagFrames := 0
			for s := range segments {
				if s > 0 && rng.Intn(3) == 0 {
					// Insert non-sync inter-segment junk (no 0xFF bytes so it won't falsely sync).
					junkLen := 1 + rng.Intn(20)
					for range junkLen {
						data = append(data, byte(rng.Intn(0xFE)))
					}
				}
				segFrames := 2 + rng.Intn(5)
				if s == 0 && hasLeadingTag {
					data = append(data, makeXingFrame(spec, tagIDs[rng.Intn(2)], flags, uint32(segFrames), 1234)...)
					expectedTagFrames++
				} else if s > 0 && rng.Intn(4) != 0 {
					data = append(data, makeXingFrame(spec, tagIDs[rng.Intn(2)], flags, uint32(segFrames), 1234)...)
					expectedTagFrames++
					expectedAudioFrames++
				}
				for range segFrames {
					fSpec := spec
					fSpec.padding = byte(rng.Intn(2))
					data = append(data, makeMP3Frame(fSpec, byte(0x20+rng.Intn(200)))...)
					expectedAudioFrames++
				}
			}
			// Optionally append a truncated trailing frame.
			truncatedTail := 0
			if rng.Intn(4) == 0 {
				tail := makeMP3Frame(spec, 0x77)
				cut := 1 + rng.Intn(len(tail)-1)
				data = append(data, tail[:cut]...)
				truncatedTail = cut
			}

			norm, dur := normalizeMP3ForPlayback(data)
			if len(norm) != len(data) {
				t.Fatalf("case %d: len changed %d -> %d", tc, len(data), len(norm))
			}
			scan1, ok1 := scanMP3(data)
			scan2, ok2 := scanMP3(norm)
			if !ok1 || !ok2 {
				t.Fatalf("case %d: scan failed ok1=%v ok2=%v", tc, ok1, ok2)
			}
			if scan1 != scan2 {
				t.Fatalf("case %d: scan changed after normalize: %+v vs %+v", tc, scan1, scan2)
			}
			if scan1.audioFrames != expectedAudioFrames {
				t.Fatalf("case %d: audioFrames=%d want %d", tc, scan1.audioFrames, expectedAudioFrames)
			}
			if scan1.tagFrames != expectedTagFrames {
				t.Fatalf("case %d: tagFrames=%d want %d", tc, scan1.tagFrames, expectedTagFrames)
			}
			if scan1.streamBytes != len(data)-firstOffset-truncatedTail {
				t.Fatalf("case %d: streamBytes=%d want %d", tc, scan1.streamBytes, len(data)-firstOffset-truncatedTail)
			}
			if math.Abs(dur-scan1.duration()) > 1e-12 {
				t.Fatalf("case %d: dur=%v want %v", tc, dur, scan1.duration())
			}

			if !hasLeadingTag || expectedTagFrames <= 1 {
				if !bytes.Equal(norm, data) {
					t.Fatalf("case %d: expected unchanged bytes when leadingTag=%v tagFrames=%d", tc, hasLeadingTag, expectedTagFrames)
				}
			} else {
				// Leading Xing fields must match scan totals; everything after first frame must be untouched.
				tag := scan1.leadingTagOffset
				field := tag + 8
				if flags&0x1 != 0 {
					got := binary.BigEndian.Uint32(norm[field : field+4])
					if got != uint32(expectedAudioFrames) {
						t.Fatalf("case %d: Xing frames=%d want %d", tc, got, expectedAudioFrames)
					}
					field += 4
				}
				if flags&0x2 != 0 {
					got := binary.BigEndian.Uint32(norm[field : field+4])
					if got != uint32(scan1.streamBytes) {
						t.Fatalf("case %d: Xing bytes=%d want %d", tc, got, scan1.streamBytes)
					}
					field += 4
				}
				if flags&0x4 != 0 && field+100 <= len(norm) {
					for i := range 100 {
						if norm[field+i] != byte(i*256/100) {
							t.Fatalf("case %d: TOC[%d]=%d want %d", tc, i, norm[field+i], byte(i*256/100))
						}
					}
				}
				hdr, _ := parseMP3FrameHeader(data, firstOffset)
				afterFirst := firstOffset + hdr.length
				if !bytes.Equal(norm[afterFirst:], data[afterFirst:]) {
					t.Fatalf("case %d: bytes after first frame changed", tc)
				}
			}

		case 3:
			// Random fuzz bytes: must never panic, length preserved, duration >= 0 and finite.
			n := rng.Intn(512)
			fuzz := make([]byte, n)
			for i := range fuzz {
				fuzz[i] = byte(rng.Intn(256))
			}
			norm, dur := normalizeMP3ForPlayback(fuzz)
			if len(norm) != len(fuzz) {
				t.Fatalf("case %d (fuzz): len changed %d -> %d", tc, len(fuzz), len(norm))
			}
			if math.IsNaN(dur) || math.IsInf(dur, 0) || dur < 0 {
				t.Fatalf("case %d (fuzz): invalid duration %v", tc, dur)
			}

		case 4:
			// Boundary ID3v2 headers with malformed/oversized synchsafe sizes.
			buf := make([]byte, 10+rng.Intn(40))
			copy(buf, "ID3")
			for i := 3; i < len(buf); i++ {
				buf[i] = byte(rng.Intn(256))
			}
			norm, dur := normalizeMP3ForPlayback(buf)
			if len(norm) != len(buf) || math.IsNaN(dur) || math.IsInf(dur, 0) || dur < 0 {
				t.Fatalf("case %d (id3-fuzz): invalid result len=%d dur=%v", tc, len(norm), dur)
			}
		}
	}
}
