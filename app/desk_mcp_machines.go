package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

// mcpAddsWait bounds an add's wait for another one, or for the cleanup, which
// can take minutes when machines are offline.
const mcpAddsWait = 10 * time.Second

var errMCPConnectionEnded = errors.New("This connection has ended. Connect the AI app again.")

// mcpAddRecord is a machine whose grant for a connection may exist while the
// gateway does not know it. It is written before the grant is created, so that a
// grant never outlives an app that stopped in between. herdr keeps one live
// grant per device key, which is the connection's own: that finds it.
type mcpAddRecord struct {
	Account   string `json:"account"`
	CID       string `json:"cid"`
	DevicePub string `json:"devicePub"`
	Machine   string `json:"machine"` // saved, or hub/inner
	// GrantID is empty until the grant is known to exist. Once set, no other
	// grant of the key is this add's: another device may have made that one.
	GrantID string `json:"grantId,omitempty"`
}

func (d *Desk) mcpAddsPath() string { return filepath.Join(d.dir, "mcp-adds.json") }

func (d *Desk) readMCPAdds() ([]mcpAddRecord, error) {
	raw, err := os.ReadFile(d.mcpAddsPath())
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []mcpAddRecord
	if err := json.Unmarshal(raw, &out); err != nil {
		log.Printf("mcp-adds.json is unreadable, starting over: %v", err)
		return nil, nil
	}
	return out, nil
}

func (d *Desk) writeMCPAdds(records []mcpAddRecord) error {
	raw, err := json.Marshal(records)
	if err != nil {
		return err
	}
	return writeFileAtomic(d.mcpAddsPath(), raw)
}

// MCPConnectionAddMachines shares agents of more machines with a connection its
// AI app already uses. The grants are created first and then told to the gateway,
// all of them or none: when it refuses, they are revoked again. devicePub, from
// the connection's own grants, is for a gateway that does not know the key yet.
func (d *Desk) MCPConnectionAddMachines(ctx context.Context, cid, devicePub string, selections []MCPConnectSelection) error {
	cid = strings.TrimSpace(cid)
	if !mcpIDPattern.MatchString(cid) {
		return errors.New("invalid connection ID")
	}
	d.storeMu.Lock()
	st, err := d.load()
	d.storeMu.Unlock()
	if err != nil {
		return err
	}
	chosen, err := d.chooseMCPMachines(st.Machines, selections)
	if err != nil {
		return err
	}
	cur, err := d.account.Current()
	if err != nil {
		return err
	}
	if cur == nil {
		return errors.New("Sign in to HerdrUp in Settings first.")
	}

	wait, cancel := context.WithTimeout(ctx, mcpAddsWait)
	defer cancel()
	if !d.mcpAddsMu.LockCtx(wait) {
		return errors.New("An earlier change to your AI apps is still being finished. Try again in a moment.")
	}
	defer d.mcpAddsMu.Unlock()
	conns, err := d.mcpConnections(ctx)
	if err != nil {
		return err
	}
	i := slices.IndexFunc(conns, func(c MCPConnection) bool { return c.CID == cid })
	if i < 0 || conns[i].EndedMs != nil {
		return errMCPConnectionEnded
	}
	conn := conns[i]
	if !conn.CanEditMachines {
		return errors.New("Machines can't be added to a connection yet. Try again later.")
	}
	if conn.DevicePub != "" {
		devicePub = conn.DevicePub
	}
	if devicePub == "" {
		return errors.New("Use the AI app once, then add the machine.")
	}
	// A second grant for the same key would end the one the connection uses.
	for _, ch := range chosen {
		grants, err := d.mcpGrantsOf(ctx, ch.machine, ch.innerID, devicePub)
		if err != nil {
			return fmt.Errorf("couldn't reach %s: %w", ch.label, err)
		}
		if slices.ContainsFunc(grants, func(g herdrapi.McpGrantInfo) bool { return conn.uses(g.GrantID) }) {
			return fmt.Errorf("%s is already part of this connection. Close this window and open it again.", ch.label)
		}
	}

	records, err := d.readMCPAdds()
	if err != nil {
		return err
	}
	before := len(records)
	for _, ch := range chosen {
		records = append(records, mcpAddRecord{Account: cur.AccountID, CID: cid, DevicePub: devicePub, Machine: ch.id})
	}
	if err := d.writeMCPAdds(records); err != nil {
		return err
	}
	created, added, err := d.createMCPGrants(ctx, chosen, conn.Label, devicePub)
	for i, c := range created {
		records[before+i].GrantID = c.grantID
	}
	if err == nil {
		err = d.writeMCPAdds(records)
	}
	if err == nil {
		for i := range added {
			if j := slices.IndexFunc(conn.Machines, func(m MCPConnectionMachine) bool { return m.HostID == added[i].HostID }); j >= 0 {
				added[i].ReplacesGrantID = conn.Machines[j].GrantID
			}
		}
		var answered bool
		answered, err = d.postMCPMachines(ctx, cid, added)
		if !answered || err != nil {
			// The gateway may have added them, also when it refused the second
			// time: only its list tells.
			conns, listErr := d.mcpConnections(ctx)
			switch {
			case listErr == nil && mcpGrantInUse(conns, added[0].GrantID):
				err = nil
			case answered: // refused
			case listErr != nil:
				return fmt.Errorf("%w. It is not known yet whether the machines were added. Open AI apps again to see", listErr)
			default:
				err = errors.New("The gateway couldn't add the machines. Try again in a moment.")
			}
		}
	}
	if err == nil {
		if err := d.writeMCPAdds(records[:before]); err != nil {
			log.Printf("mcp-connect: forget added machines: %v", err) // the next list does
		}
		return nil
	}
	kept, undoErr := d.undoMCPAdds(context.WithoutCancel(ctx), records[before:], st.Machines)
	if writeErr := d.writeMCPAdds(append(records[:before:before], kept...)); writeErr != nil {
		log.Printf("mcp-connect: forget undone machines: %v", writeErr)
	}
	return wrapMCPRollbackErr(err, undoErr)
}

