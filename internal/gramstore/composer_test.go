package gramstore

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
)

// Translated from herdrup Tests/HerdrKitTests/GramAttachmentSenderTests.swift
// at 9876878, driven through Composer.SendBatch (the Gram page's send). Uploads
// and posts are scripted and recorded as "upload <name>" / "post
// <name>@<upload id>"; a text-only post is "post text".

type rig struct {
	mu          sync.Mutex
	calls       []string
	uploads     int
	posts       int
	postErrors  map[string][]error
	uploadErrs  map[string][]error
	c           *Composer
	captionText []string
}

var (
	inProgress = &bridge.APIError{Code: "upload_in_progress", Message: "read the upload connection to EOF"}
	stale      = &bridge.APIError{Code: "invalid_params", Message: "no staged upload with that id; upload the file chunks first"}
)

func newRig() *rig {
	r := &rig{postErrors: map[string][]error{}, uploadErrs: map[string][]error{}}
	r.c = NewComposer(func(ctx context.Context, a Attachment, _ func(int64, int64)) (string, error) {
		r.mu.Lock()
		defer r.mu.Unlock()
		r.calls = append(r.calls, "upload "+a.Name)
		if errs := r.uploadErrs[a.Name]; len(errs) > 0 {
			r.uploadErrs[a.Name] = errs[1:]
			return "", errs[0]
		}
		r.uploads++
		return fmt.Sprintf("u%d", r.uploads), nil
	}, nil, nil)
	r.c.RetryDelay = 1
	return r
}

func (r *rig) post(_ context.Context, text string, a *Attachment) (string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	name := "text"
	if a != nil {
		name = a.Name
		r.calls = append(r.calls, "post "+a.Name+"@"+a.UploadID)
	} else {
		r.calls = append(r.calls, "post text")
	}
	r.captionText = append(r.captionText, text)
	if errs := r.postErrors[name]; len(errs) > 0 {
		r.postErrors[name] = errs[1:]
		return "", errs[0]
	}
	r.posts++
	return fmt.Sprintf("m%d", r.posts), nil
}

func (r *rig) postBatch(ctx context.Context, text string, a *Attachment, _ BatchRoute, _ bool) (string, error) {
	return r.post(ctx, text, a)
}

// stage adds files and waits for their pre-uploads to settle, so the
// recorded calls are in a known order.
func (r *rig) stage(t *testing.T, names ...string) []string {
	t.Helper()
	var files []Attachment
	for _, n := range names {
		files = append(files, file(n))
	}
	r.c.Add(files)
	until(t, "pre-uploads settle", func() bool {
		for _, n := range names {
			if p, ok := r.c.up.Phase(n); ok && (p.Kind == PhaseQueued || p.Kind == PhaseUploading) {
				return false
			}
		}
		return true
	})
	return names
}

func (r *rig) take() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	c := r.calls
	r.calls = nil
	return c
}

// testUploadsAndPostsEachFileInOrderAndDropsItsStagedBytes (the text rides
// on the first file only).
func TestComposerPostsEachFileInOrderWithTheCaptionOnTheFirst(t *testing.T) {
	r := newRig()
	paths := r.stage(t, "a.txt", "b.png")
	if err := r.c.SendBatch(context.Background(), "hello", paths, BatchRoute{}, r.postBatch); err != nil {
		t.Fatal(err)
	}
	if got := r.take(); !slices.Equal(got, []string{"upload a.txt", "upload b.png", "post a.txt@u1", "post b.png@u2"}) {
		t.Fatalf("calls %v", got)
	}
	if !slices.Equal(r.captionText, []string{"hello", ""}) {
		t.Fatalf("texts %q", r.captionText)
	}
	if st := r.c.Snapshot(); len(st.Chips) != 0 || st.DraftPosted != 1 {
		t.Fatalf("after send %+v", st)
	}
}

