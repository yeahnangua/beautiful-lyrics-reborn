// Restore, stage and prune the same set of immutable files across releases.
export const auxiliaryFilePattern = /^beautiful-lyrics-reborn-(?:renderer\.[a-f0-9]{16}\.mjs|(?:nebbia|cappella)\.[a-f0-9]{16}\.json)$/;

export function isReleaseFile(file) {
  return /^beautiful-lyrics-reborn(?:-fullscreen)?\.[a-f0-9]{16}\.mjs$/.test(file) || auxiliaryFilePattern.test(file);
}

export function fetchReleaseFile(url, { cache, timeoutMs = 60_000 } = {}) {
  const userAgent = process.env.RELEASE_USER_AGENT;
  return fetch(url, {
    cache,
    headers: userAgent ? { 'User-Agent': userAgent } : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
}
