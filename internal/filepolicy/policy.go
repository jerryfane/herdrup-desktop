package filepolicy

import (
	_ "embed"
	"encoding/json"
	"reflect"
	"strings"
)

//go:embed secret_filenames.json
var secretFilenamesJSON []byte

//go:embed read_errors.json
var readErrorsJSON []byte

// Refusals say that a file cannot be read by this path, whatever is tried.
type Refusals struct {
	UnsupportedType, NotRegular, Traversal, HomeRelative, InvalidPath string
	SystemFile, HiddenFile, SecretFile, LinkEscapes, LinkRefused      string
}

// ReadErrors are the words the page recognises a failed file read by; src/chatFilePolicy.ts reads the same file.
var ReadErrors = func() (e struct {
	NotFound, OverLimitEnd string
	Refusals               `json:"refusals"`
}) {
	if err := json.Unmarshal(readErrorsJSON, &e); err != nil {
		panic(err)
	}
	for _, v := range []reflect.Value{reflect.ValueOf(e), reflect.ValueOf(e.Refusals)} {
		for i := range v.NumField() {
			if v.Field(i).IsZero() {
				panic("read_errors.json lacks " + v.Type().Field(i).Name)
			}
		}
	}
	return e
}()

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
