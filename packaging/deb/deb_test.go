package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func makeMinimalDeb(t *testing.T) string {
	t.Helper()
	controlTar, err := writeTarGz([]tarEntry{
		rootFileEntry("control", 0o644, []byte("Package: herdrup\nVersion: 0.1.2~preview.31\nArchitecture: amd64\nMaintainer: Test <test@example.com>\nDescription: test\n")),
		rootFileEntry("md5sums", 0o644, []byte("d41d8cd98f00b204e9800998ecf8427e  opt/herdrup/herdrup\n")),
	})
	if err != nil {
		t.Fatal(err)
	}
	dataTar, err := writeTarGz([]tarEntry{
		rootDirEntry("opt"),
		rootDirEntry("opt/herdrup"),
		rootFileEntry("opt/herdrup/herdrup", 0o755, []byte("#!/bin/sh\nexit 0\n")),
	})
	if err != nil {
		t.Fatal(err)
	}
	deb := writeAr([]arMember{
		{name: "debian-binary", data: []byte("2.0\n")},
		{name: "control.tar.gz", data: controlTar},
		{name: "data.tar.gz", data: dataTar},
	})
	path := filepath.Join(t.TempDir(), "herdrup_0.1.2~preview.31_amd64.deb")
	if err := os.WriteFile(path, deb, 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestAddAppArmorInstallsProfileConffileAndScripts(t *testing.T) {
	path := makeMinimalDeb(t)
	if err := addAppArmor(path); err != nil {
		t.Fatalf("addAppArmor: %v", err)
	}
	// Running twice must stay idempotent.
	if err := addAppArmor(path); err != nil {
		t.Fatalf("addAppArmor second pass: %v", err)
	}

	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	members, err := readAr(raw)
	if err != nil {
		t.Fatal(err)
	}
	byName := make(map[string][]byte, len(members))
	for _, m := range members {
		byName[m.name] = m.data
	}

	dataEntries, err := readTarGz(byName["data.tar.gz"])
	if err != nil {
		t.Fatal(err)
	}
	var profileEntry *tarEntry
	var profileCount int
	for i := range dataEntries {
		if normTarName(dataEntries[i].hdr.Name) == "etc/apparmor.d/herdrup" {
			profileEntry = &dataEntries[i]
			profileCount++
		}
	}
	if profileCount != 1 {
		t.Fatalf("profile entry count = %d, want 1", profileCount)
	}
	if profileEntry.hdr.Mode != 0o644 {
		t.Fatalf("profile mode = %o, want 644", profileEntry.hdr.Mode)
	}
	profileText := string(profileEntry.body)
	for _, want := range []string{"abi <abi/4.0>,", "profile herdrup /opt/herdrup/herdrup flags=(unconfined)", "userns,"} {
		if !strings.Contains(profileText, want) {
			t.Fatalf("profile missing %q:\n%s", want, profileText)
		}
	}

	ctrlEntries, err := readTarGz(byName["control.tar.gz"])
	if err != nil {
		t.Fatal(err)
	}
	ctrl := make(map[string]tarEntry, len(ctrlEntries))
	for _, e := range ctrlEntries {
		ctrl[normTarName(e.hdr.Name)] = e
	}
	cf, ok := ctrl["conffiles"]
	if !ok {
		t.Fatal("missing conffiles in control.tar.gz")
	}
	if got := strings.TrimSpace(string(cf.body)); got != "/etc/apparmor.d/herdrup" {
		t.Fatalf("conffiles = %q, want /etc/apparmor.d/herdrup", got)
	}
	for _, name := range []string{"postinst", "postrm"} {
		sc, ok := ctrl[name]
		if !ok {
			t.Fatalf("missing %s in control.tar.gz", name)
		}
		if sc.hdr.Mode != 0o755 {
			t.Fatalf("%s mode = %o, want 755", name, sc.hdr.Mode)
		}
	}

	// If dpkg-deb is installed, verify the repacked .deb parses cleanly.
	if dpkgDeb, err := exec.LookPath("dpkg-deb"); err == nil {
		if out, err := exec.Command(dpkgDeb, "--info", path).CombinedOutput(); err != nil {
			t.Fatalf("dpkg-deb --info failed: %v\n%s", err, out)
		}
		out, err := exec.Command(dpkgDeb, "--contents", path).CombinedOutput()
		if err != nil {
			t.Fatalf("dpkg-deb --contents failed: %v\n%s", err, out)
		}
		if !strings.Contains(string(out), "./etc/apparmor.d/herdrup") {
			t.Fatalf("dpkg-deb --contents missing profile:\n%s", out)
		}
	}
}

func TestMaintainerScriptsAreValidPOSIXShellAndFailOpenWithoutAppArmor(t *testing.T) {
	dir := t.TempDir()
	for _, tc := range []struct {
		name string
		body []byte
		args []string
	}{
		{name: "postinst", body: postinstScript, args: []string{"configure"}},
		{name: "postrm", body: postrmScript, args: []string{"remove"}},
		{name: "postrm", body: postrmScript, args: []string{"purge"}},
	} {
		script := filepath.Join(dir, tc.name)
		if err := os.WriteFile(script, tc.body, 0o755); err != nil {
			t.Fatal(err)
		}
		if out, err := exec.Command("sh", "-n", script).CombinedOutput(); err != nil {
			t.Fatalf("sh -n %s failed: %v\n%s", tc.name, err, out)
		}
		// Run with a PATH that has standard utilities (/bin, /usr/bin) or
		// without apparmor_parser: on a system without AppArmor or without
		// the installed profile, maintainer scripts must exit 0 cleanly.
		cmd := exec.Command("sh", append([]string{script}, tc.args...)...)
		cmd.Env = []string{"PATH=" + t.TempDir()}
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%s %v with no apparmor_parser failed: %v\n%s", tc.name, tc.args, err, out)
		}
	}
}
