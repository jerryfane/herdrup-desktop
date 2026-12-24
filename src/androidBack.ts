import { isMyGo, runtime } from "mygo-runtime";

export interface AndroidBackHooks {
  /** Returns open modal dialogs in DOM order (topmost last). */
  openDialogs(): HTMLDialogElement[];
  /** Whether a phone-layout detail page (agent chat/terminal or Settings detail) is covering the board. */
  detailOpen(): boolean;
  /** Closes the active phone-layout detail page and returns to the list. */
  closeDetail(): void;
}

export interface AndroidBackController {
  /** Re-syncs the WebView history guard entry with whether back can dismiss a dialog or detail view. */
  sync(): void;
  /** Removes listeners and observers. */
  dispose(): void;
}

const GUARD_KEY = "herdrupAndroidBackGuard";

export function isAndroidApp(): boolean {
  try {
    return isMyGo() && (runtime().platform as string) === "android";
  } catch {
    return false;
  }
}

/** Coordinates Android's hardware/gesture back button (and predictive back) with
 *  Herdrup's single-page modal and phone detail stack. MyGo's Android host checks
 *  WebView.canGoBack(), so keeping a single history sentinel entry whenever a
 *  dialog or detail view is open routes Back to closing that layer, and clears
 *  the sentinel at the root board so Back cleanly leaves the app. */
export function initAndroidBack(
  hooks: AndroidBackHooks,
  options?: {
    enabled?: boolean;
    win?: Pick<Window, "addEventListener" | "removeEventListener" | "history">;
    doc?: Pick<Document, "documentElement" | "body">;
    observe?: boolean;
  },
): AndroidBackController {
  const enabled = options?.enabled ?? isAndroidApp();
  if (!enabled) {
    return { sync() {}, dispose() {} };
  }
  const win = options?.win ?? window;
  const doc = options?.doc ?? document;
  doc.documentElement.classList.add("platform-android");

  let guardPushed = false;
  let ignoringPop = false;

  const canHandleBack = () => hooks.openDialogs().length > 0 || hooks.detailOpen();

  const sync = () => {
    const needGuard = canHandleBack();
    if (needGuard && !guardPushed) {
      guardPushed = true;
      try {
        win.history.pushState({ [GUARD_KEY]: true }, "");
      } catch {
        guardPushed = false;
      }
    } else if (!needGuard && guardPushed) {
      guardPushed = false;
      ignoringPop = true;
      try {
        win.history.back();
      } catch {
        ignoringPop = false;
      }
    }
  };

  const onPopState = () => {
    if (ignoringPop) {
      ignoringPop = false;
      return;
    }
    guardPushed = false;
    const dialogs = hooks.openDialogs();
    if (dialogs.length > 0) {
      const top = dialogs[dialogs.length - 1]!;
      top.close();
      sync();
      return;
    }
    if (hooks.detailOpen()) {
      hooks.closeDetail();
      sync();
    }
  };

  win.addEventListener("popstate", onPopState);

  let observer: MutationObserver | null = null;
  if ((options?.observe ?? true) && typeof MutationObserver !== "undefined" && doc.body) {
    observer = new MutationObserver(() => sync());
    observer.observe(doc.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["open", "data-detail"],
    });
  }
  // Native <dialog> elements fire non-bubbling `close` events; capture them so
  // dismissing a dialog via Cancel/scrim clears the history guard promptly.
  const onDialogClose = () => sync();
  if (doc.body && typeof doc.body.addEventListener === "function") {
    doc.body.addEventListener("close", onDialogClose, true);
  }

  sync();

  return {
    sync,
    dispose() {
      win.removeEventListener("popstate", onPopState);
      observer?.disconnect();
      if (doc.body && typeof doc.body.removeEventListener === "function") {
        doc.body.removeEventListener("close", onDialogClose, true);
      }
      doc.documentElement.classList.remove("platform-android");
    },
  };
}
