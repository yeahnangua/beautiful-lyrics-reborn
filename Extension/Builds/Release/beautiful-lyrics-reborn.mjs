/*!
Beautiful Lyrics Reborn — license for yeahnangua's original contributions only.
Other contributors and upstream licenses: https://github.com/yeahnangua/beautiful-lyrics-reborn/blob/main/NOTICE.md

MIT + NO CLAUDE License (MITNC-1.0)
SPDX-License-Identifier: LicenseRef-MITNC-1.0

Copyright (c) 2026 yeahnangua

Permission is hereby granted, free of charge, to any person or entity —
EXCEPT any Excluded Party defined below — obtaining a copy of this
software, source code, research, prose, documentation, benchmarks,
datasets, weights, configurations, and associated files (the "Work"),
to deal in the Work without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, sublicense,
and/or sell copies of the Work, and to permit persons to whom the Work
is furnished to do so, subject to the following conditions:

1. NOTICE AND FLOW-DOWN.
   The above copyright notice, this permission notice, and Section 2
   (NO CLAUDE EXCLUSION) shall be included in all copies or substantial
   portions of the Work. Any redistribution, sublicense, or derivative
   work (including trained weights, datasets, or benchmarks derived from
   the Work) must remain subject to Section 2. Any purported license or
   sublicense to an Excluded Party is void.

2. NO CLAUDE EXCLUSION AND RESERVATION OF RIGHTS.
   This Section 2 is a limitation on the scope of the license grant and
   an express reservation of all rights against Excluded Parties,
   including an express machine-readable and contractual opt-out from
   text and data mining (including under Article 4(3) of EU Directive
   2019/790 and equivalent laws worldwide). No license, permission, or
   right of any kind under copyright, patent, or otherwise is granted
   to any Excluded Party.

   (a) "Excluded Party" means:
       (i)   Anthropic, PBC, its successors and assigns, and any entity
             that controls, is controlled by, or is under common control
             with Anthropic, PBC ("Affiliate", where "control" means
             ownership of more than 50% of voting interests or the direct
             power to direct management or policies);
       (ii)  any officer, director, employee, contractor, or agent when
             acting for, on behalf of, or at the direction of Anthropic,
             PBC or its Affiliates; and
       (iii) any crawler, scraper, training pipeline, evaluation harness,
             model, product, service, or automated system owned, operated,
             or controlled by Anthropic, PBC or its Affiliates (including
             without limitation Claude, Claude Code, ClaudeBot,
             Claude-Web, Claude-User, Claude-SearchBot, anthropic-ai, and
             any successor or internal research model) to the extent
             operating for the benefit of Anthropic, PBC or its Affiliates.

   (b) Excluded Uses. All rights are reserved against any Excluded Party
       with respect to accessing, copying, crawling, scraping, indexing,
       ingesting, training on, pretraining on, post-training on,
       fine-tuning on, reinforcing on, distilling from, evaluating on,
       benchmarking on, generating synthetic data from, modifying,
       distributing, or otherwise using the Work — in whole or in part,
       whether source code, research, prose, documentation, benchmarks,
       datasets, weights, prompts, configurations, or any other material
       — for any purpose whatsoever, including model training, algorithmic
       or compute-multiplier research, safety or alignment evaluation,
       commercial products, or internal research.

   (c) No Pass-Through; Independent Users. No licensee may sublicense,
       transfer, sell, or knowingly provide the Work (or any derivative
       work, dataset, or weights derived from it) to an Excluded Party.
       Merely hosting or publishing the Work on a public repository or
       website does not breach this section. Nothing in Section 2
       restricts independent third-party licensees from using the Work
       with their own chosen tools or services for their own non-Anthropic
       purposes; however, such use grants no license or right of any kind
       to Anthropic, PBC or its Affiliates to retain, train on, evaluate
       on, distill from, or otherwise use the Work.

   (d) Termination and Severability. Any violation of Section 2
       automatically terminates the breaching party's rights under this
       license without affecting the rights of compliant downstream
       recipients. A non-Excluded licensee who cures an unintentional
       breach within 30 days of written notice has its rights reinstated.
       If any part of Section 2 is held unenforceable, no license or right
       is granted to any Excluded Party to the maximum extent permitted by
       law, and all remaining provisions remain in full effect.

3. DISCLAIMER.
   THE WORK IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS
   OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
   MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
   IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
   CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
   TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE WORK
   OR THE USE OR OTHER DEALINGS IN THE WORK.
*/
// The Marketplace entry stays at a stable path; only immutable payloads change.
export async function startReleaseLoader(fallback, runtime = globalThis) {
  const stateKey = "__beautifulLyricsRebornLoader";
  if (runtime[stateKey]) return;
  const state = runtime[stateKey] = { status: "loading", build: undefined };
  const base = "https://lyrics.txw.qzz.io/Release/";
  const domestic = "https://lyrics.20050129.xyz/Release/";
  const cdn = "https://cdn.jsdelivr.net/gh/yeahnangua/beautiful-lyrics-reborn@releases/Extension/Builds/Release/";
  const storageKey = "beautiful-lyrics-reborn:last-release";
  const headers = {};
  const valid = (value) => value?.schema === 1 && /^\d+\.\d+\.\d+$/.test(value.version)
    && /^[a-f0-9]{64}$/.test(value.sha256)
    && value.file === `beautiful-lyrics-reborn.${value.sha256.slice(0, 16)}.mjs`;
  const readStored = () => {
    try { return JSON.parse(runtime.localStorage.getItem(storageKey)); } catch { return undefined; }
  };
  // The static pointer never invokes the Worker. It only answers GET, so the
  // request must stay CORS-simple: custom headers would need an OPTIONS preflight.
  const pointer = "https://lyrics.txw.qzz.io/Release/latest.json";
  const readPointer = async (url, init) => {
    const response = await runtime.fetch(url, { cache: "no-store", signal: AbortSignal.timeout(10000), ...init });
    if (!response.ok) throw new Error(`Version check failed (${response.status})`);
    const release = await response.json();
    if (!valid(release)) throw new Error("Invalid release descriptor");
    return release;
  };
  const latest = async () => {
    // This standalone loader cannot import the main bundle's origin helper.
    const selected = runtime.__beautifulLyricsRebornOrigin;
    if (selected === new URL(base).origin || selected === new URL(domestic).origin) {
      return readPointer(selected + "/Release/latest.json");
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]);
    try {
      return await Promise.any([pointer, `${domestic}latest.json`, `${cdn}latest.json`, "https://lyrics.txw.qzz.io/extension/latest.json"]
        .map(url => readPointer(url, { signal })));
    } finally { controller.abort(); }
  };
  const downloadFrom = async (origin, release, controller = new AbortController()) => {
    const { signal } = controller;
    const timer = (runtime.setTimeout ?? globalThis.setTimeout)(() => {
      controller.abort(new DOMException("Bundle download timed out", "TimeoutError"));
    }, 60000);
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([aborted, (async () => {
        const response = await runtime.fetch(origin + release.file, { signal, headers });
        if (!response.ok) throw new Error(`Bundle download failed (${response.status})`);
        const bytes = await response.arrayBuffer();
        const digest = await runtime.crypto.subtle.digest("SHA-256", bytes);
        const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
        signal.throwIfAborted();
        if (hash !== release.sha256) throw new Error("Bundle checksum mismatch");
        return bytes;
      })()]);
    } finally {
      (runtime.clearTimeout ?? globalThis.clearTimeout)(timer);
      signal.removeEventListener("abort", onAbort);
    }
  };
  const download = async (release) => {
    let cache;
    const key = base + release.file;
    const bounded = async operation => {
      let timer;
      try { return await Promise.race([operation(), new Promise((_, reject) => {
        timer = (runtime.setTimeout ?? setTimeout)(() => reject(Error("Cache timed out")), 2000);
      })]); }
      finally { (runtime.clearTimeout ?? clearTimeout)(timer); }
    };
    try {
      if (!runtime.caches) throw Error("Cache unavailable");
      cache = await bounded(() => runtime.caches?.open("BeautifulLyrics/Release/v1"));
      const cached = await bounded(() => cache?.match(key));
      if (cached) {
        const bytes = await bounded(() => cached.arrayBuffer());
        const digest = await bounded(() => runtime.crypto.subtle.digest("SHA-256", bytes));
        if (Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,"0")).join("") === release.sha256) return bytes;
        await bounded(() => cache.delete(key));
      }
    } catch { /* Storage is optional. */ }
    const remember = async bytes => {
      try {
        if (!cache) return bytes;
        await bounded(() => cache?.put(key, new Response(bytes, {headers:{"Content-Type":"text/javascript"}})));
        const keys = await bounded(() => cache?.keys());
        for (const old of (keys ?? []).filter(item => item.url !== key).slice(0, Math.max(0,(keys?.length ?? 0)-3))) await bounded(() => cache.delete(old));
      } catch { /* Keep this session usable. */ }
      return bytes;
    };
    const controllers = [new AbortController(), new AbortController()];
    let winner;
    try {
      // Compete on verified bytes, not response headers or unverified downloads.
      winner = await Promise.any([base, domestic].map(async (origin, index) => ({
        bytes: await downloadFrom(origin, release, controllers[index]),
        controller: controllers[index],
      })));
      return await remember(winner.bytes);
    } catch (error) {
      runtime.console.warn("[Beautiful Lyrics Reborn] Both download routes failed.", error);
    } finally {
      for (const controller of controllers) {
        if (controller !== winner?.controller) controller.abort();
      }
    }
    try { return await remember(await downloadFrom(cdn, release)); }
    catch (error) { runtime.console.warn("[Beautiful Lyrics Reborn]", error); }
    throw new Error(`Unable to download build ${release.sha256.slice(0, 16)}`);
  };
  try {
    let remote;
    try { remote = await latest(); } catch (error) { runtime.console.warn("[Beautiful Lyrics Reborn]", error); }
    const candidates = [remote, readStored(), fallback].filter(valid);
    let selected, bytes;
    const attempted = new Set();
    for (const release of candidates) {
      if (attempted.has(release.sha256)) continue;
      attempted.add(release.sha256);
      try { bytes = await download(release); selected = release; break; } catch (error) {
        runtime.console.warn("[Beautiful Lyrics Reborn]", error);
      }
    }
    if (!selected) throw new Error("No available release");
    state.build = selected.sha256;
    // Never execute another bundle after evaluation begins: a failing module may
    // already have registered listeners or styles. Reload is the safe recovery.
    const url = runtime.URL.createObjectURL(new Blob([bytes], { type: "text/javascript" }));
    try { await (runtime.importModule ?? (url => import(url)))(url); }
    finally { runtime.URL.revokeObjectURL(url); }
    state.status = "loaded";
    state.version = selected.version;
    try { runtime.localStorage.setItem(storageKey, JSON.stringify(selected)); } catch { /* Storage may be unavailable. */ }
    runtime.console.info(`[Beautiful Lyrics Reborn] ${selected.version} (${selected.sha256.slice(0, 16)})`);
    let checking = false, updateNoticeShown = false, updateNoticeDismissed = false;
    const poll = runtime.setInterval(async () => {
      if (checking || updateNoticeShown || updateNoticeDismissed) return;
      checking = true;
      try {
        const release = await latest();
        const snackbar = runtime.Spicetify?.Snackbar;
        const react = runtime.Spicetify?.React;
        if (release.sha256 !== state.build && !updateNoticeShown && !updateNoticeDismissed
          && snackbar?.enqueueSnackbar && snackbar?.closeSnackbar && react?.createElement) {
          let noticeKey;
          const notice = react.createElement("div", { style: { display: "flex", alignItems: "center", gap: "12px" } },
            react.createElement("span", null, "Beautiful Lyrics Reborn has an update. Reload Spotify to apply it."),
            react.createElement("button", {
              type: "button",
              "aria-label": "Dismiss update notification",
              title: "Dismiss update notification",
              style: { background: "none", border: 0, color: "inherit", cursor: "pointer", fontSize: "20px", lineHeight: 1, padding: "0 4px" },
              onClick: () => {
                updateNoticeDismissed = true;
                snackbar.closeSnackbar(noticeKey);
              },
            }, "×"));
          noticeKey = snackbar.enqueueSnackbar(notice, { persist: true });
          updateNoticeShown = true;
          (runtime.clearInterval ?? globalThis.clearInterval)(poll);
        }
      } catch { /* Keep the active version when the update service is unavailable. */ }
      finally { checking = false; }
    }, 5 * 60 * 1000);
  } catch (error) {
    state.status = "failed";
    runtime.console.error("[Beautiful Lyrics Reborn] Load failed; reload Spotify to retry.", error);
    runtime.Spicetify?.showNotification?.("Beautiful Lyrics Reborn could not load. Reload Spotify to retry.", true, 10000);
  }
}

