package main

import (
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	tinyASRCommit  = "c2e03f26442ab2e4b9e14c3919a85eede2f86d84"
	tinyASRBaseURL = "https://raw.githubusercontent.com/dkaraush/tinyasr/" + tinyASRCommit + "/models/"
	// tinyASRMaxUnpackedBytes caps decompressed pack size as a gzip-bomb guard.
	tinyASRMaxUnpackedBytes = 128 << 20
	tinyASRDownloadTimeout  = 20 * time.Minute
	tinyASRPartialPattern   = ".tinyasr-*.tmp"
)

// tinyASRFile is one pinned immutable gzipped model file from dkaraush/tinyasr.
type tinyASRFile struct {
	Name   string // unpacked filename stored in <userData>/speech/tinyasr/
	URL    string // pinned immutable .gz URL
	Size   int64  // exact compressed .gz byte size
	SHA256 string // lowercase hex SHA-256 of the compressed .gz bytes
}

var tinyASRVADFile = tinyASRFile{
	Name:   "silero_vad.onnx",
	URL:    tinyASRBaseURL + "silero_vad.onnx.gz",
	Size:   1936861,
	SHA256: "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13",
}

// tinyASRPacks lists the pinned TinyASR language-group packs (commit c2e03f26).
// English, Spanish, Italian and Portuguese share en-es-it-pt.tzf.
var tinyASRPacks = map[string]tinyASRFile{
	"en-es-it-pt.tzf":       {Name: "en-es-it-pt.tzf", URL: tinyASRBaseURL + "en-es-it-pt.tzf.gz", Size: 32201841, SHA256: "7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20"},
	"en-ru-uk.tzf":          {Name: "en-ru-uk.tzf", URL: tinyASRBaseURL + "en-ru-uk.tzf.gz", Size: 33400935, SHA256: "5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53"},
	"fr-de.tzf":             {Name: "fr-de.tzf", URL: tinyASRBaseURL + "fr-de.tzf.gz", Size: 32274593, SHA256: "bad824503ae2250abab9004e36e863746e540209e01200a2294314e185a6b226"},
	"nl-sv-no-da-is-af.tzf": {Name: "nl-sv-no-da-is-af.tzf", URL: tinyASRBaseURL + "nl-sv-no-da-is-af.tzf.gz", Size: 38278216, SHA256: "f3953e13b986071c11fc333ae6d9ca973fc0a67e9364fb5203e4ac7082e8d234"},
	"pl-cs-sk.tzf":          {Name: "pl-cs-sk.tzf", URL: tinyASRBaseURL + "pl-cs-sk.tzf.gz", Size: 31813790, SHA256: "571550b959e5214de3d8426db75cf108eda63bb532795200c32f0838fbb91849"},
	"bg-sr-hr-bs-sl-mk.tzf": {Name: "bg-sr-hr-bs-sl-mk.tzf", URL: tinyASRBaseURL + "bg-sr-hr-bs-sl-mk.tzf.gz", Size: 36792926, SHA256: "633afa5ce0d5f8395bf340c40d74135e8c688e9039d7a29b2f3793ceb1fe55a9"},
	"hu-fi-et.tzf":          {Name: "hu-fi-et.tzf", URL: tinyASRBaseURL + "hu-fi-et.tzf.gz", Size: 37774766, SHA256: "1a9748a89206e1dd0d34111d36e9c26e6ce81118da9258287601adcaaebca353"},
	"ro-sq.tzf":             {Name: "ro-sq.tzf", URL: tinyASRBaseURL + "ro-sq.tzf.gz", Size: 36809390, SHA256: "3ded1e7a2330cf38ebabbf1521d90f91ab6f3c32fbf01be009910fc190546d91"},
	"el.tzf":                {Name: "el.tzf", URL: tinyASRBaseURL + "el.tzf.gz", Size: 35845004, SHA256: "d3f8672c1908d2bcc34c92ee33b32ea89deea0c0e94559b923d5b4a7f3cc2361"},
	"lt-lv.tzf":             {Name: "lt-lv.tzf", URL: tinyASRBaseURL + "lt-lv.tzf.gz", Size: 36807639, SHA256: "908d833e27a77289c20ff114b9567e45836d33eb7b79af037df649906b7d6991"},
	"be.tzf":                {Name: "be.tzf", URL: tinyASRBaseURL + "be.tzf.gz", Size: 36771925, SHA256: "550c75a2e67f7d9a8f9a294a30d174ea3d4e6823035ce7905581f034c406f744"},
	"tr-az.tzf":             {Name: "tr-az.tzf", URL: tinyASRBaseURL + "tr-az.tzf.gz", Size: 31313514, SHA256: "84120b4649fa4d0d44888ef149d03cac9e4cdfd895d3dd17739f07cc63c85f67"},
	"ar.tzf":                {Name: "ar.tzf", URL: tinyASRBaseURL + "ar.tzf.gz", Size: 31288207, SHA256: "5fe1ead077de58c3ad899b9ca8f25bf64797872ca8f8a380d41a8ed927e8cbb4"},
	"he.tzf":                {Name: "he.tzf", URL: tinyASRBaseURL + "he.tzf.gz", Size: 37799563, SHA256: "dcda824d137c690816796803af6dfccaab82beb3a1d9387e446803b12aa2d365"},
	"fa.tzf":                {Name: "fa.tzf", URL: tinyASRBaseURL + "fa.tzf.gz", Size: 35815700, SHA256: "aaec798b1752cac92070a21f76ade1eb5773d118990345006f92891978a81514"},
	"zh.tzf":                {Name: "zh.tzf", URL: tinyASRBaseURL + "zh.tzf.gz", Size: 37248441, SHA256: "5c381dab6ed388ac485c957835e3fe0d67edaebf00c98163b0666dabab478eea"},
	"yue.tzf":               {Name: "yue.tzf", URL: tinyASRBaseURL + "yue.tzf.gz", Size: 39728127, SHA256: "8e7cce5aed5c546930259bb7f0eb5073b72194c2a403775b5b30e00c32fec29e"},
	"ja.tzf":                {Name: "ja.tzf", URL: tinyASRBaseURL + "ja.tzf.gz", Size: 38764152, SHA256: "a45ae9ceefd835f445129186d305162ee40a2c7603b2c8bd762e4a51cbb303d7"},
	"ko.tzf":                {Name: "ko.tzf", URL: tinyASRBaseURL + "ko.tzf.gz", Size: 37771646, SHA256: "90628502ceb88b0d06f7d47a0d01f2a2c5be7ff5df940050c8a58837396a24f0"},
	"vi.tzf":                {Name: "vi.tzf", URL: tinyASRBaseURL + "vi.tzf.gz", Size: 36794081, SHA256: "3181dd5e2382c447fb09e204b90dd43f5cf93d44dab32ee20bb2b162cee139bb"},
	"th-lo.tzf":             {Name: "th-lo.tzf", URL: tinyASRBaseURL + "th-lo.tzf.gz", Size: 36804890, SHA256: "eb8454822468b5d6b84846cd51ad92b1714278d435cefb818f8b43de68916e5c"},
	"id-ms.tzf":             {Name: "id-ms.tzf", URL: tinyASRBaseURL + "id-ms.tzf.gz", Size: 31307751, SHA256: "6182c427226c7ac59e92690fb86cde8414eba8ecb41af1d048bfb19d0e552756"},
	"hi-mr-ur.tzf":          {Name: "hi-mr-ur.tzf", URL: tinyASRBaseURL + "hi-mr-ur.tzf.gz", Size: 31845599, SHA256: "5f537351717b1770462a9d5b5c073e02a8f861b7610afcf517f7b7127cff3840"},
	"bn.tzf":                {Name: "bn.tzf", URL: tinyASRBaseURL + "bn.tzf.gz", Size: 35834382, SHA256: "acf676cdf33b97072f83224a5af7af105f1a4d86d7e448b6a4afc5d387cba791"},
	"gu-bn-pa-si-or-as.tzf": {Name: "gu-bn-pa-si-or-as.tzf", URL: tinyASRBaseURL + "gu-bn-pa-si-or-as.tzf.gz", Size: 38290793, SHA256: "5199fb8981ed019731d7baa1b078043607814b9c10ee76f0ef741a4583d9c83d"},
	"ta-te-kn-ml.tzf":       {Name: "ta-te-kn-ml.tzf", URL: tinyASRBaseURL + "ta-te-kn-ml.tzf.gz", Size: 38749394, SHA256: "650a602c38c3472f0edc7aed79419fa059dc1b8887dc2e49e2333503add04853"},
	"my.tzf":                {Name: "my.tzf", URL: tinyASRBaseURL + "my.tzf.gz", Size: 35838550, SHA256: "d0deec7b8c745e5f66424c3b98e745d300b0c5f881372a040216dfcbdffda7ce"},
	"en-km.tzf":             {Name: "en-km.tzf", URL: tinyASRBaseURL + "en-km.tzf.gz", Size: 30127841, SHA256: "3c967ecf85208ef859f8610084df306b844f01a82f072aeda1413f960774d590"},
	"ka-hy.tzf":             {Name: "ka-hy.tzf", URL: tinyASRBaseURL + "ka-hy.tzf.gz", Size: 36813389, SHA256: "28977ea8f4dae34968e1bc8f717dc8c34773fdbad97e5991c4fa369e22e5d73b"},
	"kk-ky.tzf":             {Name: "kk-ky.tzf", URL: tinyASRBaseURL + "kk-ky.tzf.gz", Size: 37766871, SHA256: "8cebf29c2f128fbbeed46a93681f47303dc80d0418a723671ba56fe2c2da1f06"},
	"uz.tzf":                {Name: "uz.tzf", URL: tinyASRBaseURL + "uz.tzf.gz", Size: 34192850, SHA256: "525696fb30a35ca5adb5615faec55553f451b9c2aa5401b33fa15bec2ae833b6"},
	"ku.tzf":                {Name: "ku.tzf", URL: tinyASRBaseURL + "ku.tzf.gz", Size: 36787172, SHA256: "9036cad19914bbdef6e57e75632c397bfea8a38fa2c247ac07098deb73e4b04a"},
	"tt-ba.tzf":             {Name: "tt-ba.tzf", URL: tinyASRBaseURL + "tt-ba.tzf.gz", Size: 37754690, SHA256: "ef115fb5378a2dfed47504c39383fb64a57561fdc417044e1732a2959b7feb7c"},
	"mn.tzf":                {Name: "mn.tzf", URL: tinyASRBaseURL + "mn.tzf.gz", Size: 36715471, SHA256: "4ad0c074a4996f2e7de27a96504b5967fb53dc218b1c701c7c7b34d87f50f295"},
	"tg.tzf":                {Name: "tg.tzf", URL: tinyASRBaseURL + "tg.tzf.gz", Size: 36742404, SHA256: "33eaf337b15c98673606e8865be06aa5847c329aed16fd623ac80cdf46592785"},
	"tk.tzf":                {Name: "tk.tzf", URL: tinyASRBaseURL + "tk.tzf.gz", Size: 36778359, SHA256: "17c8a03f92f6a80f3d20536fea81b685b8fe801f7b2226c767cf0f27fb27c967"},
	"am.tzf":                {Name: "am.tzf", URL: tinyASRBaseURL + "am.tzf.gz", Size: 36730123, SHA256: "51a75b6df8bdc1b1d220015c5a9849499dfe63b8e1c59b7e9d4fa5777f6bb827"},
}

