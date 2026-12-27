package main

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"maps"
	"mime"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/egoist/mygo"
	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/gramstore"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

// The Gram composer: files upload one at a time from the moment they are
// attached (herdrup ComposerUploader), and Send posts one Gram per file,
// the text on the first, retrying a post herdr refuses while it still
// reads the upload and uploading once more when it has lost it
// (GramAttachmentSender).

// newGramComposer is the composer of connection l. The desk uploads the
// picked file itself rather than a staged copy, so nothing is removed
// after a post; a posted file still holding the bytes it posted (its
// sha256 matches herdr's) is copied into the download cache, so opening it
// never downloads the bytes this device sent.
func (d *Desk) newGramComposer(l *link) *gramstore.Composer {
	upload := func(ctx context.Context, a gramstore.Attachment, progress func(sent, total int64)) (string, error) {
		ec, err := d.gramEngine(l)
		if err != nil {
			return "", err
		}
		return uploadComposerFile(ctx, ec, a, progress)
	}
	discard := func(uploadID string) {
		ec, err := d.gramEngine(l)
		if err != nil {
			return
		}
		g := d.gramFor(l)
		g.mu.Lock()
		ctx := g.ctx
		g.mu.Unlock()
		if ctx == nil || ctx.Err() != nil {
			return
		}
		_, _ = ec.GramUploadDiscard(ctx, herdrapi.GramUploadDiscardParams{UploadID: uploadID})
	}
	c := gramstore.NewComposer(upload, discard, func(path string) { d.gramComposerChanged(l, path) })
	c.SetGo(l.work.Go)
	c.RetryDelay = gramPostRetryDelay
	g := d.gramFor(l)
	epoch := g.epoch // built under g.mu by the reset that set it
	c.Keep = func(a gramstore.Attachment) {
		// Only the bytes herdr holds: the file may have changed since it
		// uploaded, so the copy must hash to the posted file.
		g.mu.Lock()
		m, ok := g.findLocked(a.MessageID)
		g.mu.Unlock()
		if !ok || m.File == nil {
			return
		}
		if !a.RetainSource() {
			return
		}
		defer a.ReleaseSource()
		// Kept as downloads are cached (gramFetch): a shared agent's under
		// its "<grant>\x1f<id>".
		key := g.prefix + a.MessageID
		cache := d.gramCache()
		if _, ok := cache.StoreCopy(a.Path, key, a.Name, a.Mime, m.File.SHA256); !ok {
			return
		}
		g.mu.Lock()
		stale := g.epoch != epoch
		g.mu.Unlock()
		if stale {
			cache.Remove(key)
		}
	}
	return c
}

func uploadComposerFile(ctx context.Context, ec *engine.Client, a gramstore.Attachment, progress func(sent, total int64)) (string, error) {
	if !a.RetainSource() {
		return "", context.Canceled
	}
	defer a.ReleaseSource()
	f, err := os.Open(a.Path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return "", err
	}
	if st.Size() > gramstore.MaxFileBytes {
		return "", errors.New(a.Name + " is over the 100 MB limit")
	}
	progress(0, st.Size())
	id, _, err := ec.GramUploadFrom(ctx, f, st.Size(), func(sent int64) { progress(sent, st.Size()) })
	return id, err
}

// gramPostRetryDelay separates the tries of a post refused with
// upload_in_progress (herdrup retryDelayNanoseconds: 1 s).

var gramPostRetryDelay = gramstore.DefaultRetryDelay