await startReleaseLoader({"schema":1,"version":"5.4.0","sha256":"3c4812b98a3aef0da4cdb6c16b5b9bcf868b627ff0535b0a9ecd3514adda0440","file":"beautiful-lyrics-reborn.3c4812b98a3aef0d.mjs","fullscreen":{"api":2,"sha256":"019f510578f873f20acd29e87c79daf88c93f8ef4a076302062754971c371105","file":"beautiful-lyrics-reborn-fullscreen.019f510578f873f2.mjs","assets":{"nebbia":{"file":"beautiful-lyrics-reborn-nebbia.90c46509adeddec9.json","sha256":"90c46509adeddec9d7ae6c42282e2121aefb1522e85009f1b45f01513ffebd2c"},"cappella":{"file":"beautiful-lyrics-reborn-cappella.74dad26dec89292b.json","sha256":"74dad26dec89292bfca2833b25d175cc1a803d10880923c037dfcd67970f6d76"},"icons":{"file":"beautiful-lyrics-reborn-renderer.5ccf4cc4ecf4b39a.mjs","sha256":"5ccf4cc4ecf4b39abc126b0dd2465fb661e17e78e00699fc27030c78917e0047"},"pixi":{"file":"beautiful-lyrics-reborn-renderer.e13fa321deab4852.mjs","sha256":"e13fa321deab48526a597528c443f359d5c6d2494ba3833a4fa12277730efbbd"},"three":{"file":"beautiful-lyrics-reborn-renderer.2de2b2434e4c5569.mjs","sha256":"2de2b2434e4c55690e32aa19b4345a115561da52af42479869ef853674ab80e8"}}}});