var tinyASRPrimaryPack = map[string]string{
	"en": "en-es-it-pt.tzf", "es": "en-es-it-pt.tzf", "it": "en-es-it-pt.tzf", "pt": "en-es-it-pt.tzf",
	"ru": "en-ru-uk.tzf", "uk": "en-ru-uk.tzf",
	"fr": "fr-de.tzf", "de": "fr-de.tzf",
	"nl": "nl-sv-no-da-is-af.tzf", "sv": "nl-sv-no-da-is-af.tzf", "da": "nl-sv-no-da-is-af.tzf", "is": "nl-sv-no-da-is-af.tzf", "af": "nl-sv-no-da-is-af.tzf",
	"pl": "pl-cs-sk.tzf", "cs": "pl-cs-sk.tzf", "sk": "pl-cs-sk.tzf",
	"bg": "bg-sr-hr-bs-sl-mk.tzf", "sr": "bg-sr-hr-bs-sl-mk.tzf", "hr": "bg-sr-hr-bs-sl-mk.tzf", "bs": "bg-sr-hr-bs-sl-mk.tzf", "sl": "bg-sr-hr-bs-sl-mk.tzf", "mk": "bg-sr-hr-bs-sl-mk.tzf",
	"hu": "hu-fi-et.tzf", "fi": "hu-fi-et.tzf", "et": "hu-fi-et.tzf",
	"ro": "ro-sq.tzf", "sq": "ro-sq.tzf",
	"el": "el.tzf",
	"lt": "lt-lv.tzf", "lv": "lt-lv.tzf",
	"be": "be.tzf",
	"tr": "tr-az.tzf", "az": "tr-az.tzf",
	"ar": "ar.tzf",
	"he": "he.tzf", "iw": "he.tzf",
	"fa":  "fa.tzf",
	"yue": "yue.tzf",
	"ja":  "ja.tzf",
	"ko":  "ko.tzf",
	"vi":  "vi.tzf",
	"th":  "th-lo.tzf", "lo": "th-lo.tzf",
	"id": "id-ms.tzf", "in": "id-ms.tzf", "ms": "id-ms.tzf",
	"hi": "hi-mr-ur.tzf", "mr": "hi-mr-ur.tzf", "ur": "hi-mr-ur.tzf",
	"bn": "bn.tzf",
	"gu": "gu-bn-pa-si-or-as.tzf", "pa": "gu-bn-pa-si-or-as.tzf", "si": "gu-bn-pa-si-or-as.tzf", "or": "gu-bn-pa-si-or-as.tzf", "as": "gu-bn-pa-si-or-as.tzf",
	"ta": "ta-te-kn-ml.tzf", "te": "ta-te-kn-ml.tzf", "kn": "ta-te-kn-ml.tzf", "ml": "ta-te-kn-ml.tzf",
	"my": "my.tzf",
	"km": "en-km.tzf",
	"ka": "ka-hy.tzf", "hy": "ka-hy.tzf",
	"kk": "kk-ky.tzf", "ky": "kk-ky.tzf",
	"tt": "tt-ba.tzf", "ba": "tt-ba.tzf",
	"mn": "mn.tzf",
	"tg": "tg.tzf",
	"tk": "tk.tzf",
	"am": "am.tzf",
}

