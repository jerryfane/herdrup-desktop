package filepolicy

import (
	_ "embed"
	"encoding/json"
	"strings"
)

//go:embed secret_filenames.json
var secretFilenamesJSON []byte

type secretSpec struct {
	Extensions       []string `json:"extensions"`
	Basenames        []string `json:"basenames"`
	KeyPrefixes      []string `json:"keyPrefixes"`
	DataStems        []string `json:"dataStems"`
	DataStemPrefixes []string `json:"dataStemPrefixes"`
	DataExtensions   []string `json:"dataExtensions"`
}

var (
	secretExtensions       map[string]bool
	secretBasenames        map[string]bool
	secretKeyPrefixes      []string
	secretDataStems        map[string]bool
	secretDataStemPrefixes []string
	secretDataExtensions   map[string]bool
)

func init() {
	var spec secretSpec
	if err := json.Unmarshal(secretFilenamesJSON, &spec); err != nil {
		panic("filepolicy: invalid secret_filenames.json: " + err.Error())
	}
	secretExtensions = toLowerSet(spec.Extensions)
	secretBasenames = toLowerSet(spec.Basenames)
	secretKeyPrefixes = toLowerSlice(spec.KeyPrefixes)
	secretDataStems = toLowerSet(spec.DataStems)
	secretDataStemPrefixes = toLowerSlice(spec.DataStemPrefixes)
	secretDataExtensions = toLowerSet(spec.DataExtensions)
}

func toLowerSet(items []string) map[string]bool {
	m := make(map[string]bool, len(items))
	for _, s := range items {
		m[strings.ToLower(s)] = true
	}
	return m
}

func toLowerSlice(items []string) []string {
	out := make([]string, len(items))
	for i, s := range items {
		out[i] = strings.ToLower(s)
	}
	return out
}

// IsSecretFilename reports whether base is a sensitive/secret file name.
// Driven by the single shared secret_filenames.json used by both Go and TS.
func IsSecretFilename(base string) bool {
	lower := strings.ToLower(base)
	if secretBasenames[lower] {
		return true
	}
	for _, prefix := range secretKeyPrefixes {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	if dot := strings.LastIndexByte(lower, '.'); dot > 0 {
		stem := lower[:dot]
		ext := lower[dot+1:]
		if secretExtensions[ext] {
			return true
		}
		if secretDataExtensions[ext] {
			if secretDataStems[stem] {
				return true
			}
			for _, p := range secretDataStemPrefixes {
				if strings.HasPrefix(stem, p) && len(stem) > len(p) {
					return true
				}
			}
		}
	}
	return false
}