// testARetryAfterAPartialFailureResumesWhereTheBatchStopped
func TestComposerARetryResumesWhereTheBatchStopped(t *testing.T) {
	r := newRig()
	paths := r.stage(t, "a.txt", "b.txt", "c.txt")
	r.take()
	r.postErrors["b.txt"] = []error{errors.New("connection lost")}
	err := r.c.SendBatch(context.Background(), "x", paths, BatchRoute{}, r.postBatch)
	var se *SendError
	if !errors.As(err, &se) || se.Note != "Sent 1 of 3. Couldn't send. Try again." {
		t.Fatalf("err %v", err)
	}
	st := r.c.Snapshot()
	if len(st.Chips) != 2 || st.Chips[0].Path != "b.txt" || st.Chips[0].State.Kind != ChipFailed || st.Chips[0].UploadID != "u2" {
		t.Fatalf("after failure %+v", st.Chips)
	}
	r.take()
	if err := r.c.SendBatch(context.Background(), "", []string{"b.txt", "c.txt"}, BatchRoute{}, r.postBatch); err != nil {
		t.Fatal(err)
	}
	if got := r.take(); !slices.Equal(got, []string{"post b.txt@u2", "post c.txt@u3"}) {
		t.Fatalf("retry calls %v: a already posted, b and c already uploaded", got)
	}
}

// testAFailedUploadIsUploadedAgainOnTheRetry
func TestComposerAFailedUploadIsUploadedAgainOnTheRetry(t *testing.T) {
	r := newRig()
	r.uploadErrs["a.txt"] = []error{errors.New("timed out"), errors.New("timed out")}
	paths := r.stage(t, "a.txt")
	if err := r.c.SendBatch(context.Background(), "", paths, BatchRoute{}, r.postBatch); err == nil {
		t.Fatal("the upload should fail")
	}
	if r.posts != 0 {
		t.Fatal("posted")
	}
	r.take()
	if err := r.c.SendBatch(context.Background(), "", paths, BatchRoute{}, r.postBatch); err != nil {
		t.Fatal(err)
	}
	if got := r.take(); !slices.Equal(got, []string{"upload a.txt", "post a.txt@u1"}) {
		t.Fatalf("calls %v", got)
	}
}

// testAStaleUploadIsUploadedAgainAndPostedOnce / testAStalePreUploadIsUploadedAgainOnce
func TestComposerAStaleUploadIsUploadedAgainAndPostedOnce(t *testing.T) {
	r := newRig()
	paths := r.stage(t, "a.txt")
	r.take()
	r.postErrors["a.txt"] = []error{stale}
	if err := r.c.SendBatch(context.Background(), "", paths, BatchRoute{}, r.postBatch); err != nil {
		t.Fatal(err)
	}
	if got := r.take(); !slices.Equal(got, []string{"post a.txt@u1", "upload a.txt", "post a.txt@u2"}) {
		t.Fatalf("calls %v", got)
	}
}

// testAStaleUploadIsUploadedAgainOnlyOnce
func TestComposerAStaleUploadIsUploadedAgainOnlyOnce(t *testing.T) {
	r := newRig()
	paths := r.stage(t, "a.txt")
	r.take()
	r.postErrors["a.txt"] = []error{stale, stale}
	err := r.c.SendBatch(context.Background(), "", paths, BatchRoute{}, r.postBatch)
	if !IsStaleUpload(err) {
		t.Fatalf("err %v", err)
	}
	if got := r.take(); !slices.Equal(got, []string{"post a.txt@u1", "upload a.txt", "post a.txt@u2"}) {
		t.Fatalf("calls %v", got)
	}
}

// testAnInProgressPostIsAskedAgainNotUploadedAgain
func TestComposerAnInProgressPostIsAskedAgain(t *testing.T) {
	r := newRig()
	paths := r.stage(t, "a.txt")
	r.take()
	r.postErrors["a.txt"] = []error{inProgress, inProgress}
	if err := r.c.SendBatch(context.Background(), "", paths, BatchRoute{}, r.postBatch); err != nil {
		t.Fatal(err)
	}
	if got := r.take(); !slices.Equal(got, []string{"post a.txt@u1", "post a.txt@u1", "post a.txt@u1"}) {
		t.Fatalf("calls %v", got)
	}
}