// tinyASRPackForLocale resolves a BCP 47 locale (e.g. "en-US", "it_IT", "zh-TW")
// to its pinned TinyASR pack and the exact language code TinyASR expects.
func tinyASRPackForLocale(locale string) (pack tinyASRFile, lang string, ok bool) {
	norm := strings.ToLower(strings.TrimSpace(strings.ReplaceAll(locale, "_", "-")))
	if norm == "" {
		return tinyASRFile{}, "", false
	}
	parts := strings.Split(norm, "-")
	primary := parts[0]
	hasSubtag := func(want string) bool {
		for _, p := range parts[1:] {
			if p == want {
				return true
			}
		}
		return false
	}
	switch primary {
	case "zh":
		if hasSubtag("yue") {
			return tinyASRPacks["yue.tzf"], "yue", true
		}
		if hasSubtag("hant") || hasSubtag("tw") || hasSubtag("hk") || hasSubtag("mo") {
			return tinyASRPacks["zh.tzf"], "zh-Hant", true
		}
		return tinyASRPacks["zh.tzf"], "zh-Hans", true
	case "nn":
		return tinyASRPacks["nl-sv-no-da-is-af.tzf"], "no-Nynorsk", true
	case "nb", "no":
		if hasSubtag("nynorsk") {
			return tinyASRPacks["nl-sv-no-da-is-af.tzf"], "no-Nynorsk", true
		}
		return tinyASRPacks["nl-sv-no-da-is-af.tzf"], "no-Bokmål", true
	case "sr":
		if hasSubtag("latn") {
			return tinyASRPacks["bg-sr-hr-bs-sl-mk.tzf"], "sr_latn", true
		}
		return tinyASRPacks["bg-sr-hr-bs-sl-mk.tzf"], "sr", true
	case "uz":
		if hasSubtag("cyrl") {
			return tinyASRPacks["uz.tzf"], "uz-Cyrl", true
		}
		return tinyASRPacks["uz.tzf"], "uz-Latn", true
	case "ckb":
		return tinyASRPacks["ku.tzf"], "ku-Sorani", true
	case "kmr":
		return tinyASRPacks["ku.tzf"], "ku-Kurmanji", true
	case "ku":
		if hasSubtag("arab") || hasSubtag("sorani") {
			return tinyASRPacks["ku.tzf"], "ku-Sorani", true
		}
		return tinyASRPacks["ku.tzf"], "ku-Kurmanji", true
	case "iw":
		return tinyASRPacks["he.tzf"], "he", true
	case "in":
		return tinyASRPacks["id-ms.tzf"], "id", true
	}
	packName, exists := tinyASRPrimaryPack[primary]
	if !exists {
		return tinyASRFile{}, "", false
	}
	return tinyASRPacks[packName], primary, true
}

