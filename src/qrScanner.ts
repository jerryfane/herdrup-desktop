import jsQR from "jsqr";
import { isMyGo, runtime } from "mygo-runtime";
import { Desk } from "./mygo";

function isAndroidNative(): boolean {
  try {
    return isMyGo() && (runtime().platform as string) === "android";
  } catch {
    return false;
  }
}

/** One camera lifetime. On Android uses MyGo's native CameraX + ZXing scanner
 *  (Desk.scanQR); on desktops and web guests uses getUserMedia + jsQR. Disposal
 *  stops an in-flight scan or permission request so no result lands after close. */
export function scanQR(video: HTMLVideoElement, found: (text: string) => void, unavailable: (message: string) => void): () => void {
  if (isAndroidNative()) {
    let disposed = false;
    const controller = new AbortController();
    void Desk.scanQR.with({ signal: controller.signal })().then(
      text => {
        if (disposed) return;
        disposed = true;
        if (text) found(text);
        else unavailable("Camera scan cancelled. Paste the code below or try again.");
      },
      err => {
        if (disposed) return;
        disposed = true;
        const msg = err instanceof Error ? err.message : "";
        if (/cancel/i.test(msg)) {
          unavailable("Camera scan cancelled. Paste the code below or try again.");
        } else if (/denied|permission/i.test(msg)) {
          unavailable("Camera access was denied. Allow herdrup to use the camera in Android settings, then try again.");
        } else {
          unavailable("The camera could not start. Paste the code below or try again.");
        }
      },
    );
    return () => {
      if (disposed) return;
      disposed = true;
      controller.abort();
    };
  }

  let disposed = false, stream: MediaStream | null = null, timer: ReturnType<typeof setTimeout> | undefined;
  const canvas = document.createElement("canvas"), context = canvas.getContext("2d", { willReadFrequently: true });
  function stop() {
    if (disposed) return;
    disposed = true; clearTimeout(timer);
    stream?.getTracks().forEach(track => track.stop()); stream = null;
    video.pause(); video.srcObject = null;
    document.removeEventListener("visibilitychange", visibility);
  }
  function fail(message: string) { if (!disposed) { stop(); unavailable(message); } }
  function visibility() { if (document.hidden) fail("The camera stopped when this window went into the background. Try again when you are ready."); }
  function frame() {
    if (disposed) return;
    try {
      if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0 && context) {
        const width = Math.min(960, video.videoWidth), height = Math.round(width * video.videoHeight / video.videoWidth);
        if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
        context.drawImage(video, 0, 0, width, height);
        const image = context.getImageData(0, 0, width, height), code = jsQR(image.data, width, height);
        if (code?.data) { const text = code.data; stop(); found(text); return; }
      }
      timer = setTimeout(frame, 150);
    } catch { fail("The camera image could not be read. Close this sheet and try again."); }
  }
  document.addEventListener("visibilitychange", visibility);
  void (async () => {
    try {
      if (!navigator.mediaDevices?.getUserMedia || !context) { fail("Camera capture is unavailable in this window."); return; }
      const acquired = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" } } });
      if (disposed) { acquired.getTracks().forEach(track => track.stop()); return; }
      stream = acquired; video.srcObject = acquired;
      for (const track of acquired.getVideoTracks()) track.addEventListener("ended", () => fail("The camera disconnected. Check it and try again."), { once: true });
      await video.play(); if (!disposed) frame();
    } catch (error) {
      const name = error instanceof DOMException ? error.name : "";
      fail(name === "NotAllowedError" || name === "SecurityError" ? "Camera access was denied. Allow herdrup to use the camera in your privacy settings, then try again." : name === "NotFoundError" ? "No camera was found. Connect a camera and try again." : "The camera could not start. Another app may be using it; close that app and try again.");
    }
  })();
  return stop;
}
