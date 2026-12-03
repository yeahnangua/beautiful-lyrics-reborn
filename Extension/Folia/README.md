# Folia fullscreen integration

The Spicetify fullscreen host mounts an isolated React root in a Shadow DOM. Playback, lyrics fetching, navigation and feedback remain owned by Beautiful Lyrics Reborn. The copied visualizers come from [Folia](https://github.com/chthollyphile/folia-major), revision `3b91924f1e2da7b7f8f9cf1e0cd0b25d4a789e6d` (0.8.0).

The 17 modes are Classic, Cadenza, Partita, Cappella, Tilt, Claddagh, Monet, Diorama, Pendolo, Sonnet, Tempera, Lumiere, Still, Nebbia, Hanabi, Machi and Metaphor. The five backgrounds are Common, Latent, Monet, Nomand and Sora. Defaults are Classic, Latent and Folia's Midnight theme, with lyrics visible and subtitles hidden. Explicitly saved subtitle preferences are respected. Mode, background, font size and display switches are stored under `BeautifulLyrics/FoliaFullscreen/v1`. A saved Fume selection falls back to Classic because Fume is excluded from this integration.

## Build and verify

Node.js 24+ and Deno 2 are required. From this directory:

```sh
npm ci
npm run build
npm run typecheck
npx playwright install chromium
npm run test:ui
```

From `Extension/`, `deno task offline` creates `Builds/Offline/beautiful-lyrics-reborn.mjs` without installing or changing Spotify. The existing `deno task release` builds the immutable payload and loader. Both run the Folia build automatically. `deno task test --port=3001` retains the existing Spicetify test server flow. After editing Folia source, press Enter in that test server to rebuild; its browser preview uses the compiled module, not HMR.

From the repository root, `node --test Extension/Tests/*.test.mjs` verifies the converter, audio analysis, library bridge, existing runtime and release loader. The browser fixture in `tests/` consumes the actual production module with local data; it does not contact Spotify or the lyrics service. It is excluded from the production library entry.

## Host boundary

The 0.8.0 adapter retains all seventeen selected renderer implementations and their tuning normalization. Per-mode and background values use `BeautifulLyrics/FoliaFullscreen/tunings/v1`; the old general preference key remains unchanged. The host generates accessible controls from the upstream tuning types, with upstream read/merge functions validating each change. Machi also has a camera overlay. Fume, URL backgrounds, Folium, desktop audio decoding, stem models and video export remain outside this integration.

Spotify beat timestamps drive beat-list effects through the host clock. Drum hits and isolated vocal envelopes explicitly remain unavailable; broadband proxies are not labeled as separated audio. Hiding the document unmounts the visual surface and releases its GPU loops, and showing it remounts at the current playback position.

Cappella avatars and emoji are stored as WebP. The online runtime loads their hashed image pack on entry to Cappella, retains it in browser storage and verifies its SHA-256. It can render lyrics while the pictures load. Offline builds embed the pack.

Nebbia stroke medians are generated from the upstream-pinned AnimCJK sources with SHA-256 verification. Online builds download a separately hashed JSON asset only when Nebbia needs it; offline builds embed it. A release build fails if generation fails. The APL data notices are embedded in the runtime alongside the program's notices. `nebbia-strokes-build.mjs` retains the upstream generator and its fixed source hashes.

`audit-vendor.mjs` inventories static imports, dynamic imports and Vite glob entries. `--prune` removes unreachable copied TypeScript only inside the vendor tree. Run `node generate-tuning-schema.mjs` after upstream tuning types change, review the generated schema, then run vendor-wide typechecking and the browser suite.

`src/contracts.ts` contains dependency-free snapshots, actions and mount handles shared with the Deno host. `src/lyrics.ts` preserves syllable times, spacing, overlapping vocals and singer identity, and leaves interludes as gaps. Untimed lyrics use a scrollable full-text surface. `src/model.ts` advances precise clocks and audio proxies through MotionValues; only active-line and discrete UI changes notify React.

`src/audio.ts` uses Spicetify track analysis to derive loudness and beat envelopes. Band inputs are proxies, not measured frequency bands; no FFT is synthesized. Missing APIs, unsupported tracks, invalid data and a 6.5-second deadline fall back to zero input. The lyric clock includes the saved offset; audio analysis and the progress bar use the unshifted playback clock.

The native full-screen and cinema entries continue to use `/BeautifulLyrics/Fullscreen`. Escape closes an open panel before closing the view. Render errors or context loss fall back to Still while preserving playback controls. Closing the host unmounts the React tree and releases subscriptions, timers, observers and rendering resources.

## Upstream adaptations and licenses

`vendor/provenance.json` records the copied paths and upstream revision. Renderer code and annotations are retained. Entry modules expose renderers to Reborn-owned tuning controls without the full application settings store. The shared shell omits Folium and local video layers; Sonnet uses no mod multipliers. Bottom subtitles remain translation-only. Custom Tempera image storage is an empty pool in this integration. Diorama uses a standalone interlude predicate instead of importing the upstream parser. Pixi initialization failures notify the host's fallback boundary. Reduced-motion decisions retain Folia's default animation behavior without changing Spotify's document attributes.

Folia's AGPL license is preserved in `vendor/LICENSE`, and the original avatar/emoji notices accompany the images. Build output includes `dist/THIRD_PARTY_NOTICES.txt`, assembled from the license files of bundled packages. These notices are also embedded in the single extension payload. No files under the original temporary checkout are required for building or running the extension.

The Vite build adapts Paper Shader's style injection to use the canvas's Shadow Root. This keeps its required full-size canvas rules inside the isolated surface and avoids document-level stylesheet changes.

The alternate-text helper retains Reborn's translation-only subtitle policy. Transliteration controls, engines and dictionaries remain absent from the payload.

Classic's shared GlowWord and Partita's chunk state initialize from the current clock and resynchronize when their timings change. This preserves visible lyrics when a paused seek or mode switch mounts the words after the last clock event. Browser regression tests check effective opacity, including parent opacity, rather than only checking that lyric text exists in the DOM.

## On-demand online runtime

Online releases package this entire runtime separately and only download/import it on the first fullscreen/cinema entry. The main extension keeps the Spotify host and passes snapshots/actions into the verified runtime, so there is one playback service and lyric cache. Offline builds embed this module. See [loading, publication and metric definitions](../../docs/fullscreen-loading-and-statistics.md) for cache behavior, cancellation, hash validation and anonymous aggregate statistics.