// tinyASRPackStore manages verified on-demand downloads of TinyASR packs and
// Silero VAD into <dataDir>/speech/tinyasr.
type tinyASRPackStore struct {
	dir     string
	client  *http.Client
	vadFile tinyASRFile
	// lookup overrides tinyASRPackForLocale in tests.
	lookup func(locale string) (tinyASRFile, string, bool)

	mu       sync.Mutex
	inFlight map[string]bool
	wg       sync.WaitGroup
}

func newTinyASRPackStore(dataDir string) *tinyASRPackStore {
	s := &tinyASRPackStore{
		dir:      filepath.Join(dataDir, "speech", "tinyasr"),
		client:   &http.Client{Timeout: tinyASRDownloadTimeout},
		vadFile:  tinyASRVADFile,
		lookup:   tinyASRPackForLocale,
		inFlight: map[string]bool{},
	}
	s.removeAbandoned()
	return s
}

func (s *tinyASRPackStore) resolve(locale string) (pack tinyASRFile, lang string, ok bool) {
	if s == nil {
		return tinyASRFile{}, "", false
	}
	fn := s.lookup
	if fn == nil {
		fn = tinyASRPackForLocale
	}
	return fn(locale)
}

// ready returns the on-disk pack and VAD paths if both are already present.
func (s *tinyASRPackStore) ready(locale string) (packPath, vadPath, lang string, ok bool) {
	pack, lang, matched := s.resolve(locale)
	if !matched || s.dir == "" {
		return "", "", "", false
	}
	packPath = filepath.Join(s.dir, pack.Name)
	vadPath = filepath.Join(s.dir, s.vadFile.Name)
	if fileReady(packPath) && fileReady(vadPath) {
		return packPath, vadPath, lang, true
	}
	return "", "", "", false
}

