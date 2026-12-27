import { existsSync, mkdirSync, openAsBlob, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createWorker, defaultService, type WorkerEnv } from "../index";
import { cleanupFeedback } from "../diagnostics";
import { createLyricsAuth } from "../lyrics-auth";
import { localOrigin, perMinute } from "./cache";
import { feedbackDatabase, openDatabase } from "./database";
import { statistics } from "./statistics";

type Config = {
  data: string; migrations: string; releases: string;
  origin?: string; trustProxy?: boolean; cacheBytes?: number;
  sessionSecret?: string; adminPassword?: string; adminSecret?: string; spicyKey?: string;
};

function sessionKey(config: Config) {
  if (config.sessionSecret !== undefined) {
    if (Buffer.byteLength(config.sessionSecret) < 32) throw Error("LYRICS_SESSION_SECRET must be at least 32 bytes");
    return config.sessionSecret;
  }
  const path = join(config.data, "session.key");
  if (!existsSync(path)) writeFileSync(path, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
  const key = readFileSync(path, "utf8").trim();
  if (Buffer.byteLength(key) < 32) throw Error("Invalid session.key");
  return key;
}

async function asset(directory: string, pathname: string) {
  const file = pathname.slice("/Release/".length);
  const mutable = file === "latest.json" || file === "beautiful-lyrics-reborn.mjs";
  const immutable = /^beautiful-lyrics-reborn(?:(?:-fullscreen|-renderer)?\.[a-f0-9]{16}\.mjs|-(?:cappella|nebbia)\.[a-f0-9]{16}\.json)$/.test(file);
  if (!pathname.startsWith("/Release/") || !(mutable || immutable)) return new Response(null, { status: 404 });
  try {
    const blob = await openAsBlob(join(directory, file));
    return new Response(blob, { headers: {
      "Content-Type": (file.endsWith(".json") ? "application/json" : "text/javascript") + "; charset=utf-8",
      "Content-Length": String(blob.size), "Access-Control-Allow-Origin": "*",
      "Cache-Control": mutable ? "no-store" : "public, max-age=31536000, immutable",
      ...(mutable ? { "CDN-Cache-Control": "no-store" } : {})
    } });
  } catch { return new Response(null, { status: 404 }); }
}

async function handle(req: IncomingMessage, res: ServerResponse, config: Config, dispatch: (request: Request) => Promise<Response>) {
  const controller = new AbortController();
  res.on("close", () => { if (!res.writableFinished) controller.abort(); });
  const method = req.method ?? "GET";
  if (!req.url?.startsWith("/") || !req.headers.host || /[\\/@?#\s]/.test(req.headers.host)) {
    res.writeHead(400).end();
    return;
  }
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers.set(key, value);
  }
  // Never accept a public client's claimed CF address. The trusted reverse
  // proxy must overwrite X-Real-IP and be the only peer able to reach this port.
  const peer = headers.get("X-Real-IP");
  headers.set("CF-Connecting-IP", config.trustProxy && peer && isIP(peer) ? peer : req.socket.remoteAddress ?? "local");
  const base = config.origin ?? "http://" + req.headers.host;
  let request: Request;
  try {
    const body = !["GET", "HEAD", "OPTIONS"].includes(method);
    const init: RequestInit & { duplex: "half" } = {
      method, headers, signal: controller.signal, duplex: "half",
      ...(body ? { body: Readable.toWeb(req) as unknown as ReadableStream<Uint8Array> } : {})
    };
    request = new Request(base + req.url, init);
  } catch { res.writeHead(400).end(); return; }
  const response = await dispatch(request);
  if (!req.complete) req.resume();
  if (res.destroyed) { await response.body?.cancel(); return; }
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body && method !== "HEAD") {
    await pipeline(Readable.fromWeb(response.body as unknown as import("node:stream/web").ReadableStream<Uint8Array>), res);
  } else {
    await response.body?.cancel();
    res.end();
  }
}

export function createServerApp(config: Config, service = defaultService, auth = createLyricsAuth()) {
  if (config.origin && new URL(config.origin).origin !== config.origin) throw Error("PUBLIC_ORIGIN must be an origin without trailing slash");
  mkdirSync(config.data, { recursive: true, mode: 0o700 });
  const secret = sessionKey(config);
  if (config.adminPassword && (!config.adminSecret || config.adminSecret.length < 32 || config.adminSecret === secret)) {
    throw Error("Set an independent ADMIN_SESSION_SECRET with at least 32 characters");
  }
  const db = openDatabase(join(config.data, "lyrics.sqlite"), config.migrations);
  const feedback = feedbackDatabase(db);
  const stats = statistics(db);
  const capacity = config.cacheBytes ?? 128 * 1024 * 1024;
  const env: WorkerEnv = {
    FEEDBACK_DB: feedback, METRICS: stats.metrics, STATS: stats.outcomes,
    RELEASE_ASSETS: { fetch: input => asset(config.releases, new URL(input instanceof Request ? input.url : input).pathname) },
    LYRICS_SESSION_SECRET: secret, LYRICS_CACHE_MODE: capacity ? "local" : "off",
    LYRICS_SESSION_LIMITER: perMinute(60), LYRICS_TOKEN_LIMITER: perMinute(60), LYRICS_IP_LIMITER: perMinute(300),
    METRICS_LIMITER: perMinute(120), REPORT_INGRESS_LIMITER: perMinute(30), LOGIN_INGRESS_LIMITER: perMinute(10),
    STATS_LIMITER: perMinute(10), LYRICS_POLICY_LIMITER: perMinute(120), LYRICS_REFRESH_LIMITER: perMinute(1),
    ...(config.adminPassword && config.adminSecret ? { ADMIN_PASSWORD: config.adminPassword, ADMIN_SESSION_SECRET: config.adminSecret } : {}),
    ...(config.spicyKey ? { SPICY_LYRICS_KEY: config.spicyKey } : {})
  };
  const origin = localOrigin(service, env, capacity);
  const app = createWorker(service, auth, { origin: () => origin, statistics: stats.read });
  async function dispatch(request: Request) {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" || request.method === "HEAD") {
      if (path === "/healthz") {
        db.prepare("SELECT 1 FROM source_blocks LIMIT 1").get();
        return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
      }
      if (path.startsWith("/Release/")) return asset(config.releases, path);
    }
    return app.fetch(request, env);
  }
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 15_000, maxHeaderSize: 65536 }, (req, res) => {
    handle(req, res, config, dispatch).catch(() => {
      if (res.destroyed) return;
      console.warn("HTTP request failed");
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end("Internal server error");
    });
  });
  async function cleanup() {
    stats.cleanup();
    await cleanupFeedback(feedback);
  }
  const maintain = () => cleanup().catch(() => console.warn("Database cleanup failed"));
  void maintain();
  const daily = setInterval(maintain, 86_400_000).unref();
  const flush = setInterval(() => {
    try { stats.flush(); } catch { console.warn("Statistics flush failed"); }
  }, 5000).unref();
  server.once("close", () => {
    clearInterval(daily);
    clearInterval(flush);
    try { stats.flush(); } finally { db.close(); }
  });
  return server;
}
