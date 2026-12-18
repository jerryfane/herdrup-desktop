import { Desk } from "./mygo";
import type { MCPConfig } from "./mygo";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = text;
  return node;
}

function group(heading: string, rows: HTMLElement[]): HTMLElement {
  const section = el("section", "settings-section");
  if (heading) section.append(el("h2", "settings-section-label", heading));
  const box = el("div", "settings-group");
  box.append(...rows);
  section.append(box);
  return section;
}

/** Settings -> MCP: shows the ready-to-copy MCP configuration snippet for
 *  the bundled herdrup-mcp binary so coding agents can talk to your own
 *  machines and the guest agents shared with you. */
export class McpSettings {
  readonly root = el("div", "settings-mcp");
  private readonly code = el("pre", "settings-mcp-code", "");
  private readonly binaryNote = el("p", "settings-voice-footer", "");
  private readonly copyConfigBtn: HTMLButtonElement;
  private readonly copyPathBtn: HTMLButtonElement;
  private current: MCPConfig | null = null;
  private readonly report: (error: unknown) => void;

  constructor(report: (error: unknown) => void) {
    this.report = report;

    const intro = el(
      "p",
      "settings-latency-hint",
      "Add this MCP server to Claude Code, Codex, omp, or any MCP client. It uses your saved machines and the agents shared with you.",
    );

    const codeWrap = el("div", "settings-mcp-snippet");
    codeWrap.append(this.code);

    this.copyConfigBtn = el("button", "settings-plain-row action", "Copy MCP config");
    this.copyConfigBtn.type = "button";
    this.copyConfigBtn.onclick = () => {
      if (!this.current) return;
      void Desk.gramCopyText(this.current.configJson).then(() => {
        this.copyConfigBtn.textContent = "Copied";
        window.setTimeout(() => { this.copyConfigBtn.textContent = "Copy MCP config"; }, 2000);
      }).catch(this.report);
    };

    this.copyPathBtn = el("button", "settings-plain-row action", "Copy binary path");
    this.copyPathBtn.type = "button";
    this.copyPathBtn.onclick = () => {
      if (!this.current) return;
      void Desk.gramCopyText(this.current.binaryPath).then(() => {
        this.copyPathBtn.textContent = "Copied";
        window.setTimeout(() => { this.copyPathBtn.textContent = "Copy binary path"; }, 2000);
      }).catch(this.report);
    };

    this.binaryNote.hidden = true;
    this.root.append(
      intro,
      group("MCP CONFIGURATION", [codeWrap, this.copyConfigBtn, this.copyPathBtn]),
      this.binaryNote,
    );
  }

  async refresh(): Promise<void> {
    try {
      const cfg = await Desk.mcpConfig();
      this.current = cfg;
      this.code.textContent = cfg.configJson;
      if (!cfg.binaryPresent) {
        this.binaryNote.textContent = `Binary not found at ${cfg.binaryPath} in this dev build. Build cmd/herdrup-mcp or use a packaged release.`;
        this.binaryNote.hidden = false;
      } else {
        this.binaryNote.hidden = true;
      }
    } catch (error) {
      this.report(error);
    }
  }
}
