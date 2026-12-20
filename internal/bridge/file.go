package bridge

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
)

const (
	// maxRemoteFileBytes is the hard ceiling for in-memory ReadFile regardless of caller request.
	maxRemoteFileBytes int64 = 10 << 20
	// maxRemoteStreamFileBytes is the hard ceiling for streaming ReadFileTo (matches Gram's 100 MiB).
	maxRemoteStreamFileBytes int64 = 100 << 20
	// maxHeaderLineBytes bounds each metadata line returned by the remote file helper.
	maxHeaderLineBytes = 8 << 10
	// streamChunkBytes is the chunk size used when streaming a remote file over SSH.
	streamChunkBytes = 64 << 10
)

// FileTooLargeError wraps ErrFileTooLarge with the remote file's byte size and enforced limit.
type FileTooLargeError struct {
	Size  int64
	Limit int64
}

func (e *FileTooLargeError) Error() string {
	return ErrFileTooLarge.Error()
}

func (e *FileTooLargeError) Unwrap() error {
	return ErrFileTooLarge
}

var (
	// ErrFileNotFound means the target file does not exist on the remote host.
	ErrFileNotFound = errors.New("file not found")
	// ErrFileSymlink means the target file is a symbolic link, which is refused.
	ErrFileSymlink = errors.New("symbolic links cannot be previewed")
	// ErrFileNotRegular means the target is a directory, device, FIFO, or other non-regular file.
	ErrFileNotRegular = errors.New("only regular files can be previewed")
	// ErrFileTooLarge means the file exceeds the allowed size limit.
	ErrFileTooLarge = errors.New("file exceeds size limit")
	// ErrFilePermission means the remote host refused permission to read the file.
	ErrFilePermission = errors.New("permission denied")
	// ErrFileInvalidCwd means the agent working directory is missing or invalid on the remote host.
	ErrFileInvalidCwd = errors.New("agent working directory is unavailable")
	// ErrFileInvalidPath means the requested or resolved path is malformed.
	ErrFileInvalidPath = errors.New("invalid file path")
)

// ReadFileResult holds the canonical paths and bounded bytes read from the remote host.
type ReadFileResult struct {
	RealPath string
	RealCwd  string
	Data     []byte
}

// ReadFileMeta holds the canonical paths, exact byte size, and modification time
// (Unix nanoseconds) of a streamed remote file.
type ReadFileMeta struct {
	RealPath  string
	RealCwd   string
	Size      int64
	ModTimeNs int64
}

// remoteReadFileCmd is a fixed, constant command with zero caller interpolation.
// Parameters (maxBytes, cwd, reqPath) are passed solely over stdin so filenames
// cannot influence shell parsing or execute arbitrary commands.
// Open components against pinned directory descriptors and stream in 64 KiB
// chunks without holding the whole file in memory on the remote host. Do not
// fall back to a separate shell check + read: that can follow a replacement symlink.
const remoteReadFileCmd = `python3 -I -S -c '
import os, stat, sys

def fail(reason):
    sys.exit("HERDR_ERR:" + reason)

inp = sys.stdin.buffer
limit_line = inp.readline()
cwd_line = inp.readline()
req_line = inp.readline()
if not limit_line.endswith(b"\n") or not cwd_line.endswith(b"\n") or not req_line.endswith(b"\n"):
    fail("bad_input")
limit = int(limit_line[:-1].decode("utf-8"))
cwd = cwd_line[:-1].decode("utf-8")
request = req_line[:-1].decode("utf-8")
if cwd and not os.path.isdir(cwd):
    fail("invalid_cwd")
root = os.path.realpath(cwd) if cwd else ""
if "\n" in root or "\r" in root:
    fail("invalid_cwd")
target = os.path.join(root, request)
flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
try:
    parent = os.open("/", flags | os.O_DIRECTORY)
    parts = target.lstrip("/").split("/")
    for component in parts[:-1]:
        if component in ("", ".", ".."):
            fail("invalid_path")
        child = os.open(component, flags | os.O_DIRECTORY, dir_fd=parent)
        os.close(parent)
        parent = child
    name = parts[-1]
    mode = os.stat(name, dir_fd=parent, follow_symlinks=False).st_mode
    if stat.S_ISLNK(mode):
        fail("symlink")
    if not stat.S_ISREG(mode):
        fail("not_regular")
    fd = os.open(name, flags, dir_fd=parent)
    os.close(parent)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode):
        os.close(fd)
        fail("not_regular")
    size = info.st_size
    if size > limit:
        os.close(fd)
        fail("too_large:" + str(size))
    out = sys.stdout.buffer
    out.write((root + "\n" + target + "\n" + str(size) + "\n" + str(info.st_mtime_ns) + "\n").encode("utf-8"))
    out.flush()
    if inp.readline() != b"go\n":
        os.close(fd)
        sys.exit(0)
    sent = 0
    with os.fdopen(fd, "rb") as f:
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            sent += len(chunk)
            if sent > limit:
                fail("too_large:" + str(sent))
            out.write(chunk)
    out.flush()
except BrokenPipeError:
    sys.exit(0)
except FileNotFoundError:
    fail("not_found")
except PermissionError:
    fail("permission_denied")
except NotADirectoryError:
    fail("symlink")
except OSError:
    fail("invalid_path")
'`