// testTheInProgressRetryIsBounded
func TestComposerTheInProgressRetryIsBounded(t *testing.T) {
	r := newRig()
	paths := r.stage(t, "a.txt")
	r.take()
	r.postErrors["a.txt"] = slices.Repeat([]error{inProgress}, 10)
	err := r.c.SendBatch(context.Background(), "", paths, BatchRoute{}, r.postBatch)
	var se *SendError
	if !errors.As(err, &se) || se.Note != "Still finishing the last upload. Tap Send again." {
		t.Fatalf("err %v", err)
	}
	if got := r.take(); len(got) != PostAttempts || PostAttempts != 3 {
		t.Fatalf("calls %v", got)
	}
	if ch, _ := r.c.Chip("a.txt"); ch.UploadID != "u1" {
		t.Fatal("the retry must post these bytes rather than re-sending them")
	}
}

// testOtherPostRefusalsAreNotRetried
func TestComposerOtherPostRefusalsAreNotRetried(t *testing.T) {
	r := newRig()
	paths := r.stage(t, "a.txt")
	r.take()
	r.postErrors["a.txt"] = []error{&bridge.APIError{Code: "invalid_params", Message: "text too long"}}
	err := r.c.SendBatch(context.Background(), "", paths, BatchRoute{}, r.postBatch)
	var se *SendError
	if !errors.As(err, &se) || se.Note != "text too long" {
		t.Fatalf("err %v", err)
	}
	if got := r.take(); !slices.Equal(got, []string{"post a.txt@u1"}) {
		t.Fatalf("calls %v", got)
	}
}

// testTheProgressNoteNamesHowMuchOfABatchLanded
func TestProgressNote(t *testing.T) {
	for _, c := range []struct {
		d, n int
		want string
	}{{2, 3, "Sent 2 of 3. x"}, {3, 3, "Sent 3 of 3. x"}, {0, 3, "x"}, {1, 1, "x"}} {
		if got := ProgressNote("x", c.d, c.n); got != c.want {
			t.Errorf("ProgressNote(%d, %d) = %q", c.d, c.n, got)
		}
	}
}

// testFinishedUploadsPostBeforeOnesStillUploading
func TestComposerFinishedUploadsPostFirst(t *testing.T) {
	r := newRig()
	r.uploadErrs["a.txt"] = []error{errors.New("lost")}
	paths := r.stage(t, "a.txt", "b.txt")
	r.take()
	if err := r.c.SendBatch(context.Background(), "", paths, BatchRoute{}, r.postBatch); err != nil {
		t.Fatal(err)
	}
	if got := r.take(); !slices.Equal(got, []string{"post b.txt@u1", "upload a.txt", "post a.txt@u2"}) {
		t.Fatalf("calls %v", got)
	}
}

// Text alone is one post; an API refusal is its message (GramView.send).
func TestComposerTextOnly(t *testing.T) {
	r := newRig()
	if err := r.c.SendBatch(context.Background(), "hi", nil, BatchRoute{}, r.postBatch); err != nil || r.c.Snapshot().DraftPosted != 1 {
		t.Fatalf("err %v", err)
	}
	r.postErrors["text"] = []error{&bridge.APIError{Code: "invalid_params", Message: "no live agent named 'x'"}}
	var se *SendError
	if err := r.c.SendBatch(context.Background(), "hi", nil, BatchRoute{}, r.postBatch); !errors.As(err, &se) || se.Note != "no live agent named 'x'" {
		t.Fatalf("err %v", err)
	}
	if err := r.c.SendBatch(context.Background(), "", nil, BatchRoute{}, r.postBatch); err != nil || len(r.take()) != 2 {
		t.Fatal("an empty send posted")
	}
}

