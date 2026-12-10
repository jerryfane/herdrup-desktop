package herdrapi

import "encoding/json"

// GramReplyPreview is the wire preview of the parent message a Gram replies to
// (herdr#808, until the pinned schema carries it).
type GramReplyPreview struct {
	ID          string `json:"id"`
	From        string `json:"from"`
	TextExcerpt string `json:"text_excerpt"`
	HasFile     bool   `json:"has_file"`
}

// GramNotification is the wire notification status for an owner-sent Gram
// (herdr#808, until the pinned schema carries it).
type GramNotification struct {
	Status        string `json:"status"`
	Target        string `json:"target,omitempty"`
	Via           string `json:"via,omitempty"`
	Detail        string `json:"detail,omitempty"`
	UpdatedUnixMs uint64 `json:"updated_unix_ms"`
}

// GramMessageExtras holds the additive herdr#808 fields on GramMessageInfo
// decoded alongside the schema-generated struct.
type GramMessageExtras struct {
	ReplyTo      string            `json:"reply_to,omitempty"`
	ReplyPreview *GramReplyPreview `json:"reply_preview,omitempty"`
	Notification *GramNotification `json:"notification,omitempty"`
	ReplyTarget  string            `json:"reply_target,omitempty"`
}

// HasAny reports whether any herdr#808 field is populated.
func (e GramMessageExtras) HasAny() bool {
	return e.ReplyTo != "" || e.ReplyPreview != nil || e.Notification != nil || e.ReplyTarget != ""
}

// GramPostReplyParams extends GramPostParams on the wire with optional reply_to
// and notify fields (herdr#808). ReplyTo must only be set when the server
// advertises capabilities.gram_reply.
type GramPostReplyParams struct {
	File    *GramFileUpload `json:"file,omitempty"`
	Text    string          `json:"text"`
	To      *string         `json:"to,omitempty"`
	ReplyTo *string         `json:"reply_to,omitempty"`
	Notify  *bool           `json:"notify,omitempty"`
}

type gramMessageExtrasWire struct {
	ID           string            `json:"id"`
	ReplyTo      string            `json:"reply_to,omitempty"`
	ReplyPreview *GramReplyPreview `json:"reply_preview,omitempty"`
	Notification *GramNotification `json:"notification,omitempty"`
	ReplyTarget  string            `json:"reply_target,omitempty"`
}

func (w gramMessageExtrasWire) toExtras() GramMessageExtras {
	return GramMessageExtras{
		ReplyTo:      w.ReplyTo,
		ReplyPreview: w.ReplyPreview,
		Notification: w.Notification,
		ReplyTarget:  w.ReplyTarget,
	}
}

// DecodeGramListExtras extracts per-message herdr#808 fields from a raw
// gram.list result JSON object, keyed by message ID. Returns nil when none of
// the messages carry extra fields.
func DecodeGramListExtras(raw json.RawMessage) map[string]GramMessageExtras {
	if len(raw) == 0 {
		return nil
	}
	var body struct {
		Messages []gramMessageExtrasWire `json:"messages"`
	}
	if err := json.Unmarshal(raw, &body); err != nil {
		return nil
	}
	var out map[string]GramMessageExtras
	for _, m := range body.Messages {
		ex := m.toExtras()
		if m.ID == "" || !ex.HasAny() {
			continue
		}
		if out == nil {
			out = make(map[string]GramMessageExtras)
		}
		out[m.ID] = ex
	}
	return out
}

// DecodeGramSentExtras extracts herdr#808 fields from a raw gram.post /
// gram.send result JSON object's `message`.
func DecodeGramSentExtras(raw json.RawMessage) GramMessageExtras {
	if len(raw) == 0 {
		return GramMessageExtras{}
	}
	var body struct {
		Message gramMessageExtrasWire `json:"message"`
	}
	if err := json.Unmarshal(raw, &body); err != nil {
		return GramMessageExtras{}
	}
	return body.Message.toExtras()
}