// ReadFile reads one bounded regular file over the existing SSH connection.
// Symlinks, non-regular files, and files exceeding maxBytes are rejected on the
// remote host and again on the client side. Files that grow or shrink mid-read
// return the bytes actually read up to maxBytes.
func (c *Client) ReadFile(ctx context.Context, cwd, reqPath string, maxBytes int64) (ReadFileResult, error) {
	if maxBytes <= 0 || maxBytes > maxRemoteFileBytes {
		maxBytes = maxRemoteFileBytes
	}
	var buf bytes.Buffer
	meta, err := c.readFileTo(ctx, cwd, reqPath, maxBytes, &buf, false, nil, nil)
	if err != nil {
		return ReadFileResult{}, err
	}
	data := buf.Bytes()
	if data == nil {
		data = []byte{}
	}
	return ReadFileResult{
		RealPath: meta.RealPath,
		RealCwd:  meta.RealCwd,
		Data:     data,
	}, nil
}

// ReadFileTo streams one bounded regular file over SSH directly into dst in
// chunks without holding the whole file in memory on either side.
// When onHeader is non-nil, it is called after metadata (realpath, size, mtime)
// arrives and before any payload bytes are transferred. Returning (false, nil)
// stops cleanly with 0 payload bytes transferred; returning an error aborts with
// that error.
func (c *Client) ReadFileTo(ctx context.Context, cwd, reqPath string, maxBytes int64, dst io.Writer, onHeader func(ReadFileMeta) (bool, error), onProgress func(done, total int64)) (ReadFileMeta, error) {
	return c.readFileTo(ctx, cwd, reqPath, maxBytes, dst, true, onHeader, onProgress)
}

func (c *Client) readFileTo(ctx context.Context, cwd, reqPath string, maxBytes int64, dst io.Writer, exactSize bool, onHeader func(ReadFileMeta) (bool, error), onProgress func(done, total int64)) (ReadFileMeta, error) {
	if ctx.Err() != nil {
		return ReadFileMeta{}, Unsent(ctx, nil)
	}
	if reqPath == "" || strings.ContainsAny(reqPath, "\x00\r\n") {
		return ReadFileMeta{}, ErrFileInvalidPath
	}
	if cwd != "" && (!strings.HasPrefix(cwd, "/") || strings.ContainsAny(cwd, "\x00\r\n")) {
		return ReadFileMeta{}, ErrFileInvalidCwd
	}
	if !strings.HasPrefix(reqPath, "/") && cwd == "" {
		return ReadFileMeta{}, ErrFileInvalidCwd
	}
	if maxBytes <= 0 || maxBytes > maxRemoteStreamFileBytes {
		maxBytes = maxRemoteStreamFileBytes
	}

	s, in, err := c.start(ctx, remoteReadFileCmd, true)
	if err != nil {
		return ReadFileMeta{}, err
	}
	defer s.Close()
	inClosed := false
	closeIn := func() error {
		if inClosed {
			return nil
		}
		inClosed = true
		return in.Close()
	}
	defer func() { _ = closeIn() }()

	payload := strconv.FormatInt(maxBytes, 10) + "\n" + cwd + "\n" + reqPath + "\n"
	if onHeader == nil {
		payload += "go\n"
	}
	_, writeErr := io.WriteString(in, payload)
	var closeErr error
	if onHeader == nil {
		closeErr = closeIn()
	}
	if writeErr != nil {
		if ctx.Err() != nil {
			return ReadFileMeta{}, ctx.Err()
		}
		return ReadFileMeta{}, fmt.Errorf("write remote file request: %w", writeErr)
	}
	if closeErr != nil && ctx.Err() != nil {
		return ReadFileMeta{}, ctx.Err()
	}

	readHeaderLine := func() (string, error) {
		line, err := readBoundedLine(s.r, maxHeaderLineBytes)
		if err != nil {
			_ = closeIn()
			return "", finishReadFileErr(ctx, s, err, maxBytes)
		}
		return line, nil
	}
	realCwd, err := readHeaderLine()
	if err != nil {
		return ReadFileMeta{}, err
	}
	realTarget, err := readHeaderLine()
	if err != nil {
		return ReadFileMeta{}, err
	}
	sizeLine, err := readHeaderLine()
	if err != nil {
		return ReadFileMeta{}, err
	}
	mtimeLine, err := readHeaderLine()
	if err != nil {
		return ReadFileMeta{}, err
	}
	if !strings.HasPrefix(realTarget, "/") {
		return ReadFileMeta{}, ErrFileInvalidPath
	}
	if cwd != "" && !strings.HasPrefix(realCwd, "/") {
		return ReadFileMeta{}, ErrFileInvalidCwd
	}
	expectedSize, err := strconv.ParseInt(strings.TrimSpace(sizeLine), 10, 64)
	if err != nil || expectedSize < 0 {
		return ReadFileMeta{}, ErrFileInvalidPath
	}
	modTimeNs, err := strconv.ParseInt(strings.TrimSpace(mtimeLine), 10, 64)
	if err != nil {
		return ReadFileMeta{}, ErrFileInvalidPath
	}
	if expectedSize > maxBytes {
		return ReadFileMeta{}, &FileTooLargeError{Size: expectedSize, Limit: maxBytes}
	}

	meta := ReadFileMeta{
		RealPath:  realTarget,
		RealCwd:   realCwd,
		Size:      expectedSize,
		ModTimeNs: modTimeNs,
	}

	if onHeader != nil {
		cont, herr := onHeader(meta)
		if herr != nil {
			_ = closeIn()
			return ReadFileMeta{}, herr
		}
		if !cont {
			_ = closeIn()
			if waitErr := s.sess.Wait(); waitErr != nil {
				if ctx.Err() != nil {
					return ReadFileMeta{}, ctx.Err()
				}
				if mapped := classifyReadFileStderr(s.stderr.String(), maxBytes); mapped != nil {
					return ReadFileMeta{}, mapped
				}
				return ReadFileMeta{}, classifyExit(s.stderr.String(), waitErr)
			}
			if ctx.Err() != nil {
				return ReadFileMeta{}, ctx.Err()
			}
			return meta, nil
		}
		_, writeErr = io.WriteString(in, "go\n")
		closeErr = closeIn()
		if writeErr != nil {
			if ctx.Err() != nil {
				return ReadFileMeta{}, ctx.Err()
			}
			return ReadFileMeta{}, fmt.Errorf("write remote file go signal: %w", writeErr)
		}
		if closeErr != nil && ctx.Err() != nil {
			return ReadFileMeta{}, ctx.Err()
		}
	}

	if onProgress != nil {
		onProgress(0, expectedSize)
	}

	buf := make([]byte, streamChunkBytes)
	var done int64
	for {
		if err := ctx.Err(); err != nil {
			return ReadFileMeta{}, err
		}
		n, rerr := s.r.Read(buf)
		if n > 0 {
			done += int64(n)
			if done > maxBytes {
				return ReadFileMeta{}, &FileTooLargeError{Size: done, Limit: maxBytes}
			}
			if _, werr := dst.Write(buf[:n]); werr != nil {
				return ReadFileMeta{}, werr
			}
			if onProgress != nil {
				onProgress(done, expectedSize)
			}
		}
		if errors.Is(rerr, io.EOF) {
			break
		}
		if rerr != nil {
			return ReadFileMeta{}, finishReadFileErr(ctx, s, rerr, maxBytes)
		}
	}

	if waitErr := s.sess.Wait(); waitErr != nil {
		if mapped := classifyReadFileStderr(s.stderr.String(), maxBytes); mapped != nil {
			return ReadFileMeta{}, mapped
		}
		return ReadFileMeta{}, classifyExit(s.stderr.String(), waitErr)
	}
	if ctx.Err() != nil {
		return ReadFileMeta{}, ctx.Err()
	}
	if exactSize && done != expectedSize {
		return ReadFileMeta{}, io.ErrUnexpectedEOF
	}
	meta.Size = done
	return meta, nil
}