// ComposerAttachmentState.for and label (App/ComposerView.swift).
func TestChipStateFor(t *testing.T) {
	a := file("a.txt")
	a.Size = 3 << 20
	up := &Phase{Kind: PhaseUploading, Sent: 1 << 20, Total: 3 << 20}
	for _, c := range []struct {
		a              Attachment
		p              *Phase
		sending        bool
		sendPath, fail string
		want           string
	}{
		{a, nil, false, "", "a.txt", "Failed · tap send to retry"},
		{Attachment{Path: "a.txt", MessageID: "m", Size: a.Size}, nil, false, "", "", "Sent · 3.0 MB"},
		{a, up, false, "", "", "33% · 3.0 MB"},
		{a, &Phase{Kind: PhaseUploading}, false, "", "", "Uploading…"},
		{a, &Phase{Kind: PhaseQueued}, false, "", "", "3.0 MB · Waiting"},
		{a, &Phase{Kind: PhasePaused}, false, "", "", "3.0 MB · Waiting"},
		{a, &Phase{Kind: PhaseFailed}, false, "", "", "Upload failed · tap to retry"},
		{a, &Phase{Kind: PhaseUploaded}, true, "a.txt", "", "Sending…"},
		{a, &Phase{Kind: PhaseUploaded}, true, "b.txt", "", "3.0 MB · Ready"},
		{a, nil, false, "", "", "3.0 MB · Ready"},
		{a, nil, true, "a.txt", "", "Sending…"},
		{a, nil, true, "b.txt", "", "3.0 MB · Waiting"},
	} {
		if got := ChipStateFor(c.a, c.p, c.sending, c.sendPath, c.fail).Label(c.a.Size); got != c.want {
			t.Errorf("%+v: %q, want %q", c, got, c.want)
		}
	}
}

// GramFile.displaySize and GramFileLabelTests.
func TestDisplaySizeAndDownloadedLabel(t *testing.T) {
	for n, want := range map[uint64]string{0: "0 B", 1023: "1023 B", 1024: "1 KB", 1048575: "1024 KB", 1048576: "1.0 MB", 1363148: "1.3 MB"} {
		if got := DisplaySize(n); got != want {
			t.Errorf("DisplaySize(%d) = %q, want %q", n, got, want)
		}
	}
	if got := DownloadedLabel(2000, 1000); got != "1000 B of 1000 B" {
		t.Errorf("done is capped at the size: %q", got)
	}
}

// SkipNote (ComposerAttachPicker.skipNote).
func TestSkipNote(t *testing.T) {
	if got := SkipNote([]string{"a.bin", "b.bin"}, 2); got != "Skipped: too large or unreadable: a.bin, b.bin; 2 over the 10-file limit." {
		t.Fatalf("%q", got)
	}
	if SkipNote(nil, 0) != "" {
		t.Fatal("a note for nothing skipped")
	}
}