// gramComposerChanged follows a change to the composer: path's upload
// moved ("" for the whole composer). The upload event goes out at most
// once a percent; the snapshot only when a chip's state changes.
func (d *Desk) gramComposerChanged(l *link, path string) {
	g := d.gramFor(l)
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.link != l || g.composer == nil {
		return
	}
	if path == "" {
		d.publishGramLocked(g)
		return
	}
	ev := GramUploadProgress{Path: path, State: "removed"}
	if chip, ok := g.composer.Chip(path); ok {
		a := gramChip(chip)
		ev = GramUploadProgress{Path: path, Fraction: a.Fraction, State: a.State, Label: a.Label}
	}
	last, seen := g.lastUpload[path]
	if seen && last.State == ev.State && ev.Fraction < 1 && ev.Fraction-last.Fraction < 0.01 {
		return
	}
	if ev.State == "removed" {
		delete(g.lastUpload, path)
	} else {
		g.lastUpload[path] = ev
	}
	GramUploadChanged.Broadcast(ev)
	if !seen || last.State != ev.State {
		d.publishGramLocked(g)
	}
}

// gramStage attaches the files at paths not attached yet, as herdrup's
// picker does: each must be a regular file of 1 byte to 100 MiB, and at
// most 10 are staged. It returns the paths attached, the ones already
// attached included, and a note naming those skipped ("" when none).
func (d *Desk) gramStage(c *gramstore.Composer, paths []string) (staged []string, note string) {
	room := c.Room()
	var add []gramstore.Attachment
	var bad []string
	capped := 0
	for _, p := range paths {
		if c.Has(p) {
			staged = append(staged, p)
			continue
		}
		if len(add) >= room {
			capped++
			continue
		}
		st, err := os.Stat(p)
		if err != nil || !st.Mode().IsRegular() || st.Size() <= 0 || st.Size() > gramstore.MaxFileBytes {
			bad = append(bad, filepath.Base(p))
			continue
		}
		name := gramstore.SafeFileName(filepath.Base(p))
		mt := "application/octet-stream"
		if t := mime.TypeByExtension(filepath.Ext(name)); t != "" {
			if mediatype, _, err := mime.ParseMediaType(t); err == nil {
				mt = mediatype
			}
		}
		add = append(add, gramstore.Attachment{Path: p, Name: name, Mime: mt, IsImage: strings.HasPrefix(mt, "image/"), Size: st.Size()})
		staged = append(staged, p)
	}
	c.Add(add)
	return staged, gramstore.SkipNote(bad, capped)
}

// gramComposer is the composer a post goes through and its connection: the
// chosen shared agent's in the combined guest Gram, else the owner's.
func (d *Desk) gramComposer() (*link, *gramstore.Composer, error) {
	l, err := d.gramComposerLink()
	if err != nil {
		return nil, nil, err
	}
	g := d.gramFor(l)
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.link == nil || g.composer == nil {
		return nil, nil, errNotConnected
	}
	return g.link, g.composer, nil
}

// GramPickFiles shows the open dialog for files to attach, several at
// once, and attaches them; their uploads start at once. It returns the
// attached paths; any skipped are named in the banner.
func (d *Desk) GramPickFiles(ctx context.Context) ([]string, error) {
	l, c, err := d.gramComposer()
	if err != nil {
		return nil, err
	}
	paths, err := d.openDialog(ctx)
	if err != nil || len(paths) == 0 {
		return nil, err
	}
	staged, note := d.gramStage(c, paths)
	d.gramNote(l, note)
	return staged, nil
}

// GramAttachFiles stages native dropped files through the existing uploader.
func (d *Desk) GramAttachFiles(paths []string) ([]string, error) {
	l, c, err := d.gramComposer()
	if err != nil {
		return nil, err
	}
	staged, note := d.gramStage(c, paths)
	d.gramNote(l, note)
	return staged, nil
}

// GramStagedImage is an attached picture in full, as a data: URL, for its
// chip's viewer (the chip itself carries a small thumbnail).
func (d *Desk) GramStagedImage(path string) (string, error) {
	_, c, err := d.gramComposer()
	if err != nil {
		return "", err
	}
	return stagedImage(c, path)
}

