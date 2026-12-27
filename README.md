# Beautiful Lyrics Reborn

Beautiful Lyrics Reborn is a community-maintained revival of the original
Beautiful Lyrics Spicetify extension. It keeps the fullscreen/card/page lyric
experience alive and adds a standalone lyrics service for Spicy Lyrics,
Spotify, QQ Music, KuGou, NetEase, Apple Music via Paxsenix, lrc.red, Better Lyrics,
Unison, and LRCLIB fallbacks.

This repository contains both pieces:

- `Extension/`: the Spicetify extension.
- `Server/`: the Node.js lyrics API, available as a [Docker image](https://hub.docker.com/r/yeahnangua/beautiful-lyrics-reborn-server).

This build uses the public API at

```text
https://lyrics.txw.qzz.io
```

![Fullscreen Folia in Classic mode](Marketing/Marketplace/Thumbnail.webp)

## Features

- Karaoke, line-synced, and static lyric rendering.
- Fullscreen and page lyric views.
- Dynamic cover-art based backgrounds.
- Folia fullscreen with 17 switchable lyric visualizers, five backgrounds, a floating playback capsule, and saved font/display preferences. Subtitles are hidden by default.
- Online releases load the complete fullscreen runtime only when fullscreen/cinema is opened, with verified persistent caching. Offline bundles remain self-contained.
- The statistics page includes provider performance, weighted latency percentiles, cache reuse and fullscreen usage. Aggregate plugin metrics are always enabled; no song, lyric, account, token or persistent user identifier is sent. See [loading and statistics details](docs/fullscreen-loading-and-statistics.md).
- Reborn lyrics provider flow:
  1. The first available syllable lyrics from direct Spicy Lyrics, QQ Music QRC, KuGou KRC, NetEase YRC,
     Apple Music via Paxsenix, lrc.red TTML, Better Lyrics TTML/QRC, or Unison;
     syllable providers are queried concurrently.
  2. The first available line lyrics from direct Spotify, QQ Music LRC, KuGou LRC,
     NetEase LRC, Better Lyrics KuGou LRC, or LRCLIB, including saved line results
     from Spicy Lyrics, Apple Music, lrc.red, Better Lyrics, and Unison;
     line providers are queried concurrently.
  3. Static fallbacks from Spicy Lyrics, Unison, Spotify, lrc.red, Better Lyrics, and LRCLIB.

Lyrics preserve the quality order syllable > line > static. The syllable phase
(including metadata) has a 15-second budget, followed by up to 10 seconds for
line lyrics. Saved static results are used only after both phases miss or time out.

Only the Apple Music path on Lyrically/Paxsenix is enabled. The extension resolves
the Apple Music track ID through iTunes on the user's device and sends `apple_id`
and `apple_title` to the server. With a valid ID, the server requests
`https://lyrics.paxsenix.org/apple-music/lyrics?id=...&v=2` in the syllable phase
and retains any line lyrics for fallback. Without an ID, this source is skipped;
the server does not search iTunes. Paxsenix Deezer, YouTube, Genius, Spotify,
KuGou, and NetEase paths remain disabled. The direct KuGou and
NetEase providers match the title, artist, and duration before retrieving KRC, YRC,
or LRC. QQ Music uses the same matching checks for its QRC and LRC requests.
KuGou decodes native word timings and skips unverified UGC candidates.
A missing or restricted result leaves the other providers available.
Upstream availability and rate limits can
vary by server IP; no user credentials are bundled with these providers.

Spicy Lyrics is keyed by Spotify track ID and needs a secret API key. When the
`SPICY_LYRICS_KEY` environment variable is unset, the provider is skipped entirely. See
[docs/spicylyrics.md](docs/spicylyrics.md) for setup and the binding attribution requirement.

[lrc.red](https://lrc.red) supplies TTML with word, line, or unsynced lyrics. The server
uses a known ISRC directly or matches search results by title, artist, and duration,
preserving word spaces, background vocals, and singer alignment. Every result carries
clickable lrc.red credit through the existing attribution renderer. Requests identify
this repository and its contact email, and honor `Retry-After` on 429/503 responses.
See [the lrc.red integration notes](docs/lrcred.md).

[Better Lyrics](https://api.betterlyrics.org) supplies public TTML, QQ QRC and KuGou LRC
endpoints. Each endpoint participates independently; cache-only TTML access, rate limits,
or a failed endpoint do not prevent the other sources from answering.
[Unison](https://unison.betterlyrics.org) supplies community TTML, LRC and plain lyrics,
matched by ISRC, provider track IDs or song metadata. Its results include links to Unison
and the submitter, and use a ten-minute cache so edits and credits can be refreshed.
See [the Better Lyrics and Unison integration notes](docs/betterlyrics-and-unison.md).

## Local Extension Install

The fullscreen integration requires Node.js 24+ and Deno 2. Install its build dependencies once:

```bash
cd Extension/Folia
npm ci
```

To build an installable file without changing Spotify, run `deno task offline` in
`Extension/`. The result is `Extension/Builds/Offline/beautiful-lyrics-reborn.mjs`.
See [the Folia integration guide](Extension/Folia/README.md) for controls, build
verification, and the Spotify analysis fallback.

```bash
cd Extension
printf "import { Store } from './Spices/Debug/StoreLocally.ts';\nawait Store();\n" | deno run -A -
```

This builds an offline Spicetify extension and enables
`beautiful-lyrics-reborn.mjs`.

## Standalone server

Run `docker compose up -d --wait` from the repository root. The service listens
on `127.0.0.1:8787` and persists its SQLite database and generated session key in
a named volume. Check `/healthz` for readiness. See the
[deployment and migration guide](docs/standalone-server.md) for configuration,
HTTPS, release assets, Docker Hub publishing, and switching the public domain.

## Server Development

Explicit HTTP requests made by the extension (lyrics, policy, feedback, iTunes,
Spotify fetches, metrics, and release/fullscreen checks/downloads) and server upstream requests include
`beautiful-lyrics-reborn` in `User-Agent`. Better Lyrics and Unison keep their browser-compatible
Firefox user agent unchanged and identify the plugin in `X-User-Agent` instead.
Other provider-specific user agents are preserved and extended. Spotify's Chromium runtime may discard a custom
`User-Agent`; this does not override the client's global user agent or the headers
of resources loaded by the browser (such as images, fonts, and module imports) or
Spotify's internal platform APIs.

```bash
node Extension/Tasks/PrepareRelease.mjs
cd Server
npm ci
npm run dev
```

Use Node.js 24. The local service listens on `http://localhost:8787`.
The extension obtains a short-lived Spotify-verified session before requesting
lyrics. The server generates a signing key on first startup unless you supply
`LYRICS_SESSION_SECRET`. The local rate limiters are enabled automatically.

Run checks:

```bash
cd Server
npm test
npm run typecheck
```

The previous Worker adapter remains available via `npm run dev:worker`.
Its deployment instructions are in the [publishing guide](docs/spicetify-marketplace-publishing.md).

## Attribution And License

Beautiful Lyrics Reborn is based on the original Beautiful Lyrics project by
surfbryce. The original upstream repository did not include a license file at
the time this reborn work was prepared, so original upstream code remains
attributed to its original author.

yeahnangua's original Reborn work, including the server code in
`Server/`, is available under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE).
See [NOTICE.md](NOTICE.md) for the scope of this grant and the terms for
upstream code and other contributors' work, including the AGPL-licensed
Spicy Lyrics contribution.

The fullscreen visualizers are adapted from Folia by chthollyphile and its
contributors, under AGPL-3.0. The upstream revision, preserved license and
integration boundaries are documented in `Extension/Folia/README.md` and
`Extension/Folia/vendor/provenance.json`.

The NetEase provider adaptation credits Spicetify's
[lyrics-plus](https://github.com/spicetify/cli/tree/main/CustomApps/lyrics-plus).
Its upstream LGPL-2.1 terms and provenance are preserved in `NOTICE.md` and
`LICENSES/Spicetify-LGPL-2.1.txt`.

The KuGou provider and KRC decoder/parser credit
[lrcmux](https://github.com/f1nniboy/lrcmux) by f1nniboy. Its MIT copyright and
permission notice are preserved in `LICENSES/lrcmux-MIT.txt`; see `NOTICE.md`
for the upstream revision and adapted files.

## Extension Releases And Updates

The Marketplace entry is a small, stable loader. `cd Extension && deno task release`
creates a SHA-256-named payload, `latest.json`, and the loader. The manifest entry
path stays unchanged so Marketplace continues to recognize existing installs.

The loader checks `https://lyrics.txw.qzz.io/Release/latest.json` at startup
without caching and checks for updates every five minutes. The image serves
this file and keeps `/extension/latest.json` available to older loaders. It downloads each
payload concurrently from the server and `https://lyrics.20050129.xyz/Release/`,
uses the first complete download that passes the full SHA-256 check, and cancels
the other request. If both routes fail, it tries jsDelivr, then the last successfully
loaded release and the loader's embedded release. It prompts for a Spotify reload
instead of executing two releases in the same session. Existing installs need to
refresh the loader once to enable the domestic route. This is a network fallback, not a
guarantee of offline operation. Local development installs remain offline bundles.

On first fullscreen entry, both domains download the runtime in parallel. The
first complete download to pass SHA-256 verification selects the domain for
subsequent API requests, fullscreen assets and update checks. Loading the
verified runtime from cache restores that selection. If both downloads fail,
jsDelivr can supply the runtime and API requests default to the primary domain.

The server image is built independently. Compose runs a separate release sync
service that verifies the extension assets and updates a read-only mount every
five minutes when a new release is available.
See [the publishing guide](docs/spicetify-marketplace-publishing.md) for CI secrets,
first-time migration, verification, and rollback.