// uses reports whether the grant is one of the connection's own.
func (c MCPConnection) uses(grantID string) bool {
	return slices.ContainsFunc(c.Machines, func(m MCPConnectionMachine) bool { return m.GrantID == grantID })
}

// mcpGrantInUse reports whether one of conns has the grant.
func mcpGrantInUse(conns []MCPConnection, grantID string) bool {
	return slices.ContainsFunc(conns, func(c MCPConnection) bool { return c.uses(grantID) })
}

// mcpGrantsOf lists the live grants of one device key on a machine.
func (d *Desk) mcpGrantsOf(ctx context.Context, m Machine, innerID, devicePub string) ([]herdrapi.McpGrantInfo, error) {
	a := mcpMachineAnswer{innerID: innerID}
	err := d.withMCPClient(ctx, m, func(ctx context.Context, client *engine.Client) error {
		return askMCPGrants(ctx, client, &a)
	})
	return slices.DeleteFunc(a.grants, func(g herdrapi.McpGrantInfo) bool { return g.Revoked || g.DevicePub != devicePub }), err
}

// postMCPMachines tells the gateway of the new machines. Asking twice is safe, so
// an answer that was lost is asked for once more; answered is false when that one
// is lost too.
func (d *Desk) postMCPMachines(ctx context.Context, cid string, machines []mcpApproveMachinePayload) (answered bool, err error) {
	body := struct {
		Machines []mcpApproveMachinePayload `json:"machines"`
	}{machines}
	for range 2 {
		gctx, cancel := context.WithTimeout(ctx, 20*time.Second)
		status, raw, err := d.mcpGatewayDo(gctx, mcpGatewayOrigin, http.MethodPost, "/v1/mcp/connections/"+url.PathEscape(cid)+"/machines", body)
		cancel()
		if err == nil && status < http.StatusInternalServerError {
			return true, mcpMachinesError(status, raw)
		}
	}
	return false, nil
}

// mcpMachinesError is the gateway's answer to a change of a connection's
// machines, in words; nil when it made the change.
func mcpMachinesError(status int, raw []byte) error {
	if status == http.StatusOK {
		return nil
	}
	var body struct {
		Error string `json:"error"`
	}
	_ = json.Unmarshal(raw, &body)
	switch body.Error {
	case "connection_ended", "not_found":
		return errMCPConnectionEnded
	case "duplicate_host":
		return errors.New("This machine was just added from another device. Close this window and open it again.")
	case "duplicate_grant":
		return errors.New("This machine could not be added. Close this window and open it again.")
	case "too_many_machines":
		return fmt.Errorf("An AI app can use at most %d machines.", mcpMaxMachines)
	case "last_machine":
		return errors.New("This is the last machine of the connection. Revoke the connection instead.")
	}
	return mcpGatewayError(status, raw)
}

