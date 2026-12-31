import type { MarkedExtension } from "marked";

/** A task's box as text, for messages and files: the policy below drops the field marked writes. */
export const taskBox = (checked = false) => checked ? "☑ " : "☐ ";
export const TASK_BOXES: MarkedExtension = { renderer: { checkbox: ({ checked }) => taskBox(checked) } };

/** Writes links to files of the agent's machine as plain paths: the policy below drops the address of `main.c:10` and
 *  `file:///work/a.md`, as both look like a scheme it does not know. linkChatFiles (chatFiles.ts) opens them. */
export const FILE_LINKS: MarkedExtension = {
  renderer: {
    link(token) {
      token.href = token.href
        .replace(/^file:\/\/(?:localhost)?(?=\/(?![\\/]|[a-z]:))/i, "")
        .replace(/^(?=[\w+.-]*\.[\w+-]+:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$)/, "./");
      return false;
    },
  },
};

// Shared DOMPurify HTML sanitization policy for rendered Markdown messages in Chat
// (`chatMarkdown.ts`) and Gram (`gramMarkdown.ts`).
export const MESSAGE_SANITIZE_CONFIG = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: ["img", "video", "audio", "iframe", "style", "form", "input"],
  FORBID_ATTR: ["style"],
};