// ensureAsync starts one background download for locale's pack and VAD if not
// already present or in flight. A failed download clears in-flight state so a
// later dictation retries it, never in a loop.
func (s *tinyASRPackStore) ensureAsync(locale string) {
	pack, _, matched := s.resolve(locale)
	if !matched || s.dir == "" {
		return
	}
	packPath := filepath.Join(s.dir, pack.Name)
	vadPath := filepath.Join(s.dir, s.vadFile.Name)
	if fileReady(packPath) && fileReady(vadPath) {
		return
	}
	s.mu.Lock()
	if s.inFlight == nil {
		s.inFlight = map[string]bool{}
	}
	if s.inFlight[pack.Name] {
		s.mu.Unlock()
		return
	}
	s.inFlight[pack.Name] = true
	s.wg.Add(1)
	s.mu.Unlock()

	go func() {
		defer func() {
			s.mu.Lock()
			delete(s.inFlight, pack.Name)
			s.mu.Unlock()
			s.wg.Done()
		}()
		ctx, cancel := context.WithTimeout(context.Background(), tinyASRDownloadTimeout)
		defer cancel()
		err := s.downloadFile(ctx, s.vadFile, vadPath)
		if err == nil {
			err = s.downloadFile(ctx, pack, packPath)
		}
		if err != nil {
			log.Printf("speech download: %v", err)
		}
	}()
}

