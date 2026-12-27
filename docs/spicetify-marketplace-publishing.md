# Publishing To Spicetify Marketplace

The repository must be public, have the `spicetify-extensions` GitHub topic, and
contain a root `manifest.json`. Keep its `main` value stable:

```json
{
  "main": "Extension/Builds/Release/beautiful-lyrics-reborn.mjs"
}
```

Marketplace includes `manifest.main` in the installed extension identity. Do not
change this path for each release. The file is now a small loader, not the payload.

## Docker publication

The release workflow builds a Linux amd64 image with the Node.js server and the
extension assets. Pull requests build and test the image. Pushes to `main` that
match the workflow paths and manual runs on `main` also publish it. Set the
`DOCKERHUB_TOKEN` Actions secret to a Docker Hub access token with read and write
access to `yeahnangua/beautiful-lyrics-reborn-server`. The login defaults to the
repository owner. Set `DOCKERHUB_USERNAME` to override it.

`PrepareRelease.mjs` restores immutable files from the `releases` branch before
the build. CI starts the image, checks the server and asset hashes, then pushes
the image tagged with the full source commit SHA. `PublishRelease.mjs --docker`
publishes immutable files to `releases`, verifies jsDelivr, updates the release
pointer and stable Marketplace loader. CI then pushes the same image as `latest`.
If the token is missing, the workflow warns and saves the tested image as a
one-day artifact for manual upload. Configure the secret and rerun on `main` to
publish. See the [standalone server guide](standalone-server.md) for deployment.

New payloads use `/Release/` static routes and `@releases` for jsDelivr. Both the
main loader and fullscreen loader verify Cache Storage bytes before reuse, retain
three bundles, and tolerate restricted storage. Pointer fallback tries the domestic
domain and release-branch CDN before the legacy Worker route. Old `/extension/`
paths and the last existing main-branch bundles remain available for old loaders.
The stable loader is publicly served with `no-store`; hashed payloads are immutable.

Fullscreen API 2 carries optional auxiliary resource descriptors; API 1 remains
accepted. Pruning retains the current and two previous complete releases, including
their fullscreen and Nebbia resources. Build output is still generated locally
under `Extension/Builds/Release`; only the publication job sends large new files to
the independent branch. A branch in the same repository does not shrink historical
Git objects.

Run `deno task release` from `Extension/`. It generates:

- `beautiful-lyrics-reborn.<first 16 SHA-256 hex characters>.mjs`: self-contained
  code and styles, with immutable content. The loader checks all 64 hash digits.
- `latest.json`: schema version, display version, complete SHA-256, and filename.
- `beautiful-lyrics-reborn.mjs`: stable loader with a fallback release descriptor.

The hash is computed from the final bundle bytes, not a Git commit ID. Existing
hashed files are retained for old loaders and rollback. Do not edit them in place.
Bump `Extension/build.json` for a user-visible version; content hashes still detect
changes if a version bump is accidentally omitted.

### Legacy Worker

For a separate manual Worker deployment, run `npm ci` and `node Tasks/Deploy.mjs`
from `Server/` after building. Check the custom domain in `wrangler.toml` first.

## Runtime behavior

The loader fetches `https://lyrics.txw.qzz.io/Release/latest.json` on startup
with `cache: "no-store"` alongside the alternate and CDN pointers. Once the fullscreen
runtime selects a verified domain, the updated loader polls only that domain's
`/Release/latest.json`. Existing installations need a loader refresh for this polling change.
Keep the pointer request CORS-simple. Serve the pointer and the legacy
`/extension/latest.json` path with `Cache-Control: no-store`. Hashed payloads
receive a one-year immutable cache policy and CORS headers.

For each release, the loader starts two payload downloads together:
`https://lyrics.txw.qzz.io/Release/` and
`https://lyrics.20050129.xyz/Release/`. The first complete payload whose full
SHA-256 matches the selected release wins, and the other request is aborted.
Each attempt has a 60-second deadline covering the response body and verification.
Only when both routes fail does the loader try the same hash on jsDelivr, then
the previous successful release and the embedded fallback.

Both domains must serve the same image and release assets over HTTPS. Keep
`Access-Control-Allow-Origin: *` on the release files and disable content
transformations that would change the payload SHA-256.

The loader verifies payload bytes before importing a JavaScript Blob. Keep Spotify's
normal Blob module support available; this must be smoke-tested in supported Spotify
clients. It never evaluates a second payload after module evaluation has started.
A global guard also prevents two copies of the loader starting simultaneously.

Cached metadata cannot change the payload origins or bypass the SHA-256 check.
Verified Cache Storage payloads can be reused when the network is unavailable. A separately built offline extension also embeds the fullscreen runtime and auxiliary resources.

Every five minutes it checks for a changed hash (including a rollback), and shows
one reload notification per detected hash. It does not hot-swap active code. The
console reports the actual version and build hash. You can also inspect:

```js
globalThis.__beautifulLyricsRebornLoader
```

## First migration

Old full bundles cannot update themselves into loaders. Existing users need to
obtain the loader once. Marketplace's cached entry may require a CDN purge and
reload, or manual installation of the stable loader from a verified GitHub commit.
Uninstall the Marketplace copy before enabling a manual copy to avoid duplicates.
The former offline bundle has no loader guard, so do not leave both installed.
Subsequent payload releases do not require another Marketplace reinstall.

Users who already have an older loader must also refresh or reinstall the stable
Marketplace entry once to enable the domestic download race. Payload updates do
not replace an installed loader.

## Verify and roll back

After deployment, run `node Extension/Tasks/VerifyPublishedRelease.mjs` from the
repository root to verify both public domains. Check `/extension/latest.json`: it must return the intended hash
and `no-store`. Download the referenced `/extension/<file>` and compare its SHA-256.
Reload Spotify and confirm the console build hash, buttons, and lyric views on both
Windows and macOS. Test a second release with the *old* loader still installed.

For server rollback, redeploy the previous image by its commit SHA or digest and
reuse the corresponding data volume. For a full extension rollback, restore the
matching release pointer and stable loader as well. Keep older immutable files
available for installed loaders.

## Fullscreen runtime assets

Online releases now include a pinned `fullscreen` descriptor in `latest.json` and a separate `beautiful-lyrics-reborn-fullscreen.<hash>.mjs`. Publish and verify both payloads together; keep the runtime referenced by each retained main release. Existing schema-1 loaders remain compatible. The standalone server stores metrics in SQLite. Details and deployment order: [fullscreen loading and statistics](fullscreen-loading-and-statistics.md).
