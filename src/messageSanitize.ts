import type { MarkedExtension } from "marked";

/** A task's box as text, for messages and files: the policy below drops the field marked writes. */
export const taskBox = (checked = false) => checked ? "☑ " : "☐ ";
export const TASK_BOXES: MarkedExtension = { renderer: { checkbox: ({ checked }) => taskBox(checked) } };

// Shared DOMPurify HTML sanitization policy for rendered Markdown messages in Chat
// (`chatMarkdown.ts`) and Gram (`gramMarkdown.ts`).
export const MESSAGE_SANITIZE_CONFIG = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: ["img", "video", "audio", "iframe", "style", "form", "input"],
  FORBID_ATTR: ["style"],
};
