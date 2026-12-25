// Restore, stage and prune the same set of immutable files across releases.
export const auxiliaryFilePattern = /^beautiful-lyrics-reborn-(?:renderer\.[a-f0-9]{16}\.mjs|(?:nebbia|cappella)\.[a-f0-9]{16}\.json)$/;

export function isReleaseFile(file) {
  return /^beautiful-lyrics-reborn(?:-fullscreen)?\.[a-f0-9]{16}\.mjs$/.test(file) || auxiliaryFilePattern.test(file);
}
