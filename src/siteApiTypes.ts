// Wire types matching SITE-API.md (herdr#1056) and the SPEC-step2.md
// ChatFileViewer seam for the side panel.

export interface ViewerControl {
  id: string;
  label: string;
  icon: string;
  run(): void;
  value?: string;
  disabled?: boolean;
}

export interface ChatFileViewer {
  element: HTMLElement;
  controls(): ViewerControl[];
  onControlsChanged(cb: () => void): void;
  dispose(): void;
}

export type SiteSource = "process_tree" | "pane_env" | "owner_port";

export interface SiteInfo {
  id: string;
  pane_id: string;
  port: number;
  scheme: "http";
  host_label: string;
  pid?: number;
  process?: string;
  started_unix_ms: number;
  source: SiteSource;
}

export interface SiteListResult {
  type: "sites";
  sites: SiteInfo[];
  revision: number;
}

export interface SiteOpenPortResult {
  type: "site_opened";
  site: SiteInfo;
  revision: number;
}

export interface SiteTabHandle {
  tabId: string;
  paneId: string;
  siteId: string;
  startUrl: string;
  origin: string;
  host: string;
  port: number;
  cookieName: string;
}

export interface AgentOpenedNotice {
  agentName: string;
  url: string;
}

export type RuntimePlatformKind = "desktop" | "web" | "android";

export interface SiteBrowserBackend {
  platform(): RuntimePlatformKind;
  listSites(paneId: string): Promise<SiteListResult>;
  openPort(paneId: string, port: number): Promise<SiteOpenPortResult>;
  openTab(paneId: string, siteId: string, appOrigin: string): Promise<SiteTabHandle>;
  closeTab(tabId: string): Promise<void>;
  openPublicSite(url: string): Promise<void>;
  openExternalBrowser(url: string): void;
  /** Captures a cropped native screenshot at OUR physical-pixel coordinates. */
  captureCrop?(rect: { x: number; y: number; width: number; height: number }): Promise<Blob | null>;
  /** Subscribe to debounced site.list_changed events for this pane. */
  onSiteListChanged?(paneId: string, cb: () => void): () => void;
  /** Send a finalized comment message + cropped PNG attachments to the agent chat. */
  sendCommentMessage?(message: string, attachments: { name: string; blob: Blob }[]): Promise<void>;
}
