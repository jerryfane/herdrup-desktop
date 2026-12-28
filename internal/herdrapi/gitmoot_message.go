package herdrapi

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strconv"
)

// GitmootMessageShowParams are the parameters for `gitmoot.message.show`
// (`herdr#943`, advertised via `capabilities.gitmoot_message_show`).
type GitmootMessageShowParams struct {
	ID string `json:"id"`
	// Target is the agent whose chat shows the message (`herdr#949`). Older
	// servers ignore it.
	Target string `json:"target"`
}

// FlexID decodes a JSON string or integer ID into its canonical string form.
type FlexID string

func (f *FlexID) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		*f = ""
		return nil
	}
	if trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return err
		}
		*f = FlexID(s)
		return nil
	}
	var n int64
	if err := json.Unmarshal(trimmed, &n); err == nil {
		*f = FlexID(strconv.FormatInt(n, 10))
		return nil
	}
	var u uint64
	if err := json.Unmarshal(trimmed, &u); err == nil {
		*f = FlexID(strconv.FormatUint(u, 10))
		return nil
	}
	return fmt.Errorf("herdrapi: invalid id %s", string(trimmed))
}

// ResponseResultGitmootMessage is `gitmoot.message.show`'s result
// (`type: "gitmoot_message"`).
type ResponseResultGitmootMessage struct {
	Type      string  `json:"type"`
	ID        FlexID  `json:"id"`
	ThreadID  *FlexID `json:"thread_id,omitempty"`
	ReplyTo   *FlexID `json:"reply_to,omitempty"`
	From      string  `json:"from"`
	To        string  `json:"to"`
	Message   string  `json:"message"`
	CreatedAt string  `json:"created_at"`
	Kind      string  `json:"kind"`
}
