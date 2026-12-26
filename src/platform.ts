import { isMyGo, runtime } from "mygo-runtime";

/** The browser guest build (vite.web.config.ts's mode): no Go behind the page, Symbols draws the
 *  open stand-ins and there is no dictation. */
export const webGuest = import.meta.env.MODE === "guest-web";

/** Whether the page is running inside the native Android MyGo app. */
export function isAndroidApp(): boolean {
 return !webGuest && isMyGo() && (runtime().platform as string) === "android";
}

/** How this device refers to itself in prose: "this device" on Android, "this computer" on desktop. */
export function thisDeviceNoun(android = isAndroidApp()): string {
 return android ? "this device" : "this computer";
}

/** Capitalised form of thisDeviceNoun ("This device" on Android, "This computer" on desktop). */
export function ThisDeviceNoun(android = isAndroidApp()): string {
 return android ? "This device" : "This computer";
}

/** Whether Symbols draws the real SF Symbols: the app on macOS (symbols_darwin.go). */
export function appleSymbols(): boolean {
 return !webGuest && navigator.platform.startsWith("Mac");
}