func TestComposerOwnedPasteWaitsForCanceledReader(t *testing.T) {
	a, err := StageBytes("paste.bin", "application/octet-stream", []byte("clipboard bytes"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(a.retireSource)
	started := make(chan struct{})
	release := make(chan struct{})
	done := make(chan struct{})
	var once sync.Once
	c := NewComposer(func(ctx context.Context, file Attachment, _ func(int64, int64)) (string, error) {
		defer close(done)
		if !file.RetainSource() {
			return "", context.Canceled
		}
		defer file.ReleaseSource()
		f, err := os.Open(file.Path)
		if err != nil {
			return "", err
		}
		defer f.Close()
		close(started)
		<-ctx.Done()
		<-release
		return "", ctx.Err()
	}, nil, nil)
	t.Cleanup(func() { c.Close(); once.Do(func() { close(release) }) })
	c.Add([]Attachment{a})
	until(t, "clipboard reader opens", func() bool {
		select {
		case <-started:
			return true
		default:
			return false
		}
	})
	if err := c.Remove(a.Path); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(a.Path); err != nil || string(data) != "clipboard bytes" {
		t.Fatalf("source retired while reader was active: %q, %v", data, err)
	}
	once.Do(func() { close(release) })
	until(t, "clipboard reader releases", func() bool {
		select {
		case <-done:
			return true
		default:
			return false
		}
	})
	if _, err := os.Stat(filepath.Dir(a.Path)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("private staging directory survived cancellation: %v", err)
	}
}

func TestComposerOwnedPasteSurvivesRetryUntilPostSucceeds(t *testing.T) {
	a, err := StageBytes("paste.bin", "application/octet-stream", []byte("retry bytes"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(a.retireSource)
	r := newRig()
	t.Cleanup(r.c.Close)
	r.postErrors[a.Name] = []error{errors.New("refused")}
	r.c.Add([]Attachment{a})
	if err := r.c.SendBatch(context.Background(), "", []string{a.Path}, BatchRoute{}, r.postBatch); err == nil {
		t.Fatal("post was not refused")
	}
	if data, err := os.ReadFile(a.Path); err != nil || string(data) != "retry bytes" {
		t.Fatalf("retry lost clipboard bytes: %q, %v", data, err)
	}
	var kept string
	r.c.Keep = func(file Attachment) {
		if !file.RetainSource() {
			return
		}
		defer file.ReleaseSource()
		data, err := os.ReadFile(file.Path)
		if err != nil {
			t.Error(err)
			return
		}
		kept = string(data)
	}
	if err := r.c.SendBatch(context.Background(), "", []string{a.Path}, BatchRoute{}, r.postBatch); err != nil {
		t.Fatal(err)
	}
	if kept != "retry bytes" {
		t.Fatalf("posted cache copy got %q", kept)
	}
	if _, err := os.Stat(filepath.Dir(a.Path)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("sent clipboard staging survived: %v", err)
	}
}

func TestComposerRejectsLateOwnedPasteWithoutDeletingPickedFiles(t *testing.T) {
	for _, full := range []bool{false, true} {
		t.Run(fmt.Sprintf("full=%t", full), func(t *testing.T) {
			r := newRig()
			t.Cleanup(r.c.Close)
			picked := filepath.Join(t.TempDir(), "picked.bin")
			if err := os.WriteFile(picked, []byte("user file"), 0600); err != nil {
				t.Fatal(err)
			}
			r.c.Add([]Attachment{{Path: picked, Name: "picked.bin", Size: 9}})
			if full {
				for i := 1; i < MaxAttachments; i++ {
					r.c.Add([]Attachment{file(fmt.Sprintf("picked-%d", i))})
				}
			} else {
				r.c.Close()
			}
			a, err := StageBytes("late.bin", "application/octet-stream", []byte("late clipboard"))
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(a.retireSource)
			r.c.Add([]Attachment{a})
			if r.c.Has(a.Path) {
				t.Fatal("closed/full composer accepted late clipboard bytes")
			}
			if _, err := os.Stat(filepath.Dir(a.Path)); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("rejected paste leaked: %v", err)
			}
			r.c.Close()
			if data, err := os.ReadFile(picked); err != nil || string(data) != "user file" {
				t.Fatalf("borrowed file changed: %q, %v", data, err)
			}
		})
	}
}

func TestComposerSendBatchTracksNotifiedByFullRouteAndClearsOnCancelOrEmpty(t *testing.T) {
	r := newRig()
	t.Cleanup(r.c.Close)

	type postRecord struct {
		file            string
		route           BatchRoute
		alreadyNotified bool
	}
	var records []postRecord
	batchPost := func(ctx context.Context, text string, a *Attachment, route BatchRoute, alreadyNotified bool) (string, error) {
		name := "text"
		if a != nil {
			name = a.Name
		}
		records = append(records, postRecord{file: name, route: route, alreadyNotified: alreadyNotified})
		return r.post(ctx, text, a)
	}

	// 1. Failing before any file posts does not persist batch notification state;
	// cancelling reply (empty route) posts with empty route and alreadyNotified=false.
	p1 := r.stage(t, "only.txt")
	r.postErrors["only.txt"] = []error{errors.New("rejected")}
	if err := r.c.SendBatch(context.Background(), "", p1, BatchRoute{ReplyTo: "m1"}, batchPost); err == nil {
		t.Fatal("expected initial post rejection")
	}
	if err := r.c.SendBatch(context.Background(), "", p1, BatchRoute{}, batchPost); err != nil {
		t.Fatalf("cancelled retry failed: %v", err)
	}
	if len(records) != 2 || records[1].route != (BatchRoute{}) || records[1].alreadyNotified {
		t.Fatalf("unexpected records after zero-posted cancel: %+v", records)
	}

	// 2. Partial failure on (to="build", replyTo="m1") suppresses duplicate notify on
	// retry to the same destination, notifies once on a changed recipient (to="ops",
	// replyTo="m1"), and suppresses the 3rd file to that new destination.
	records = nil
	p2 := r.stage(t, "a.txt", "b.txt", "c.txt")
	r.postErrors["b.txt"] = []error{errors.New("temporary")}
	routeBuild := BatchRoute{To: "build", ReplyTo: "m1"}
	if err := r.c.SendBatch(context.Background(), "hi", p2, routeBuild, batchPost); err == nil {
		t.Fatal("expected partial failure on b.txt")
	}
	// Retry b.txt alone on the same (build, m1) route -> alreadyNotified=true.
	if err := r.c.SendBatch(context.Background(), "", []string{"b.txt"}, routeBuild, batchPost); err != nil {
		t.Fatalf("retry b.txt failed: %v", err)
	}
	// Stage d.txt alongside remaining c.txt and change destination to (ops, m1):
	// c.txt notifies ops (alreadyNotified=false), d.txt suppresses duplicate (alreadyNotified=true).
	r.stage(t, "d.txt")
	routeOps := BatchRoute{To: "ops", ReplyTo: "m1"}
	if err := r.c.SendBatch(context.Background(), "", []string{"c.txt", "d.txt"}, routeOps, batchPost); err != nil {
		t.Fatalf("changed-recipient retry failed: %v", err)
	}
	want := []postRecord{
		{file: "a.txt", route: routeBuild, alreadyNotified: false},
		{file: "b.txt", route: routeBuild, alreadyNotified: true},
		{file: "b.txt", route: routeBuild, alreadyNotified: true},
		{file: "c.txt", route: routeOps, alreadyNotified: false},
		{file: "d.txt", route: routeOps, alreadyNotified: true},
	}
	if !slices.Equal(records, want) {
		t.Fatalf("batch records mismatch:\n got: %+v\nwant: %+v", records, want)
	}

	// 3. Removing the last remaining file clears batch state so a new file notifies again.
	records = nil
	p3 := r.stage(t, "x.txt", "y.txt")
	r.postErrors["y.txt"] = []error{errors.New("fail y")}
	if err := r.c.SendBatch(context.Background(), "cap", p3, routeBuild, batchPost); err == nil {
		t.Fatal("expected y.txt to fail")
	}
	if err := r.c.Remove("y.txt"); err != nil {
		t.Fatal(err)
	}
	p4 := r.stage(t, "z.txt")
	if err := r.c.SendBatch(context.Background(), "", p4, routeBuild, batchPost); err != nil {
		t.Fatalf("fresh file send failed: %v", err)
	}
	if last := records[len(records)-1]; last.file != "z.txt" || last.alreadyNotified {
		t.Fatalf("fresh file after Remove must notify again, got %+v", last)
	}

	// 4. Disjoint partial send (d/e on ops/m2) must not overwrite notification
	// history for untouched staged files (b/c on build/m1).
	records = nil
	r.stage(t, "p-a.txt", "p-b.txt", "p-c.txt", "p-d.txt", "p-e.txt")
	r.postErrors["p-b.txt"] = []error{errors.New("fail b")}
	r.postErrors["p-e.txt"] = []error{errors.New("fail e")}
	routeM2Ops := BatchRoute{To: "ops", ReplyTo: "m2"}
	if err := r.c.SendBatch(context.Background(), "first", []string{"p-a.txt", "p-b.txt", "p-c.txt"}, routeBuild, batchPost); err == nil {
		t.Fatal("expected p-b.txt to fail")
	}
	if err := r.c.SendBatch(context.Background(), "second", []string{"p-d.txt", "p-e.txt"}, routeM2Ops, batchPost); err == nil {
		t.Fatal("expected p-e.txt to fail")
	}
	if err := r.c.SendBatch(context.Background(), "", []string{"p-b.txt", "p-c.txt"}, routeBuild, batchPost); err != nil {
		t.Fatalf("retry p-b/p-c failed: %v", err)
	}
	if err := r.c.SendBatch(context.Background(), "", []string{"p-e.txt"}, routeM2Ops, batchPost); err != nil {
		t.Fatalf("retry p-e failed: %v", err)
	}
	wantDisjoint := []postRecord{
		{file: "p-a.txt", route: routeBuild, alreadyNotified: false},
		{file: "p-b.txt", route: routeBuild, alreadyNotified: true},
		{file: "p-d.txt", route: routeM2Ops, alreadyNotified: false},
		{file: "p-e.txt", route: routeM2Ops, alreadyNotified: true},
		{file: "p-b.txt", route: routeBuild, alreadyNotified: true},
		{file: "p-c.txt", route: routeBuild, alreadyNotified: true},
		{file: "p-e.txt", route: routeM2Ops, alreadyNotified: true},
	}
	if !slices.Equal(records, wantDisjoint) {
		t.Fatalf("disjoint batch records mismatch:\n got: %+v\nwant: %+v", records, wantDisjoint)
	}
}

func TestComposerDetachReplyClearsHistoryBeforeNewReplyAndDuringInFlightSend(t *testing.T) {
	r := newRig()
	t.Cleanup(r.c.Close)

	type postRecord struct {
		file            string
		route           BatchRoute
		alreadyNotified bool
	}
	var records []postRecord
	routeBuild := BatchRoute{To: "build", ReplyTo: "m1"}

	// 1. Partial failure -> DetachReply() -> new reply to the SAME (build, m1) notifies fresh
	// without needing an intervening non-reply send.
	p1 := r.stage(t, "d1.txt", "d2.txt")
	r.postErrors["d2.txt"] = []error{errors.New("temporary")}
	batchPost := func(ctx context.Context, text string, a *Attachment, route BatchRoute, alreadyNotified bool) (string, error) {
		records = append(records, postRecord{file: a.Name, route: route, alreadyNotified: alreadyNotified})
		return r.post(ctx, text, a)
	}
	if err := r.c.SendBatch(context.Background(), "cap", p1, routeBuild, batchPost); err == nil {
		t.Fatal("expected d2.txt failure")
	}
	r.c.DetachReply()
	if err := r.c.SendBatch(context.Background(), "new reply", []string{"d2.txt"}, routeBuild, batchPost); err != nil {
		t.Fatalf("new reply after DetachReply failed: %v", err)
	}
	want1 := []postRecord{
		{file: "d1.txt", route: routeBuild, alreadyNotified: false},
		{file: "d2.txt", route: routeBuild, alreadyNotified: true},
		{file: "d2.txt", route: routeBuild, alreadyNotified: false},
	}
	if !slices.Equal(records, want1) {
		t.Fatalf("DetachReply records mismatch:\n got: %+v\nwant: %+v", records, want1)
	}

	// 2. DetachReply() called while a multi-file send is in flight prevents the finishing
	// send from persisting stale notification history onto a remaining failed file.
	records = nil
	p2 := r.stage(t, "f1.txt", "f2.txt")
	r.postErrors["f2.txt"] = []error{errors.New("temporary")}
	inFlightPost := func(ctx context.Context, text string, a *Attachment, route BatchRoute, alreadyNotified bool) (string, error) {
		records = append(records, postRecord{file: a.Name, route: route, alreadyNotified: alreadyNotified})
		if a.Name == "f2.txt" {
			// Simulate user cancelling reply while f2.txt is failing in flight.
			r.c.DetachReply()
		}
		return r.post(ctx, text, a)
	}
	if err := r.c.SendBatch(context.Background(), "cap2", p2, routeBuild, inFlightPost); err == nil {
		t.Fatal("expected f2.txt failure")
	}
	if err := r.c.SendBatch(context.Background(), "fresh reply", []string{"f2.txt"}, routeBuild, batchPost); err != nil {
		t.Fatalf("fresh reply after in-flight DetachReply failed: %v", err)
	}
	if last := records[len(records)-1]; last.file != "f2.txt" || last.alreadyNotified {
		t.Fatalf("in-flight DetachReply leaked stale notification state: %+v", records)
	}
}
