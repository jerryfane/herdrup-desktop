// Minimal copy of the ChatFileViewer seam from SPEC-step2 section 3.
// src/chatFiles.ts belongs to another helper and wins on merge.

export type ChatFileKind =
  | "image"
  | "pdf"
  | "sheet"
  | "document"
  | "slides"
  | "audio"
  | "video"
  | "page"
  | "text"
  | "archive"
  | "other";

export interface ChatFile {
  id: string;
  title: string;
  path: string;
  kind: ChatFileKind;
  mime: string;
  size?: number;
  namedAt: number;
  exists: boolean;
  paneId: string;
  hostId: string;
}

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
