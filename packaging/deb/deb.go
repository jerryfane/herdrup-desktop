package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	_ "embed"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	arMagic            = "!<arch>\n"
	arHeaderSize       = 60
	appArmorProfileDST = "/etc/apparmor.d/herdrup"
)

//go:embed apparmor/herdrup
var appArmorProfile []byte

//go:embed postinst
var postinstScript []byte

//go:embed postrm
var postrmScript []byte

type arMember struct {
	name string
	data []byte
}

// addAppArmor rewrites the Debian package at path to include herdrup's
// AppArmor profile as a conffile along with postinst and postrm scripts that
// load and unload it when AppArmor is active.
func addAppArmor(path string) error {
	raw, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	out, err := addAppArmorBytes(raw)
	if err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".herdrup-deb-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := tmp.Write(out); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(0o644); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func addAppArmorBytes(raw []byte) ([]byte, error) {
	members, err := readAr(raw)
	if err != nil {
		return nil, err
	}
	var sawControl, sawData bool
	for i := range members {
		switch members[i].name {
		case "control.tar.gz":
			sawControl = true
			updated, err := updateControlTarGz(members[i].data)
			if err != nil {
				return nil, fmt.Errorf("control.tar.gz: %w", err)
			}
			members[i].data = updated
		case "data.tar.gz":
			sawData = true
			updated, err := updateDataTarGz(members[i].data)
			if err != nil {
				return nil, fmt.Errorf("data.tar.gz: %w", err)
			}
			members[i].data = updated
		}
	}
	if !sawControl {
		return nil, fmt.Errorf("missing control.tar.gz member")
	}
	if !sawData {
		return nil, fmt.Errorf("missing data.tar.gz member")
	}
	return writeAr(members), nil
}

func readAr(raw []byte) ([]arMember, error) {
	if len(raw) < len(arMagic) || string(raw[:len(arMagic)]) != arMagic {
		return nil, fmt.Errorf("not an ar archive")
	}
	pos := len(arMagic)
	var members []arMember
	for pos < len(raw) {
		if pos+arHeaderSize > len(raw) {
			return nil, fmt.Errorf("truncated ar header at offset %d", pos)
		}
		hdr := raw[pos : pos+arHeaderSize]
		if hdr[58] != '`' || hdr[59] != '\n' {
			return nil, fmt.Errorf("invalid ar header magic at offset %d", pos)
		}
		name := strings.TrimRight(strings.TrimRight(string(hdr[0:16]), " "), "/")
		sizeStr := strings.TrimSpace(string(hdr[48:58]))
		size, err := strconv.Atoi(sizeStr)
		if err != nil || size < 0 {
			return nil, fmt.Errorf("invalid ar member size %q for %q", sizeStr, name)
		}
		pos += arHeaderSize
		if pos+size > len(raw) {
			return nil, fmt.Errorf("truncated ar member %q", name)
		}
		data := append([]byte(nil), raw[pos:pos+size]...)
		members = append(members, arMember{name: name, data: data})
		pos += size
		if size%2 == 1 && pos < len(raw) {
			pos++
		}
	}
	return members, nil
}

func writeAr(members []arMember) []byte {
	var buf bytes.Buffer
	buf.WriteString(arMagic)
	now := time.Now().Unix()
	for _, m := range members {
		fmt.Fprintf(&buf, "%-16s%-12d%-6d%-6d%-8s%-10d`\n", m.name, now, 0, 0, "100644", len(m.data))
		buf.Write(m.data)
		if len(m.data)%2 == 1 {
			buf.WriteByte('\n')
		}
	}
	return buf.Bytes()
}

type tarEntry struct {
	hdr  tar.Header
	body []byte
}

func readTarGz(raw []byte) ([]tarEntry, error) {
	gz, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	var entries []tarEntry
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		var body []byte
		if hdr.Size > 0 {
			body, err = io.ReadAll(tr)
			if err != nil {
				return nil, err
			}
		}
		entries = append(entries, tarEntry{hdr: *hdr, body: body})
	}
	return entries, nil
}

func writeTarGz(entries []tarEntry) ([]byte, error) {
	var buf bytes.Buffer
	gz, err := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	if err != nil {
		return nil, err
	}
	tw := tar.NewWriter(gz)
	for _, e := range entries {
		hdr := e.hdr
		if hdr.Typeflag == tar.TypeReg || hdr.Typeflag == tar.TypeRegA {
			hdr.Size = int64(len(e.body))
		}
		if err := tw.WriteHeader(&hdr); err != nil {
			return nil, err
		}
		if len(e.body) > 0 {
			if _, err := tw.Write(e.body); err != nil {
				return nil, err
			}
		}
	}
	if err := tw.Close(); err != nil {
		return nil, err
	}
	if err := gz.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func normTarName(name string) string {
	return strings.TrimPrefix(strings.TrimSuffix(name, "/"), "./")
}

func rootFileEntry(name string, mode int64, body []byte) tarEntry {
	return tarEntry{
		hdr: tar.Header{
			Typeflag: tar.TypeReg,
			Name:     "./" + name,
			Mode:     mode,
			Size:     int64(len(body)),
			ModTime:  time.Now(),
			Uname:    "root",
			Gname:    "root",
		},
		body: body,
	}
}

func rootDirEntry(name string) tarEntry {
	return tarEntry{
		hdr: tar.Header{
			Typeflag: tar.TypeDir,
			Name:     "./" + name + "/",
			Mode:     0o755,
			ModTime:  time.Now(),
			Uname:    "root",
			Gname:    "root",
		},
	}
}

func updateDataTarGz(raw []byte) ([]byte, error) {
	entries, err := readTarGz(raw)
	if err != nil {
		return nil, err
	}
	seen := make(map[string]bool, len(entries))
	kept := make([]tarEntry, 0, len(entries)+3)
	for _, e := range entries {
		norm := normTarName(e.hdr.Name)
		if norm == "etc/apparmor.d/herdrup" {
			continue
		}
		seen[norm] = true
		kept = append(kept, e)
	}
	for _, dir := range []string{"etc", "etc/apparmor.d"} {
		if !seen[dir] {
			kept = append(kept, rootDirEntry(dir))
		}
	}
	kept = append(kept, rootFileEntry("etc/apparmor.d/herdrup", 0o644, appArmorProfile))
	return writeTarGz(kept)
}

func updateControlTarGz(raw []byte) ([]byte, error) {
	entries, err := readTarGz(raw)
	if err != nil {
		return nil, err
	}
	var conffiles []string
	kept := make([]tarEntry, 0, len(entries)+3)
	for _, e := range entries {
		switch normTarName(e.hdr.Name) {
		case "conffiles":
			for _, line := range strings.Split(string(e.body), "\n") {
				line = strings.TrimSpace(line)
				if line != "" && line != appArmorProfileDST {
					conffiles = append(conffiles, line)
				}
			}
		case "postinst", "postrm":
			// Ours, when the package was already rewritten. Any other script would be lost.
			if !bytes.Equal(e.body, postinstScript) && !bytes.Equal(e.body, postrmScript) {
				return nil, fmt.Errorf("the package already has its own %s; merge it with ours", normTarName(e.hdr.Name))
			}
		default:
			kept = append(kept, e)
		}
	}
	conffiles = append(conffiles, appArmorProfileDST)
	conffilesBody := []byte(strings.Join(conffiles, "\n") + "\n")
	kept = append(kept,
		rootFileEntry("conffiles", 0o644, conffilesBody),
		rootFileEntry("postinst", 0o755, postinstScript),
		rootFileEntry("postrm", 0o755, postrmScript),
	)
	return writeTarGz(kept)
}