// removeAbandoned deletes the partial files of downloads the app was quit in, once per app
// start. No running download is as old as its own time limit.
func (s *tinyASRPackStore) removeAbandoned() {
	partial, _ := filepath.Glob(filepath.Join(s.dir, tinyASRPartialPattern))
	for _, path := range partial {
		if info, err := os.Stat(path); err == nil && time.Since(info.ModTime()) > tinyASRDownloadTimeout {
			_ = os.Remove(path)
		}
	}
}

// withoutPath drops the local path from a file error: it holds the person's profile folder.
func withoutPath(err error) error {
	var file *os.PathError
	if errors.As(err, &file) {
		return fmt.Errorf("%s: %w", file.Op, file.Err)
	}
	var link *os.LinkError
	if errors.As(err, &link) {
		return fmt.Errorf("%s: %w", link.Op, link.Err)
	}
	return err
}

// downloadFile fetches spec unless it is there. Its error names the file and holds no local path.
func (s *tinyASRPackStore) downloadFile(ctx context.Context, spec tinyASRFile, destPath string) error {
	if fileReady(destPath) {
		return nil
	}
	client := s.client
	if client == nil {
		client = &http.Client{Timeout: tinyASRDownloadTimeout}
	}
	if err := downloadVerifiedGzip(ctx, client, spec, destPath); err != nil {
		return fmt.Errorf("%s: %w", spec.Name, withoutPath(err))
	}
	return nil
}

func fileReady(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular() && info.Size() > 0
}

// downloadVerifiedGzip downloads a pinned .gz file, verifies its exact
// compressed byte size and SHA-256, decompresses to a temp file in destPath's
// directory, and atomically renames it into place.
func downloadVerifiedGzip(ctx context.Context, client *http.Client, spec tinyASRFile, destPath string) error {
	if spec.Size <= 0 || len(spec.SHA256) != 64 {
		return errors.New("invalid speech pack pin")
	}
	if err := os.MkdirAll(filepath.Dir(destPath), 0o755); err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, spec.URL, nil)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("speech pack download failed: HTTP %d", resp.StatusCode)
	}
	if resp.ContentLength >= 0 && resp.ContentLength != spec.Size {
		return fmt.Errorf("speech pack size mismatch: got %d, want %d", resp.ContentLength, spec.Size)
	}

	hasher := sha256.New()
	limited := io.LimitReader(resp.Body, spec.Size+1)
	counted := &countingReader{r: io.TeeReader(limited, hasher)}
	gz, err := gzip.NewReader(counted)
	if err != nil {
		return err
	}
	defer gz.Close()

	tmp, err := os.CreateTemp(filepath.Dir(destPath), tinyASRPartialPattern)
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	success := false
	defer func() {
		if !success {
			_ = tmp.Close()
			_ = os.Remove(tmpPath)
		}
	}()

	written, err := io.Copy(tmp, io.LimitReader(gz, tinyASRMaxUnpackedBytes+1))
	if err != nil {
		return err
	}
	if written == 0 || written > tinyASRMaxUnpackedBytes {
		return errors.New("speech pack unpacked size out of range")
	}
	if err := gz.Close(); err != nil {
		return err
	}
	// Drain any remaining bytes up to the limit so exact compressed size and hash are verified.
	if _, err := io.Copy(io.Discard, counted); err != nil {
		return err
	}
	if counted.n != spec.Size {
		return fmt.Errorf("speech pack size mismatch: got %d, want %d", counted.n, spec.Size)
	}
	if got := hex.EncodeToString(hasher.Sum(nil)); got != spec.SHA256 {
		return fmt.Errorf("speech pack checksum mismatch: got %s, want %s", got, spec.SHA256)
	}
	if err := tmp.Sync(); err != nil {
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, destPath); err != nil {
		return err
	}
	success = true
	return nil
}

type countingReader struct {
	r io.Reader
	n int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}
