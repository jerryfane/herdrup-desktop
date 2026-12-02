package main

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"sync"
	"testing"
)

// machineAt is the saved machine at id.
func machineAt(t *testing.T, d *Desk, id string) SavedMachine {
	t.Helper()
	ms, err := d.Machines()
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range ms {
		if m.ID == id {
			return m
		}
	}
	t.Fatalf("no saved machine %s in %+v", id, ms)
	return SavedMachine{}
}

// editRoutes are the page's two saves of a host editor, given the profile
// as the editor opened it: Edit from the home menu, and Edit from a pairing
// result row's menu (the row's profile id is the profile's local id).
var editRoutes = []struct {
	name string
	edit func(d *Desk, opened SavedMachine, patch MachinePatch) error
}{
	{"home", func(d *Desk, opened SavedMachine, patch MachinePatch) error {
		return d.EditMachine(opened.LocalID, opened.ID, patch)
	}},
	{"pairing", func(d *Desk, opened SavedMachine, patch MachinePatch) error {
		saved, err := d.EditPairedMachine(opened.LocalID, patch)
		if err == nil && !saved {
			err = errors.New("the pairing row's edit was refused")
		}
		return err
	}},
}

// twoDevices is one account's Mac and Linux with root@pi:22 saved on both
// under one sync id: the Mac's copy, nicknamed pi, with key /k there and
// /k2 on Linux. Syncs run only by hand (syncNow).
func twoDevices(t *testing.T) (w *syncWorker, mac, linux *Desk, syncNow func(*Desk), save func(*Desk, Machine, string)) {
	t.Helper()
	quietSync(t)
	w, srv := newWorker(t, "")
	mac, linux = device(t, srv), device(t, srv)
	syncNow = func(d *Desk) {
		t.Helper()
		if err := d.SyncMachines(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	save = func(d *Desk, m Machine, replacing string) {
		t.Helper()
		if err := d.SaveMachine(m, replacing); err != nil {
			t.Fatal(err)
		}
	}
	save(mac, Machine{Nickname: "pi", Host: "pi", User: "root", KeyPath: "/k"}, "")
	syncNow(mac)
	save(linux, Machine{Host: "pi", User: "root", KeyPath: "/k2"}, "")
	syncNow(linux)
	if got := machineAt(t, linux, "root@pi:22"); got.Nickname != "pi" || got.SyncID == "" || got.SyncID != machineAt(t, mac, "root@pi:22").SyncID {
		t.Fatalf("linux didn't take the mac's pi: %+v", got.Machine)
	}
	return w, mac, linux, syncNow, save
}

// accountNickname checks that the account's one host item is nicknamed
// nickname.
func accountNickname(t *testing.T, w *syncWorker, nickname string) {
	t.Helper()
	hosts := 0
	for _, it := range w.live() {
		if it.Collection != "hosts" {
			continue
		}
		hosts++
		if !strings.Contains(string(it.Body), `"`+nickname+`"`) {
			t.Fatalf("the account holds %s; want nickname %q", it.Body, nickname)
		}
	}
	if hosts != 1 {
		t.Fatalf("%d hosts in the account; want 1", hosts)
	}
}

// #878 post-merge P1: a host editor saves only the fields it changed,
// applied to the profile as saved when the save lands (read, patched and
// written under d.storeMu, the lock account sync commits under). A rename
// another device synced while a key-path-only edit was open is kept here,
// and isn't synced back over on that device or in the account.
func TestAHostEditKeepsARenameSyncedWhileItWasOpen(t *testing.T) {
	for _, route := range editRoutes {
		t.Run(route.name, func(t *testing.T) {
			w, mac, linux, syncNow, save := twoDevices(t)
			opened := machineAt(t, mac, "root@pi:22")
			save(linux, Machine{Nickname: "Raspberry", Host: "pi", User: "root", KeyPath: "/k2"}, "root@pi:22")
			syncNow(linux)
			syncNow(mac)
			if got := machineAt(t, mac, "root@pi:22"); got.Nickname != "Raspberry" {
				t.Fatalf("the mac didn't take linux's rename: %+v", got.Machine)
			}
			if err := route.edit(mac, opened, MachinePatch{KeyPath: new("/k-new")}); err != nil {
				t.Fatal(err)
			}
			if got := machineAt(t, mac, "root@pi:22"); got.Nickname != "Raspberry" || got.KeyPath != "/k-new" {
				t.Fatalf("the mac after the key path edit: %+v; want Raspberry with /k-new", got.Machine)
			}
			syncNow(mac)
			syncNow(linux)
			if got := machineAt(t, linux, "root@pi:22"); got.Nickname != "Raspberry" || got.KeyPath != "/k2" {
				t.Fatalf("linux after the mac's edit synced: %+v; want Raspberry with its own /k2", got.Machine)
			}
			accountNickname(t, w, "Raspberry")
		})
	}
}

// The same with the sync and the edit racing: whichever commits first, the
// edit's key path and the synced rename both stand.
func TestAHostEditRacingASyncKeepsBoth(t *testing.T) {
	w, mac, linux, syncNow, save := twoDevices(t)
	opened := machineAt(t, mac, "root@pi:22")
	save(linux, Machine{Nickname: "Raspberry", Host: "pi", User: "root", KeyPath: "/k2"}, "root@pi:22")
	syncNow(linux)
	var wg sync.WaitGroup
	errs := make([]error, 2)
	wg.Add(2)
	go func() {
		defer wg.Done()
		errs[0] = mac.SyncMachines(context.Background())
	}()
	go func() {
		defer wg.Done()
		errs[1] = mac.EditMachine(opened.LocalID, opened.ID, MachinePatch{KeyPath: new("/k-new")})
	}()
	wg.Wait()
	if err := errors.Join(errs...); err != nil {
		t.Fatal(err)
	}
	syncNow(mac)
	if got := machineAt(t, mac, "root@pi:22"); got.Nickname != "Raspberry" || got.KeyPath != "/k-new" {
		t.Fatalf("the mac after the race: %+v; want Raspberry with /k-new", got.Machine)
	}
	accountNickname(t, w, "Raspberry")
}

// A session chosen while an editor was open (it is saved on the active
// profile, a connection or not) is kept by a key-path-only edit.
func TestAHostEditKeepsASessionChosenWhileItWasOpen(t *testing.T) {
	for _, route := range editRoutes {
		t.Run(route.name, func(t *testing.T) {
			d := newDesk(t.TempDir())
			t.Cleanup(d.Disconnect)
			m := unreachable("h")
			if err := d.Connect(m, "pw"); err != nil {
				t.Fatal(err)
			}
			d.Disconnect()
			opened := machineAt(t, d, machineID(m))
			if err := d.SelectSession("work"); err != nil {
				t.Fatal(err)
			}
			if err := route.edit(d, opened, MachinePatch{KeyPath: new("/k")}); err != nil {
				t.Fatal(err)
			}
			if got := machineAt(t, d, machineID(m)); got.Session != "work" || got.KeyPath != "/k" || !got.Active {
				t.Fatalf("after the key path edit: %+v; want session work with /k, still active", got)
			}
		})
	}
}

// An edit from a pairing result row patches the profile the row saved
// wherever it is saved now: an address another device synced since is
// kept. A profile removed and saved again at that address is another
// profile: the old row's edit changes nothing, nor does a row with none.
func TestAPairingRowEditFollowsOnlyItsProfile(t *testing.T) {
	_, mac, linux, syncNow, save := twoDevices(t)
	opened := machineAt(t, mac, "root@pi:22")
	save(linux, Machine{Nickname: "pi", Host: "pi.lan", User: "root", KeyPath: "/k2"}, "root@pi:22")
	syncNow(linux)
	syncNow(mac)
	if saved, err := mac.EditPairedMachine(opened.LocalID, MachinePatch{KeyPath: new("/k-new")}); err != nil || !saved {
		t.Fatalf("the row's edit after the move: %v %v", saved, err)
	}
	ms, err := mac.Machines()
	if err != nil || len(ms) != 1 || ms[0].ID != "root@pi.lan:22" || ms[0].KeyPath != "/k-new" || ms[0].LocalID != opened.LocalID {
		t.Fatalf("after the row's edit: %+v, %v; want the moved profile with /k-new", ms, err)
	}

	if err := mac.RemoveMachine("root@pi.lan:22"); err != nil {
		t.Fatal(err)
	}
	save(mac, Machine{Nickname: "again", Host: "pi.lan", User: "root", KeyPath: "/k3"}, "")
	before, err := mac.Machines()
	if err != nil {
		t.Fatal(err)
	}
	for _, profileID := range []string{opened.LocalID, ""} {
		if saved, err := mac.EditPairedMachine(profileID, MachinePatch{Nickname: new("old row")}); err != nil || saved {
			t.Fatalf("the edit of row %q over another profile: %v %v", profileID, saved, err)
		}
	}
	if after, err := mac.Machines(); err != nil || !reflect.DeepEqual(before, after) {
		t.Fatalf("a refused row edit changed profiles: before %+v after %+v, %v", before, after, err)
	}
}

// Edit from the home menu names its profile by its local id, so it follows
// an address change, or else (read without one) by its address id. It is
// refused, with the page's message, when the profile was removed, can't be
// told apart, or the patched profile can't be saved; nothing changes then.
func TestAHostEditNamesItsProfile(t *testing.T) {
	d := newDesk(t.TempDir())
	if err := d.SaveMachine(Machine{Nickname: "a", Host: "a", User: "u", KeyPath: "/k"}, ""); err != nil {
		t.Fatal(err)
	}
	opened := machineAt(t, d, "u@a:22")
	if err := d.SaveMachine(Machine{Nickname: "a", Host: "a2", User: "u", KeyPath: "/k"}, "u@a:22"); err != nil {
		t.Fatal(err)
	}
	if err := d.EditMachine(opened.LocalID, opened.ID, MachinePatch{Nickname: new("A")}); err != nil {
		t.Fatal(err)
	}
	if got := machineAt(t, d, "u@a2:22"); got.Nickname != "A" || got.Host != "a2" {
		t.Fatalf("after the edit by local id: %+v", got.Machine)
	}
	if err := d.EditMachine("", "u@a2:22", MachinePatch{Nickname: new("  B  "), Port: new(0)}); err != nil {
		t.Fatal(err)
	}
	if got := machineAt(t, d, "u@a2:22"); got.Nickname != "B" || got.Port != 22 {
		t.Fatalf("after the edit by address id: %+v", got.Machine)
	}
	if err := d.SaveMachine(Machine{Host: "b", User: "u", KeyPath: "/k"}, ""); err != nil {
		t.Fatal(err)
	}
	before, err := d.Machines()
	if err != nil {
		t.Fatal(err)
	}
	refused := []struct {
		name        string
		localID, id string
		patch       MachinePatch
		want        error
		says        string
	}{
		{"moved without a local id", "", "u@a:22", MachinePatch{Nickname: new("C")}, errHostAmbiguous, ""},
		{"onto another profile", opened.LocalID, opened.ID, MachinePatch{Host: new("b")}, nil, "already saved"},
		{"without a host", opened.LocalID, opened.ID, MachinePatch{Host: new(" ")}, nil, "host and user are required"},
		{"an invalid session", opened.LocalID, opened.ID, MachinePatch{Session: new("no spaces")}, nil, "invalid herdr session"},
	}
	for _, c := range refused {
		err := d.EditMachine(c.localID, c.id, c.patch)
		if err == nil || (c.want != nil && !errors.Is(err, c.want)) || !strings.Contains(err.Error(), c.says) {
			t.Fatalf("%s: %v", c.name, err)
		}
	}
	d.storeMu.Lock()
	st, err := d.load()
	if err == nil {
		st.Machines[1].LocalID = st.Machines[0].LocalID
		err = d.store(st)
	}
	d.storeMu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	if err := d.EditMachine(opened.LocalID, opened.ID, MachinePatch{Nickname: new("C")}); !errors.Is(err, errHostAmbiguous) {
		t.Fatalf("an edit of a local id two profiles share: %v", err)
	}
	after, err := d.Machines()
	if err != nil {
		t.Fatal(err)
	}
	after[1].LocalID = before[1].LocalID
	if !reflect.DeepEqual(before, after) {
		t.Fatalf("a refused edit changed profiles: before %+v after %+v", before, after)
	}
	if err := d.RemoveMachine("u@a2:22"); err != nil {
		t.Fatal(err)
	}
	if err := d.RemoveMachine("u@b:22"); err != nil {
		t.Fatal(err)
	}
	if err := d.EditMachine(opened.LocalID, opened.ID, MachinePatch{Nickname: new("C")}); !errors.Is(err, errHostGone) {
		t.Fatalf("an edit of a removed profile: %v", err)
	}
}