// undoMCPAdds revokes the grants of records that no connection uses, and returns
// the records that could not be settled yet, with why.
func (d *Desk) undoMCPAdds(ctx context.Context, records []mcpAddRecord, saved []Machine) (kept []mcpAddRecord, err error) {
	var failed []string
	for _, r := range records {
		hubID, innerID, _ := parseMCPMachineID(r.Machine)
		i := slices.IndexFunc(saved, func(m Machine) bool { return machineID(m) == hubID })
		if i < 0 {
			kept = append(kept, r) // until it is saved again
			continue
		}
		grants, err := d.mcpGrantsOf(ctx, saved[i], innerID, r.DevicePub)
		if r.GrantID != "" {
			grants = slices.DeleteFunc(grants, func(g herdrapi.McpGrantInfo) bool { return g.GrantID != r.GrantID })
		}
		if err == nil && len(grants) > 0 {
			// Listed after the grants: an older list may miss one in use by now.
			var conns []MCPConnection
			conns, err = d.mcpConnectionsOf(ctx, r.Account)
			if err == nil {
				for _, g := range grants {
					if !mcpGrantInUse(conns, g.GrantID) {
						err = errors.Join(err, d.revokeCreatedMCPGrants(ctx, []createdMCPGrant{{machine: saved[i], innerID: innerID, grantID: g.GrantID}}))
					}
				}
			}
		}
		if err != nil {
			log.Printf("mcp-connect: undo adding %s: %v", r.Machine, err)
			kept = append(kept, r)
			label := d.lookupMCPMachineLabel(r.Machine)
			if label == "" {
				label = machineLabel(saved[i])
			}
			failed = append(failed, label)
		}
	}
	if len(failed) > 0 {
		err = fmt.Errorf("the new access on %s couldn't be removed yet, it is tried again the next time you open AI apps", strings.Join(failed, ", "))
	}
	return kept, err
}

// mcpConnectionsOf lists the connections of account, and fails when another one
// is signed in by now: its list says nothing about the grants of account.
func (d *Desk) mcpConnectionsOf(ctx context.Context, account string) ([]MCPConnection, error) {
	conns, err := d.mcpConnections(ctx)
	if err != nil {
		return nil, err
	}
	if cur, err := d.account.Current(); err != nil || cur == nil || cur.AccountID != account {
		return nil, errors.New("the account changed")
	}
	return conns, nil
}

// settleMCPAdds cleans up after adds this app did not finish.
func (d *Desk) settleMCPAdds() {
	if !d.mcpAddsMu.TryLock() {
		return // an add or another cleanup is running
	}
	defer d.mcpAddsMu.Unlock()
	records, err := d.readMCPAdds()
	if err != nil {
		log.Printf("mcp-connect: unfinished adds: %v", err)
		return
	}
	cur, _ := d.account.Current()
	if len(records) == 0 || cur == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	d.storeMu.Lock()
	st, err := d.load()
	d.storeMu.Unlock()
	if err != nil {
		return
	}
	var mine, others []mcpAddRecord
	for _, r := range records {
		if r.Account == cur.AccountID {
			mine = append(mine, r)
		} else {
			others = append(others, r)
		}
	}
	kept, _ := d.undoMCPAdds(ctx, mine, st.Machines)
	if len(kept) == len(mine) {
		return
	}
	if err := d.writeMCPAdds(append(others, kept...)); err != nil {
		log.Printf("mcp-connect: unfinished adds: %v", err)
	}
}

// MCPConnectionRemoveMachine takes a machine off a connection that keeps others:
// its grant is revoked first, so that access ends even when the gateway is out of
// reach. Calling it again finishes the rest.
func (d *Desk) MCPConnectionRemoveMachine(ctx context.Context, cid string, machine MCPConnectionMachine) error {
	cid = strings.TrimSpace(cid)
	if !mcpIDPattern.MatchString(cid) || !mcpIDPattern.MatchString(machine.GrantID) {
		return errors.New("invalid connection ID")
	}
	d.storeMu.Lock()
	st, err := d.load()
	d.storeMu.Unlock()
	if err != nil {
		return err
	}
	if err := d.revokeGrantOnMachines(ctx, machine, st.Machines); err != nil {
		return fmt.Errorf("couldn't revoke access on %w", err)
	}
	gctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	status, raw, err := d.mcpGatewayDo(gctx, mcpGatewayOrigin, http.MethodDelete, "/v1/mcp/connections/"+url.PathEscape(cid)+"/machines/"+url.PathEscape(machine.GrantID), nil)
	if err != nil {
		return err
	}
	return mcpMachinesError(status, raw)
}