// stagedImage reads path only while it is a picture attached to c: the page
// never names another file to read.
func stagedImage(c *gramstore.Composer, path string) (string, error) {
	chip, ok := c.Chip(path)
	if !ok || !chip.IsImage {
		return "", errors.New("This picture is no longer attached")
	}
	data, err := readFileUpTo(chip.Path, attachmentThumbMaxFileSize)
	if err != nil {
		return "", err
	}
	if data == nil {
		return "", fmt.Errorf("%s is too large to show", chip.Name)
	}
	return "data:" + imageMime(chip.Mime) + ";base64," + base64.StdEncoding.EncodeToString(data), nil
}

// GramCancelAttachment removes an attached file: its upload stops, and one
// that finished is discarded on herdr.
func (d *Desk) GramCancelAttachment(path string) error {
	_, c, err := d.gramComposer()
	if err != nil {
		return err
	}
	return c.Remove(path)
}

// GramRetryAttachment uploads a file whose upload failed again (its
// chip's "tap to retry").
func (d *Desk) GramRetryAttachment(path string) error {
	_, c, err := d.gramComposer()
	if err != nil {
		return err
	}
	c.Retry(path)
	return nil
}

// GramPost sends a Gram: text alone, or each attached file of attachments
// as its own Gram with text on the first. to is the agent's routing name,
// or empty for the shared queue. replyTo, when non-empty on an owner daemon
// that advertises capabilities.gram_reply, marks the posts as a reply to
// that message id. replyBatchID identifies the active reply session so
// starting a new reply synchronously resets prior notification history on
// staged attachments without a separate detach RPC. A file not attached yet
// is attached first. The post shows at once and stays until a list has it;
// on failure the banner says why and the files not sent stay attached for a
// retry.
func (d *Desk) GramPost(ctx context.Context, text string, to []string, attachments []string, replyTo string, replyBatchID string) error {
	if len(to) > 1 {
		return errors.New("a Gram goes to one agent or to the shared queue")
	}
	// The agent the post goes to: a roster name for the owner; for a folder
	// share's guest the terminal ID of the member it chose (folderGramRecipient).
	var recipientName string
	if len(to) == 1 && to[0] != "" {
		recipientName = to[0]
	}
	replyTo = strings.TrimSpace(replyTo)
	replyBatchID = strings.TrimSpace(replyBatchID)
	l, c, err := d.gramComposer()
	if err != nil {
		return err
	}
	text = strings.TrimSpace(text)
	staged, note := d.gramStage(c, attachments)
	if note != "" {
		d.gramNote(l, note)
		return errors.New(note)
	}
	if text == "" && len(staged) == 0 {
		return nil
	}
	access := l.access.Load()
	folderShare := l.guest != nil && access != nil && access.IsFolder()
	var folderID, folderTitle string
	if folderShare {
		folderID, folderTitle = access.FolderID, access.DisplayTitle()
	}
	if folderShare {
		// The member chosen is checked by terminal ID against the folder
		// as it is listed now, not as the composer last saw it: one that
		// left, or whose terminal is gone, is an error that keeps the
		// draft and its files for a new choice. A name is never matched:
		// a rename keeps the destination, and another terminal taking the
		// name never receives the post.
		var roster folderRosterRequest
		if l.gram != nil {
			roster = d.guestGram.Load().beginFolderRoster(l.grantID)
		}
		list, _, folder, err := l.guestClient.GuestAgentListWithFolder(ctx)
		if err == nil {
			members := folderGramMembers(folderID, list.Agents, folder)
			roster.observe(members, folder)
			var member FolderGramMember
			member, err = folderGramRecipient(folderTitle, recipientName, members)
			recipientName = member.Terminal
		}
		if err != nil {
			d.gramNote(l, err.Error())
			return err
		}
	}
	g := d.gramFor(l)
	g.mu.Lock()
	replySupported := l.guest == nil && g.link == l && g.replySupported
	if g.link == l {
		g.sendError = ""
		d.publishGramLocked(g)
	}
	g.mu.Unlock()
	route := gramstore.BatchRoute{To: recipientName}
	if replySupported && replyTo != "" {
		route.ReplyTo = replyTo
		route.ReplyBatchID = replyBatchID
	}
	post := func(ctx context.Context, body string, a *gramstore.Attachment, batchRoute gramstore.BatchRoute, alreadyNotified bool) (string, error) {
		ec, err := d.gramEngine(l)
		if err != nil {
			return "", err
		}
		var recipient *string
		if folderShare {
			// The terminal ID folderGramRecipient checked before the batch,
			// for every Gram of it: herdr resolves it to that terminal or
			// refuses, never to whoever has the name now.
			recipient = &recipientName
		} else if l.guest != nil {
			d.mu.Lock()
			// A single agent's guest gate posts to the shared agent
			// whatever to says; a combined guest Gram's link has no agent
			// list of its own.
			agents := l.agents
			if l.gram != nil {
				name := l.access.Load().AgentName
				agents = []herdrapi.AgentInfo{{Name: &name}}
			}
			for _, agent := range agents {
				if agent.Name != nil && strings.TrimSpace(*agent.Name) != "" {
					name := *agent.Name
					recipient = &name
					break
				}
			}
			d.mu.Unlock()
			if recipient == nil {
				return "", errors.New("The shared agent is not available for Gram")
			}
		}
		if l.guest != nil {
			p := herdrapi.GramPostParams{Text: body, To: recipient}
			if a != nil {
				p.File = &herdrapi.GramFileUpload{UploadID: a.UploadID, Name: a.Name, Mime: a.Mime}
			}
			id, err := l.guest.GramPost(ctx, p)
			if err == nil {
				d.gramRefresh(ctx, l)
			}
			return id, err
		}
		if batchRoute.To != "" {
			t := batchRoute.To
			recipient = &t
		}
		p := herdrapi.GramPostReplyParams{
			GramPostParams: herdrapi.GramPostParams{Text: body, To: recipient},
		}
		if a != nil {
			p.File = &herdrapi.GramFileUpload{UploadID: a.UploadID, Name: a.Name, Mime: a.Mime}
		}
		if batchRoute.ReplyTo != "" {
			// Carry reply_to on every attachment in the batch so subsequent
			// attachments stay on the reply route; suppress duplicate
			// notifications only when this exact (to, reply_to) route was
			// already notified earlier in the batch. A post with text always
			// notifies: the agent has not been told that text yet.
			rt := batchRoute.ReplyTo
			p.ReplyTo = &rt
			if alreadyNotified && body == "" {
				noNotify := false
				p.Notify = &noNotify
			}
		}
		res, extra, err := ec.GramPostReply(ctx, p)
		if err != nil {
			return "", err
		}
		var rearm chan struct{}
		g.mu.Lock()
		if g.link == l {
			id := res.Message.ID
			g.pending = append([]herdrapi.GramMessageInfo{res.Message}, deleteByID(g.pending, id)...)
			if extra.HasAny() {
				if g.pendingExtras == nil {
					g.pendingExtras = map[string]herdrapi.GramMessageExtras{}
				}
				g.pendingExtras[id] = extra
			} else {
				delete(g.pendingExtras, id)
			}
			if g.visible && extra.Notification != nil && extra.Notification.Status == "pending" {
				want := time.Now().Add(gramPollPendingNotification)
				if g.pendingWakeAt.IsZero() || want.Before(g.pendingWakeAt) {
					g.pendingWakeAt = want
				}
				rearm = g.rearm
			}
			d.publishGramLocked(g)
		}
		g.mu.Unlock()
		if rearm != nil {
			select {
			case rearm <- struct{}{}:
			default:
			}
		}
		return res.Message.ID, nil
	}
	err = c.SendBatch(ctx, text, staged, route, post)
	var se *gramstore.SendError
	if errors.As(err, &se) {
		d.gramNote(l, se.Note)
	}
	return err
}

