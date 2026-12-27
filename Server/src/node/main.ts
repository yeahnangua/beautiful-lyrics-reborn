import { createServerApp } from "./server";

const env: Record<string, string | undefined> = process.env;
const port = Number(env.PORT ?? 8787);
const cacheMiB = Number(env.LYRICS_CACHE_MB ?? 128);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("Invalid PORT");
if (!Number.isSafeInteger(cacheMiB) || cacheMiB < 0) throw Error("Invalid LYRICS_CACHE_MB");
const server = createServerApp({
  data: env.DATA_DIR || "data", migrations: "migrations", releases: env.RELEASE_DIR || "../Extension/Builds/Release",
  trustProxy: env.TRUST_PROXY === "1", cacheBytes: env.LYRICS_CACHE_MODE === "off" ? 0 : cacheMiB * 1024 * 1024,
  ...(env.PUBLIC_ORIGIN && { origin: env.PUBLIC_ORIGIN }),
  ...(env.LYRICS_SESSION_SECRET !== undefined && { sessionSecret: env.LYRICS_SESSION_SECRET }),
  ...(env.ADMIN_PASSWORD && { adminPassword: env.ADMIN_PASSWORD }),
  ...(env.ADMIN_SESSION_SECRET && { adminSecret: env.ADMIN_SESSION_SECRET }),
  ...(env.SPICY_LYRICS_KEY && { spicyKey: env.SPICY_LYRICS_KEY })
});
server.listen(port, env.HOST || "0.0.0.0", () => console.log("Lyrics server listening on port " + port));
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    server.close();
    setTimeout(() => server.closeAllConnections(), 30_000).unref();
  });
}
