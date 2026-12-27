export const lyricsOrigins = ["https://lyrics.txw.qzz.io", "https://lyrics.20050129.xyz"] as const;

// The Marketplace loader, main bundle and fullscreen runtime share a window,
// but each bundle has its own module scope. Only accept the two API origins.
type Runtime = typeof globalThis & { __beautifulLyricsRebornOrigin?: string };

export function selectedLyricsOrigin(runtime: Runtime = globalThis) {
  return lyricsOrigins.find(origin => origin === runtime.__beautifulLyricsRebornOrigin);
}

export function lyricsOrigin(runtime: Runtime = globalThis) {
  return selectedLyricsOrigin(runtime) ?? lyricsOrigins[0];
}
