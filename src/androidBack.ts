import { isMyGo, runtime } from "mygo-runtime";

export interface AndroidBackHooks {
  /** Returns open modal dialogs in DOM order (topmost last). */
  openDialogs(): HTMLDialogElement[];
  /** Whether a dismissible phone-layout detail page or overlay is open. Must
   *  return true only when `closeDetail()` will actually close something. */
  detailOpen(): boolean;
  /** Closes the active dismissible layer and returns to the list. */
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
  return isMyGo() && (runtime().platform as string) === "android";
}

function requestDialogDismiss(dialog: HTMLDialogElement): void {
  const withRequestClose = dialog as HTMLDialogElement & { requestClose?: () => void };
  if (typeof withRequestClose.requestClose === "function") {
    withRequestClose.requestClose();
    return;
  }
  if (typeof dialog.dispatchEvent === "function" && typeof Event !== "undefined") {
    const cancel = new Event("cancel", { cancelable: true });
    if (!dialog.dispatchEvent(cancel)) {
      return;
    }
  }
  dialog.close();
}

/** Coordinates Android's hardware/gesture back button (and predictive back) with
 *  Herdrup's single-page modal and phone detail stack. MyGo's Android host checks
 *  WebView.canGoBack(), so keeping a single history sentinel entry whenever a
 *  dialog or dismissible detail view is open routes Back to closing that layer,
 *  and clears the sentinel at the root screen so Back cleanly leaves the app. */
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

  // Explicit 3-state guard lifecycle prevents losing sync when one layer closes
  // and another opens before the async popstate from history.back() arrives:
  // never pushState while a pop is still in flight; settle in onPopState instead.
  let guardState: "idle" | "pushed" | "popping" = "idle";

  const canHandleBack = () => hooks.openDialogs().length > 0 || hooks.detailOpen();

  const sync = () => {
    const needGuard = canHandleBack();
    if (guardState === "popping") {
      return;
    }
    if (needGuard && guardState === "idle") {
      guardState = "pushed";
      try {
        win.history.pushState({ [GUARD_KEY]: true }, "");
      } catch {
        guardState = "idle";
      }
    } else if (!needGuard && guardState === "pushed") {
      guardState = "popping";
      try {
        win.history.back();
      } catch {
        guardState = "idle";
      }
    }
  };

  const onPopState = () => {
    if (guardState === "popping") {
      guardState = "idle";
      sync();
      return;
    }
    guardState = "idle";
    const dialogs = hooks.openDialogs();
    if (dialogs.length > 0) {
      const top = dialogs[dialogs.length - 1]!;
      requestDialogDismiss(top);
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
