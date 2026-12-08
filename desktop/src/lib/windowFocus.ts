/**
 * Returns true when the window is hidden or unfocused and background timers may be throttled.
 */
export function isWindowBackgrounded(): boolean {
  return (
    typeof document !== "undefined" &&
    (Boolean(document.hidden) ||
      (typeof document.hasFocus === "function" && !document.hasFocus()))
  );
}
