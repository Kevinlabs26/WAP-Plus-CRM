import http from "node:http";
import { isAbsolute, resolve } from "node:path";
import { createBaileysRequestHandler } from "./httpServer.mjs";
import { isValidWapToken, json, requestBody, writeCors } from "./httpUtil.mjs";

const RESERVED_WINDOWS_DEVICE_NAMES = new Set(["con", "prn", "aux", "nul"]);

/**
 * Validate an account identifier against the desktop/Windows safe lowercase rules.
 */
export function isValidSessionAccountId(rawValue) {
  const accountId = String(rawValue || "");
  if (!/^[a-z0-9_-]{1,64}$/.test(accountId)) return false;
  if (RESERVED_WINDOWS_DEVICE_NAMES.has(accountId)) return false;
  if (/^(com|lpt)[1-9]$/.test(accountId)) return false;
  return true;
}

function createHttpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function normalizeComparablePath(targetPath) {
  return process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
}

/**
 * Resolve and confine a session auth directory to `<authRoot>/<accountId>` when authRoot is configured.
 */
export function resolveSafeSessionAuthDir(rawAuthDir, accountId, authRoot = "") {
  const trimmedAuthDir = String(rawAuthDir || "").trim();
  if (!trimmedAuthDir || trimmedAuthDir.includes("\0")) {
    throw createHttpError(400, "invalid authDir");
  }
  const pathSegments = trimmedAuthDir.split(/[\\/]+/);
  if (pathSegments.includes("..")) {
    throw createHttpError(400, "invalid authDir traversal");
  }
  const trimmedRoot = String(authRoot || "").trim();
  if (!trimmedRoot) {
    return trimmedAuthDir;
  }
  if (!isAbsolute(trimmedAuthDir)) {
    throw createHttpError(400, "authDir must be an absolute path");
  }
  const normalizedAuthDir = resolve(trimmedAuthDir);
  const expectedAuthDir = resolve(trimmedRoot, accountId);
  if (normalizeComparablePath(normalizedAuthDir) !== normalizeComparablePath(expectedAuthDir)) {
    throw createHttpError(400, "authDir outside allowed authRoot");
  }
  return normalizedAuthDir;
}

function assertEnsurePayload(body, authRoot = "") {
  const accountId = String(body?.accountId || "");
  const spoolKeyHex = String(body?.spoolKeyHex || "");
  if (!isValidSessionAccountId(accountId)) {
    throw createHttpError(400, "invalid accountId");
  }
  const authDir = resolveSafeSessionAuthDir(body?.authDir, accountId, authRoot);
  if (!/^[a-f0-9]{64}$/i.test(spoolKeyHex)) {
    throw createHttpError(400, "invalid spoolKeyHex");
  }
  return { accountId, authDir, spoolKeyHex };
}

function collectSessionHealthSummary(sessions) {
  const details = [];
  for (const [accountId, entry] of sessions.entries()) {
    try {
      const deps = entry.session.getHttpDeps();
      const status = typeof deps?.statusPayload === "function" ? deps.statusPayload() : {};
      details.push({
        accountId,
        connection: status?.connection || deps?.connection || "unknown",
        signedIn: Boolean(status?.signedIn),
        reconnectAttempts: Number(status?.reconnectAttempts) || 0,
        eventCursor: Number(status?.eventCursor ?? deps?.sequence) || 0,
        sseClients: Number(deps?.eventStream?.clientCount) || 0,
      });
    } catch {
      details.push({
        accountId,
        connection: "unknown",
        signedIn: false,
        reconnectAttempts: 0,
        eventCursor: 0,
        sseClients: 0,
      });
    }
  }
  return details;
}

/**
 * Build an in-memory multi-session coordinator and HTTP handler routing by X-Wap-Account-Id.
 */
