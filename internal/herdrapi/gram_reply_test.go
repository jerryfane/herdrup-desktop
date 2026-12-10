package herdrapi

import (
	"encoding/json"
	"reflect"
	"testing"
)

func TestGramPostReplyParamsRoundTrip(t *testing.T) {
	to := "vetrina"
	replyTo := "gram-parent-1"
	notify := true
	in := GramPostReplyParams{
		GramPostParams: GramPostParams{
			Text: "looks good",
			To:   &to,
			File: &GramFileUpload{UploadID: "up-1", Name: "diff.txt", Mime: "text/plain"},
		},
		ReplyTo: &replyTo,
		Notify:  &notify,
	}
	raw, err := json.Marshal(in)
	if err != nil {
		t.Fatal(err)
	}
	var got GramPostReplyParams
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, in) {
		t.Fatalf("round-trip mismatch:\ngot  %+v\nwant %+v", got, in)
	}

	// Omitted reply_to and notify do not appear on the wire.
	plainRaw, err := json.Marshal(GramPostReplyParams{GramPostParams: GramPostParams{Text: "plain"}})
	if err != nil {
		t.Fatal(err)
	}
	var plainObj map[string]any
	if err := json.Unmarshal(plainRaw, &plainObj); err != nil {
		t.Fatal(err)
	}
	if _, ok := plainObj["reply_to"]; ok {
		t.Fatalf("expected reply_to omitted, got %s", plainRaw)
	}
	if _, ok := plainObj["notify"]; ok {
		t.Fatalf("expected notify omitted, got %s", plainRaw)
	}
}

func TestDecodeGramExtrasRoundTrip(t *testing.T) {
	listJSON := json.RawMessage(`{
		"type": "gram_list",
		"messages": [
			{
				"id": "m2",
				"direction": "owner_to_agent",
				"from": "owner",
				"text": "ship it",
				"created_unix_ms": 2000,
				"reply_to": "m1",
				"reply_preview": {
					"id": "m1",
					"from": "vetrina",
					"text_excerpt": "ready to merge?",
					"has_file": true
				},
				"notification": {
					"status": "delivered_inbox",
					"target": "vetrina",
					"via": "inbox",
					"detail": "queued",
					"updated_unix_ms": 2500
				}
			},
			{
				"id": "m1",
				"direction": "agent_to_owner",
				"from": "vetrina",
				"text": "ready to merge?",
				"created_unix_ms": 1000,
				"reply_target": "vetrina"
			},
			{
				"id": "m0",
				"direction": "agent_to_owner",
				"from": "old-daemon",
				"text": "legacy",
				"created_unix_ms": 500
			}
		],
		"store_id": "s1",
		"digest": "d1",
		"has_more": false,
		"unread_count": 0
	}`)
	extras := DecodeGramListExtras(listJSON)
	if len(extras) != 2 {
		t.Fatalf("got %d extras, want 2: %+v", len(extras), extras)
	}
	m2 := extras["m2"]
	if m2.ReplyTo != "m1" || m2.ReplyPreview == nil || m2.ReplyPreview.ID != "m1" || m2.ReplyPreview.From != "vetrina" ||
		m2.ReplyPreview.TextExcerpt != "ready to merge?" || !m2.ReplyPreview.HasFile {
		t.Fatalf("m2 reply preview mismatch: %+v", m2)
	}
	if m2.Notification == nil || m2.Notification.Status != "delivered_inbox" || m2.Notification.Target != "vetrina" ||
		m2.Notification.Via != "inbox" || m2.Notification.Detail != "queued" || m2.Notification.UpdatedUnixMs != 2500 {
		t.Fatalf("m2 notification mismatch: %+v", m2.Notification)
	}
	m1 := extras["m1"]
	if m1.ReplyTarget != "vetrina" || m1.ReplyTo != "" || m1.Notification != nil {
		t.Fatalf("m1 extras mismatch: %+v", m1)
	}

	sentJSON := json.RawMessage(`{
		"type": "gram_sent",
		"store_id": "s1",
		"message": {
			"id": "m3",
			"direction": "owner_to_agent",
			"from": "owner",
			"text": "ack",
			"created_unix_ms": 3000,
			"reply_to": "m1",
			"notification": {
				"status": "pending",
				"target": "vetrina",
				"updated_unix_ms": 3001
			}
		}
	}`)
	sentExtra := DecodeGramSentExtras(sentJSON)
	if sentExtra.ReplyTo != "m1" || sentExtra.Notification == nil || sentExtra.Notification.Status != "pending" || sentExtra.Notification.Target != "vetrina" {
		t.Fatalf("sent extras mismatch: %+v", sentExtra)
	}
}
