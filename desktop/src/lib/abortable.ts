/** Older macOS WebKit versions support abort events but lack AbortSignal.any. */
export function installAbortSignalAny(): void {
  if (typeof AbortSignal.any === "function") return;
  Object.defineProperty(AbortSignal, "any", {
    configurable: true,
    writable: true,
    value(signals: AbortSignal[]) {
      const controller = new AbortController();
      const aborted = signals.find(signal => signal.aborted);
      if (aborted) controller.abort(aborted.reason);
      else for (const signal of signals) {
        signal.addEventListener("abort", () => controller.abort(signal.reason), {
          once: true,
          signal: controller.signal,
        });
      }
      return controller.signal;
    },
  });
}

/** Stop waiting without pretending that a native operation can be interrupted. */
export function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason || new DOMException("Aborted", "AbortError"));
    if (signal.aborted) { work.catch(() => {}); abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