export function createMultiSessionHost({ token, createSession, logger, authRoot = "" }) {
  const sessions = new Map();
  const pendingEnsures = new Map();
  const pendingStops = new Map();

  async function ensureSession(rawBody) {
    const { accountId, authDir, spoolKeyHex } = assertEnsurePayload(rawBody, authRoot);
    const activeStop = pendingStops.get(accountId);
    if (activeStop) await activeStop.catch(() => {});

    const existingEntry = sessions.get(accountId);
    if (existingEntry) {
      if (existingEntry.authDir !== authDir) {
        throw createHttpError(409, "session authDir conflict");
      }
      return { ok: true, accountId, reused: true };
    }

    const activeEnsure = pendingEnsures.get(accountId);
    if (activeEnsure) return activeEnsure;

    const ensurePromise = (async () => {
      const session = await createSession({ accountId, authDir, spoolKeyHex });
      const handler = createBaileysRequestHandler(() => session.getHttpDeps());
      sessions.set(accountId, { session, handler, authDir });
      void session.connect({ clearAuth: false }).catch((error) => {
        logger?.warn?.({ accountId, err: String(error) }, "initial pool session connect failed");
      });
      return { ok: true, accountId, reused: false };
    })().finally(() => {
      pendingEnsures.delete(accountId);
    });

    pendingEnsures.set(accountId, ensurePromise);
    return ensurePromise;
  }

  async function stopSession(rawBody) {
    const accountId = String(rawBody?.accountId || "");
    if (!isValidSessionAccountId(accountId)) {
      throw createHttpError(400, "invalid accountId");
    }
    const activeStop = pendingStops.get(accountId);
    if (activeStop) return activeStop;

    const stopPromise = (async () => {
      const activeEnsure = pendingEnsures.get(accountId);
      if (activeEnsure) await activeEnsure.catch(() => {});
      const entry = sessions.get(accountId);
      if (!entry) return { ok: true, accountId, stopped: false };
      sessions.delete(accountId);
      await entry.session.dispose();
      return { ok: true, accountId, stopped: true };
    })().finally(() => {
      pendingStops.delete(accountId);
    });

    pendingStops.set(accountId, stopPromise);
    return stopPromise;
  }

  async function disposeAll() {
    await Promise.allSettled([...pendingEnsures.values()]);
    const entries = [...sessions.values()];
    sessions.clear();
    await Promise.allSettled(entries.map((entry) => entry.session.dispose()));
  }

  async function handleHostControl(req, res, pathname) {
    if (req.method === "GET" && pathname === "/_host/health") {
      const memory = process.memoryUsage();
      json(res, 200, {
        ok: true,
        mode: "multi-session",
        pid: process.pid,
        uptimeSec: Math.floor(process.uptime()),
        memory: {
          rssBytes: memory.rss,
          heapUsedBytes: memory.heapUsed,
          heapTotalBytes: memory.heapTotal,
        },
        sessionCount: sessions.size,
        sessions: [...sessions.keys()],
        sessionDetails: collectSessionHealthSummary(sessions),
      });
      return true;
    }
    if (req.method === "POST" && pathname === "/_host/sessions/ensure") {
      const body = await requestBody(req);
      json(res, 200, await ensureSession(body));
      return true;
    }
    if (req.method === "POST" && pathname === "/_host/sessions/stop") {
      const body = await requestBody(req);
      json(res, 200, await stopSession(body));
      return true;
    }
    if (pathname.startsWith("/_host/")) {
      json(res, 404, { error: "host route not found" });
      return true;
    }
    return false;
  }

  async function handleRequest(req, res) {
    try {
      if (!writeCors(req, res)) return json(res, 403, { error: "origin not allowed" });
      if (req.method === "OPTIONS") return json(res, 204, {});
      if (!isValidWapToken(req.headers["x-wap-token"], token)) {
        return json(res, 401, { error: "unauthorized" });
      }
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (await handleHostControl(req, res, url.pathname)) return;

      const requestedAccountId = String(req.headers["x-wap-account-id"] || "");
      if (!isValidSessionAccountId(requestedAccountId)) {
        return json(res, 400, { error: "missing or invalid X-Wap-Account-Id" });
      }
      const entry = sessions.get(requestedAccountId);
      if (!entry) {
        return json(res, 404, { error: "session not started" });
      }
      return await entry.handler(req, res);
    } catch (error) {
      const status = [400, 401, 403, 404, 409, 413].includes(error?.status) ? error.status : 500;
      return json(res, status, { error: error instanceof Error ? error.message : String(error) });
    }
  }

  return {
    handleRequest,
    ensureSession,
    stopSession,
    disposeAll,
    listSessions: () => [...sessions.keys()],
  };
}

/**
 * Start the shared localhost HTTP server for multi-session pool mode.
 */
export function startMultiSessionServer({ port = 0, token, createSession, logger, authRoot = "" }) {
  const host = createMultiSessionHost({ token, createSession, logger, authRoot });
  const server = http.createServer((req, res) => {
    void host.handleRequest(req, res);
  });
  server.requestTimeout = 900_000;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      const address = server.address();
      const boundPort = typeof address === "object" && address ? address.port : port;
      resolve({
        server,
        port: boundPort,
        handleRequest: host.handleRequest,
        ensureSession: host.ensureSession,
        stopSession: host.stopSession,
        disposeAll: host.disposeAll,
        listSessions: host.listSessions,
      });
    });
  });
}
