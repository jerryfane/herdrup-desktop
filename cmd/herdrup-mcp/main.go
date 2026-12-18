// Command herdrup-mcp runs a local Model Context Protocol (MCP) stdio server
// giving coding agents access to the user's own Herdr agents and saved guest
// shares using the exact same transports and credentials as Herdrup Desktop.
//
// Usage:
//
//	herdrup-mcp [--data-dir DIR] [serve]
//	herdrup-mcp [--data-dir DIR] join [--json] <invite-link-or-code>
//	herdrup-mcp [--data-dir DIR] shares [--json]
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/mcp"
)

var version = "0.1.0"

func main() {
	if err := run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr); err != nil {
		fmt.Fprintf(os.Stderr, "herdrup-mcp: %v\n", err)
		os.Exit(1)
	}
}

func run(args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("herdrup-mcp", flag.ContinueOnError)
	fs.SetOutput(stderr)
	dataDirFlag := fs.String("data-dir", "", "Herdrup Desktop data directory (default: OS user config dir/herdrup, or $HERDRUP_DATA_DIR)")
	showVersion := fs.Bool("version", false, "print version and exit")
	fs.Usage = func() {
		fmt.Fprintf(stderr, "usage:\n  herdrup-mcp [--data-dir DIR] [serve]\n  herdrup-mcp [--data-dir DIR] join [--json] [--keep auto|account|device] <invite>\n  herdrup-mcp [--data-dir DIR] shares [--json]\n\nflags:\n")
		fs.PrintDefaults()
	}
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *showVersion {
		fmt.Fprintln(stdout, version)
		return nil
	}

	dataDir := *dataDirFlag
	if dataDir == "" {
		var err error
		dataDir, err = mcp.DefaultDataDir()
		if err != nil {
			return err
		}
	}

	rest := fs.Args()
	sub := "serve"
	if len(rest) > 0 {
		sub = rest[0]
		rest = rest[1:]
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()

	switch sub {
	case "serve":
		return runServe(ctx, dataDir, stdin, stdout)
	case "join":
		return runJoin(ctx, dataDir, rest, stdout, stderr)
	case "shares":
		return runShares(dataDir, rest, stdout, stderr)
	default:
		return fmt.Errorf("unknown subcommand %q (expected serve, join, or shares)", sub)
	}
}

func runServe(ctx context.Context, dataDir string, stdin io.Reader, stdout io.Writer) error {
	router := mcp.NewRouter(mcp.RouterOptions{DataDir: dataDir})
	defer router.Close()

	srv := mcp.NewServer(mcp.ServerInfo{
		Name:    "herdrup-mcp",
		Version: version,
	})
	router.RegisterTools(srv)
	err := srv.Serve(ctx, stdin, stdout)
	if errors.Is(err, context.Canceled) {
		return nil
	}
	return err
}

func runJoin(ctx context.Context, dataDir string, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("herdrup-mcp join", flag.ContinueOnError)
	fs.SetOutput(stderr)
	asJSON := fs.Bool("json", false, "output JSON")
	keep := fs.String("keep", "auto", "how to keep an account-capable share: auto, account, or device")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return errors.New("usage: herdrup-mcp join [--json] [--keep auto|account|device] <invite-link-or-code>")
	}
	inviteText := strings.TrimSpace(fs.Arg(0))
	if inviteText == "" {
		return errors.New("invite link or code is empty")
	}

	jctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	access, fingerprint, err := mcp.JoinGuest(jctx, dataDir, inviteText, mcp.JoinOptions{Keep: *keep})
	if err != nil {
		return err
	}
	if *asJSON {
		out := map[string]any{
			"share_id":      access.ID(),
			"owner":         access.OwnerName,
			"machine_label": access.MachineLabel,
			"agent_name":    access.DisplayTitle(),
			"agent_target":  access.AgentTarget,
			"folder_id":     access.FolderID,
			"fingerprint":   fingerprint,
			"account_bound": access.AccountBound,
		}
		if access.Account != "" {
			out["account"] = access.Account
		}
		return json.NewEncoder(stdout).Encode(out)
	}
	scope := "device"
	if access.AccountBound {
		scope = "account"
		if access.Account != "" {
			scope = "account (" + access.Account + ")"
		}
	}
	fmt.Fprintf(stdout, "Joined share %s\n  owner:   %s\n  machine: %s\n  agent:   %s\n  device:  %s\n  scope:   %s\n",
		access.ID(), access.OwnerName, access.MachineLabel, access.DisplayTitle(), fingerprint, scope)
	return nil
}

func runShares(dataDir string, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("herdrup-mcp shares", flag.ContinueOnError)
	fs.SetOutput(stderr)
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	shares, err := mcp.ListShares(dataDir)
	if err != nil {
		return err
	}
	if *asJSON {
		type item struct {
			ShareID      string `json:"share_id"`
			Owner        string `json:"owner"`
			MachineLabel string `json:"machine_label"`
			AgentName    string `json:"agent_name"`
			AgentTarget  string `json:"agent_target,omitempty"`
			FolderID     string `json:"folder_id,omitempty"`
			AccountBound bool   `json:"account_bound,omitempty"`
			AcceptedAt   string `json:"accepted_at"`
		}
		out := make([]item, 0, len(shares))
		for _, s := range shares {
			out = append(out, item{
				ShareID:      s.ID(),
				Owner:        s.OwnerName,
				MachineLabel: s.MachineLabel,
				AgentName:    s.DisplayTitle(),
				AgentTarget:  s.AgentTarget,
				FolderID:     s.FolderID,
				AccountBound: s.AccountBound,
				AcceptedAt:   s.AcceptedAt.UTC().Format(time.RFC3339),
			})
		}
		return json.NewEncoder(stdout).Encode(out)
	}
	if len(shares) == 0 {
		fmt.Fprintln(stdout, "No saved guest shares. Run `herdrup-mcp join <invite>` to accept one.")
		return nil
	}
	for _, s := range shares {
		fmt.Fprintf(stdout, "%s\t%s\t%s\t%s\n", s.ID(), s.OwnerName, s.MachineLabel, s.DisplayTitle())
	}
	return nil
}
