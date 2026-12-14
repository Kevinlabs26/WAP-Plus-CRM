import { timingSafeEqual } from "node:crypto";

/** Only the local desktop UI and development UI may use this API. */
const ALLOWED_ORIGINS = new Set([
  "http://localhost:3000", "http://127.0.0.1:3000",
  "http://localhost:3001", "http://127.0.0.1:3001",
  "http://localhost:43871", "http://127.0.0.1:43871",
  "tauri://localhost", "http://tauri.localhost", "https://tauri.localhost",
]);
const CORS_HEADERS = {
  "Access-Control-Allow-Headers":
    "Content-Type, X-Wap-Token, X-Wap-Account-Id, X-Wap-Expected-Phone, Authorization",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Max-Age": "86400",
};

export function writeCors(req, res) {
  const origin = req.headers.origin;
  res.setHeader("Vary", "Origin");
  if (origin && !ALLOWED_ORIGINS.has(origin)) return false;
  if (origin) res.setHeader("Access-Control-Allow-Origin", origin);
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    res.setHeader(k, v);
  }
  return true;
}

export function json(res, status, value) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(value));
}

export async function requestBody(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    // 16 MiB 音频和 24 MiB 视频的 base64 请求须能容纳，仍保留有界请求体
    if (bytes > 40_000_000) throw Object.assign(new Error("request too large"), { status: 413 });
    chunks.push(buffer);
  }
  try {
    const text = Buffer.concat(chunks).toString("utf8");
    const value = text ? JSON.parse(text) : {};
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw Object.assign(new Error("invalid JSON object"), { status: 400 });
  }
}

export async function readBoundedStream(stream, maxBytes) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw Object.assign(new Error("media too large"), { status: 413 });
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/**
 * Compare two bearer/header tokens in constant time after validating UTF-8 byte lengths.
 */
export function isValidWapToken(providedToken, expectedToken) {
  if (typeof providedToken !== "string" || typeof expectedToken !== "string" || !expectedToken) {
    return false;
  }
  const providedBuffer = Buffer.from(providedToken, "utf8");
  const expectedBuffer = Buffer.from(expectedToken, "utf8");
  if (providedBuffer.length !== expectedBuffer.length) {
    return false;
  }
  return timingSafeEqual(providedBuffer, expectedBuffer);
}