// FolderGramMember is one agent a folder share's guest can write to.
// Terminal, its terminal ID, is who it is; Name only labels it, so a rename
// keeps the destination and a reused name never takes it over.
type FolderGramMember struct {
	Terminal string `json:"terminal"`
	Name     string `json:"name"`
}

// folderGramMembers are the agents a folder share's guest can write to, from
// one agent list: its named agents with a terminal, none when the reply is
// not the shared folder's or the folder is deleted.
func folderGramMembers(folderID string, agents []herdrapi.AgentInfo, folder *herdrapi.GuestFolderInfo) []FolderGramMember {
	members := []FolderGramMember{}
	if folder == nil || folder.ID != folderID || folder.Deleted {
		return members
	}
	for _, a := range agents {
		if a.TerminalID != "" && a.Name != nil && strings.TrimSpace(*a.Name) != "" {
			members = append(members, FolderGramMember{Terminal: a.TerminalID, Name: *a.Name})
		}
	}
	return members
}

// sameFolderScope reports whether two member lists hold the same terminals,
// in any order and whatever their names: a folder Gram's authorization.
func sameFolderScope(a, b []FolderGramMember) bool {
	terminals := func(ms []FolderGramMember) map[string]bool {
		set := make(map[string]bool, len(ms))
		for _, m := range ms {
			set[m.Terminal] = true
		}
		return set
	}
	return maps.Equal(terminals(a), terminals(b))
}

