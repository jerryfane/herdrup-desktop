package filepolicy

import (
	"encoding/json"
	"testing"
)

func TestSecretFilenamesFromSharedData(t *testing.T) {
	var parsed struct {
		TestCases []struct {
			Name   string `json:"name"`
			Secret bool   `json:"secret"`
		} `json:"testCases"`
	}
	if err := json.Unmarshal(secretFilenamesJSON, &parsed); err != nil {
		t.Fatalf("unmarshal testCases: %v", err)
	}
	if len(parsed.TestCases) == 0 {
		t.Fatal("expected non-empty testCases in secret_filenames.json")
	}
	for _, tc := range parsed.TestCases {
		if got := IsSecretFilename(tc.Name); got != tc.Secret {
			t.Errorf("IsSecretFilename(%q) = %v, want %v", tc.Name, got, tc.Secret)
		}
	}
}