func readBoundedLine(r *bufio.Reader, limit int) (string, error) {
	var buf []byte
	for {
		chunk, err := r.ReadSlice('\n')
		buf = append(buf, chunk...)
		if len(buf) > limit {
			return "", ErrFileInvalidPath
		}
		switch {
		case err == nil:
			return string(buf[:len(buf)-1]), nil
		case errors.Is(err, bufio.ErrBufferFull):
			continue
		default:
			return "", err
		}
	}
}

func finishReadFileErr(ctx context.Context, s *Stream, readErr error, limit int64) error {
	waitErr := s.sess.Wait()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if strings.Contains(s.stderr.String(), "python3:") {
		return errors.New("file preview requires Python 3 on the connected machine")
	}
	if mapped := classifyReadFileStderr(s.stderr.String(), limit); mapped != nil {
		return mapped
	}
	if waitErr != nil {
		return classifyExit(s.stderr.String(), waitErr)
	}
	if errors.Is(readErr, io.EOF) {
		return ErrFileNotFound
	}
	return readErr
}

func classifyReadFileStderr(stderr string, limit int64) error {
	for line := range strings.SplitSeq(stderr, "\n") {
		code, ok := strings.CutPrefix(strings.TrimSpace(line), "HERDR_ERR:")
		if !ok {
			continue
		}
		code, rest, _ := strings.Cut(code, ":")
		switch code {
		case "not_found":
			return ErrFileNotFound
		case "symlink":
			return ErrFileSymlink
		case "not_regular":
			return ErrFileNotRegular
		case "too_large":
			if size, err := strconv.ParseInt(strings.TrimSpace(rest), 10, 64); err == nil && size > 0 {
				return &FileTooLargeError{Size: size, Limit: limit}
			}
			return ErrFileTooLarge
		case "permission_denied":
			return ErrFilePermission
		case "invalid_cwd":
			return ErrFileInvalidCwd
		case "invalid_path", "bad_input":
			return ErrFileInvalidPath
		}
	}
	return nil
}
