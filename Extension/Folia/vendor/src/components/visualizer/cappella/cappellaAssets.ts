import type { CappellaEmojiImage } from '../../../types';
import { createAuxiliaryLoader } from '../../../../../src/auxiliary';
import type { CappellaAvatarImage } from './avatarImages';

declare const __CAPPELLA_ASSET__: { file: string; sha256: string } | undefined;
declare const __CAPPELLA_INLINE__: string | undefined;
const load = createAuxiliaryLoader<Record<string, string>>(
  typeof __CAPPELLA_ASSET__ === 'undefined' ? undefined : __CAPPELLA_ASSET__,
  typeof __CAPPELLA_INLINE__ === 'undefined' ? undefined : __CAPPELLA_INLINE__,
  'cappella',
);

export type CappellaImages = { avatars: CappellaAvatarImage[]; emojis: CappellaEmojiImage[] };

export async function loadCappellaImages(): Promise<CappellaImages> {
  let images = await load();
  if (import.meta.env.DEV) {
    const modules = import.meta.glob<string>('./*/*.webp', { query: '?url', import: 'default' });
    images = Object.fromEntries(await Promise.all(Object.entries(modules).map(async ([file, resolve]) =>
      [file.slice(2), await resolve()])));
  }

  const avatars: CappellaAvatarImage[] = [], emojis: CappellaEmojiImage[] = [];
  for (const [file, url] of Object.entries(images ?? {}).sort(([left], [right]) => left.localeCompare(right))) {
    const match = /^(avatar|emo)\/(.+)\.webp$/.exec(file);
    if (!match) continue;
    const [, directory, name] = match;
    if (directory === 'avatar') avatars.push({ name, url, id: 'builtin-avatar-' + name });
    else emojis.push({ name, url, id: 'builtin-' + name });
  }
  return { avatars, emojis };
}