// folderGramRecipient is the member a folder share's guest writes to: the
// one whose terminal ID it chose, while that terminal is among members
// (herdr takes a terminal ID as `to`). No member is ever picked for the
// guest, and none is found by name: none chosen, or a terminal no longer in
// the folder, is an error.
func folderGramRecipient(folder, terminal string, members []FolderGramMember) (FolderGramMember, error) {
	if terminal == "" {
		return FolderGramMember{}, fmt.Errorf("Choose the agent in %s the message goes to.", folder)
	}
	i := slices.IndexFunc(members, func(m FolderGramMember) bool { return m.Terminal == terminal })
	if i < 0 {
		return FolderGramMember{}, fmt.Errorf("The agent you chose is no longer in %s. Choose who the message goes to.", folder)
	}
	return members[i], nil
}

func deleteByID(ms []herdrapi.GramMessageInfo, id string) []herdrapi.GramMessageInfo {
	out := make([]herdrapi.GramMessageInfo, 0, len(ms))
	for _, m := range ms {
		if m.ID != id {
			out = append(out, m)
		}
	}
	return out
}

// The system dialogs, opener and clipboard, replaced in tests.

func mygoOpenDialog(ctx context.Context) ([]string, error) {
	return mygo.Dialog.Open(mygo.OpenDialogOptions{Parent: mygo.CallerWindow(ctx), Title: "Attach", ButtonLabel: "Attach", Multiple: true})
}

// mygoSaveDialog asks where to save name, starting in the user's Downloads
// folder (downloadsFolder: the known folder on Windows, moved or not;
// XDG_DOWNLOAD_DIR on Linux), or the home folder when there is none. A bare
// name would start the dialog in the app's working directory.
func mygoSaveDialog(ctx context.Context, name string) (string, error) {
	return mygo.Dialog.Save(mygo.SaveDialogOptions{Parent: mygo.CallerWindow(ctx), DefaultPath: filepath.Join(saveFolder(), name), CreateDirectories: true})
}

func saveFolder() string {
	if dir, ok := downloadsFolder(); ok {
		if st, err := os.Stat(dir); err == nil && st.IsDir() {
			return dir
		}
	}
	home, _ := os.UserHomeDir()
	return home
}

var (
	shellOpenExternal = func(raw string) error { return mygo.Shell.OpenExternal(raw) }
	shellOpenPath     = func(path string) error { return mygo.Shell.OpenPath(path) }
)

func mygoOpenExternal(raw string) error {
	return withoutWebKitSandboxOff(func() error { return shellOpenExternal(raw) })
}

func mygoOpenPath(path string) error {
	return withoutWebKitSandboxOff(func() error { return shellOpenPath(path) })
}

func mygoWriteText(text string) { mygo.Clipboard.WriteText(text) }
