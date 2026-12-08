import { fetchLatestWaWebVersion } from "baileys";

// Verified against WhatsApp's current handshake for the 0.1.94 release.
const bundledVersion = [2, 3000, 1056658690];
const refreshIntervalMs = 30 * 60_000;
const retryIntervalMs = 60_000;

export function createWhatsAppWebVersionResolver(fetchVersion = fetchLatestWaWebVersion, now = Date.now) {
  let version = bundledVersion;
  let fetchedAt = 0;
  let refreshAt = 0;

  return {
    async resolve() {
      if (now() < refreshAt) return version;
      let refreshed = false;
      try {
        const result = await fetchVersion({ signal: AbortSignal.timeout(4_000), redirect: "error" });
        const candidate = result?.version;
        if (result?.isLatest && Array.isArray(candidate) && candidate.length === 3 &&
            candidate[0] === 2 && candidate[1] === 3000 && Number.isInteger(candidate[2]) &&
            candidate[2] >= version[2] && candidate[2] <= 0xffffffff) {
          version = candidate;
          refreshed = true;
        }
      } catch {
        // Keep the last known version when WhatsApp Web's version check is unavailable.
      }
      fetchedAt = now();
      refreshAt = fetchedAt + (refreshed ? refreshIntervalMs : retryIntervalMs);
      return version;
    },
    rejected() {
      refreshAt = Math.min(refreshAt, fetchedAt + retryIntervalMs);
    },
  };
}
