import { lyricsOrigins, selectedLyricsOrigin } from '../../Spices/AutoUpdate/LyricsOrigin.ts';

export type Asset = { file: string; sha256: string }

const releaseOrigins = [
  ...lyricsOrigins.map(origin => origin + '/Release/'),
  'https://cdn.jsdelivr.net/gh/yeahnangua/beautiful-lyrics-reborn@releases/Extension/Builds/Release/',
];

async function bounded<T>(operation: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(),
      new Promise<T>((_, reject) => { timer = setTimeout(() => reject(Error('Cache timed out')), 2000); }),
    ]);
  } finally { clearTimeout(timer); }
}

async function verifiedText(response: Response, asset: Asset): Promise<string> {
  if (!response.ok) throw Error('Fullscreen asset download failed');
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > 16 * 1024 * 1024) throw Error('Fullscreen asset too large');
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    byte => byte.toString(16).padStart(2, '0')).join('');
  if (hash !== asset.sha256) throw Error('Fullscreen asset checksum mismatch');
  return new TextDecoder().decode(bytes);
}

export async function loadVerifiedAsset(asset: Asset, name: string): Promise<string> {
  const key = releaseOrigins[0] + asset.file;
  let cache: Cache | undefined;
  try {
    cache = await bounded(() => caches.open(name === 'nebbia' ? 'BeautifulLyrics/Auxiliary/v1' : 'BeautifulLyrics/Auxiliary/v1/' + name));
    const cached = await bounded(() => cache!.match(key));
    if (cached) {
      try { return await bounded(() => verifiedText(cached, asset)); }
      catch { await bounded(() => cache!.delete(key)); }
    }
  } catch { /* A restricted cache still allows a network load. */ }
  const selected = selectedLyricsOrigin();
  const routes = selected ? [selected + '/Release/'] : releaseOrigins;
  for (const base of routes) {
    try {
      const text = await verifiedText(await fetch(base + asset.file, { signal: AbortSignal.timeout(10_000) }), asset);
      if (cache) {
        const storage = cache;
        try {
          await bounded(() => storage.put(key, new Response(text)));
          const old = (await bounded(() => storage.keys())).filter(entry => entry.url !== key).slice(0, -2);
          for (const entry of old) await bounded(() => storage.delete(entry));
        } catch { /* Cache quotas do not prevent rendering. */ }
      }
      return text;
    } catch { /* Try the next independent mirror. */ }
  }
  throw Error('Unable to load fullscreen asset: ' + name);
}

export function createAuxiliaryLoader<T>(asset: Asset | undefined, inline: string | undefined, name: string) {
  let pending: Promise<T | null> | undefined;
  const load = async (): Promise<T | null> => {
    if (inline !== undefined) return JSON.parse(inline) as T;
    if (!asset) return null;
    return JSON.parse(await loadVerifiedAsset(asset, name)) as T;
  };
  return () => {
    pending ??= load().catch(() => null).then(value => {
      if (value === null) pending = undefined;
      return value;
    });
    return pending;
  };
}
