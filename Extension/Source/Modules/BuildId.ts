export function GetBuildId(): string | undefined {
  const loader = (globalThis as typeof globalThis & {
    __beautifulLyricsRebornLoader?: { build?: string }
  }).__beautifulLyricsRebornLoader
  const hash = loader?.build
  return hash && /^[a-f0-9]{64}$/.test(hash) ? hash.slice(0, 16) : undefined
}
