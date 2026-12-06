# Dependency review — December 2026

Point-in-time audit of the repository's dependency surface plus the plan for the
`pdfjs-dist` upgrade. Everything below was checked against the working tree and
`npm audit` output on 6 December 2026.

---

## 1. Unused / dead dependencies (reported before deleting)

### 1.1 `xlsx` — removed ✅

* `grep -rn xlsx frontend/src` → no source hits (no `import`/`require`).
* No `require('xlsx')` in `main.js`, `preload.js`, `backend/**` or `scripts/`.
* Only `package.json` entries existed (root + `frontend/`) plus lockfiles.

Removed from `frontend/package.json` with `npm uninstall xlsx` (9 packages
dropped) and from the root `package.json`; both lockfiles were updated by npm.
`npm audit` no longer lists the `xlsx` advisories.

### 1.2 Electron IPC tools in `main.js` — registered, never called

`main.js` registers five handlers and one invoke:

| Channel | Kind | Backend module |
| --- | --- | --- |
| `split-pdf` | `ipcMain.on` | `backend/splitTools.js` |
| `compress-pdf` | `ipcMain.on` | `backend/compressTools.js` |
| `merge-pdf` | `ipcMain.on` | `backend/mergeTools.js` |
| `convert-pdf-images` | `ipcMain.on` | `backend/imageTools.js` |
| `images-to-pdf` | `ipcMain.on` | `backend/imageToPdf.js` |
| `open-docx-dialog` | `ipcMain.handle` | `dialog.showOpenDialog` |

`preload.js` allow-lists exactly these channels and exposes
`window.electron.{send,on,invoke,…}`. The renderer never uses it: the only
occurrence of `window.electron` under `frontend/src` is a comment in
`lib/payments.ts`. All five operations are now implemented in the browser
(`frontend/src/lib/*` via `pdf-lib` + `pdf.js`), so **no traffic reaches those
handlers** — they are dead code paths kept alive only by their own registration.

### 1.3 `pdf2pic` — unused, safe to remove

`grep -rn pdf2pic --include=*.js . --exclude-dir=node_modules` → zero hits.
It is not required by `main.js`, `preload.js`, `backend/**` or `scripts/`, and
the frontend cannot import it. It can be dropped from `package.json` alone.

### 1.4 `sharp` and `pdf-poppler` — used, but only by the dead IPC path

* `backend/imageTools.js` requires `pdf-poppler` (bundled `pdftoppm` binaries on
  Windows/macOS, system `poppler-utils` on Linux) and optionally `sharp` for the
  final raster re-encode.
* That module is reachable only through the `convert-pdf-images` handler from
  §1.2, which nothing invokes.
* They are also referenced by `electron-builder`'s `asarUnpack`
  (`node_modules/pdf-poppler/lib/**`, `node_modules/sharp/**`,
  `node_modules/@img/**`), so removing the packages means removing those entries
  too — otherwise `electron-builder` fails on missing files.

Recommendation: delete §1.2 first, then `sharp` + `pdf-poppler` + `pdf2pic` in a
follow-up commit which also drops the `asarUnpack` globs and re-tests
`npm run package` on Windows (the only platform where `pdf-poppler` mattered).

### 1.5 `backend/` — partly used, partly dead

| File | Status |
| --- | --- |
| `mergeTools.js`, `compressTools.js`, `splitTools.js`, `imageTools.js`, `imageToPdf.js` | **Used** — `require`d by `main.js` |
| `electronDialog.js` | **Used** — dialog helper for the five modules above |
| `index.js` | **Dead** — Express server with one route (`POST /api/watermark/batch`) |
| `services/watermark.js` | **Dead** — only required by `index.js` |
| `server.js` | **Dead** — older Express server (`/api/health`) |
| `pdfTools.js` | **Dead** — duplicate `pdf-lib` merge helper |
| `services/officeConverter.js` | **Dead** — 0 bytes |
| `package.json` / `package-lock.json` | Second dependency tree, only needed by the dead Express apps |

Evidence that nothing calls the HTTP side: no `fetch`/`XMLHttpRequest` to
`localhost`, `127.0.0.1`, `/api/*` or any `VITE_API_*` variable exists anywhere
in `frontend/src`, so `npm run start:backend` starts a server no client talks to.
`backend/` must **not** be deleted wholesale — the five tool modules are live
code for the Electron main process. Only the Express/watermark pieces and the
duplicate `package.json` are removable, and only after §1.2 is retired.

### 1.6 Root `pdfjs-dist` (`^6.3.289`) — unused

Nothing in `main.js`, `preload.js`, `backend/**` or `scripts/` requires
`pdfjs-dist`; the app's copy lives in `frontend/`. After the upgrade described in
§2 the root entry can be dropped (it currently only inflates the Electron
`node_modules`).

---

## 2. `pdfjs-dist` upgrade plan — 3.11.174 → 6.5.438

### 2.1 Today's setup

* `frontend/package.json` pins `pdfjs-dist@3.11.174` (classic UMD build,
  `build/pdf.js`).
* `frontend/src/lib/pdfjs.ts` is the single configuration point:
  `import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.js?url'` (Vite copies
  the classic worker into the bundle), `GlobalWorkerOptions.workerSrc`, plus
  `isEvalSupported: false`, `cMapUrl`, `cMapPacked`, `standardFontDataUrl`
  (`./pdfjs-assets/...`).
* `frontend/vite.config.ts` stages `cmaps/` + `standard_fonts/` into
  `public/pdfjs-assets/` (marker file `.version`).
* `frontend/src/components/PdfEditor.tsx` imports `pdfjs-dist` **directly**
  (line 25) and calls `pdfjsLib.renderTextLayer(...)` (line 495); `PdfViewer`,
  `lib/pdfRenderer` and `App` go through `lib/pdfjs.ts`.

### 2.2 Facts verified against the published packages (6 Dec 2026)

`pdfjs-dist@6.5.438`:

* `main: build/pdf.mjs` — **ESM only**, no `exports` map; `build/` contains
  `pdf.mjs`, `pdf.worker.mjs`, `pdf.worker.min.mjs`, `pdf.renderer.mjs`,
  `pdf.sandbox.mjs` (+ maps). There is **no `pdf.worker.min.js`** (classic
  worker) any more.
* `legacy/` is still published (`legacy/build/pdf.mjs`,
  `legacy/build/pdf.worker.mjs`) for older engines.
* New asset folders that must be served alongside the worker: `wasm/`
  (JBIG2/JPX/ICC decoders) and `iccs/`, in addition to `cmaps/` +
  `standard_fonts/`.
* `optionalDependencies: { "@napi-rs/canvas": "^1.0.13" }` — the Node-side
  `canvas` dependency is gone, which is what clears the
  `pdfjs <=4.7.76 → canvas → @mapbox/node-pre-gyp → tar` advisory chain that
  `npm audit` reports in `frontend/` today.
* `engines: node >=22.13.0 || >=24`.
* `isEvalSupported` **no longer exists**: present in `4.10.38` and `5.4.624`
  type definitions, absent from `6.5.438` (0 occurrences in `build/pdf.mjs`).
  Eval of font programs has been removed from the library, so dropping the flag
  is not a security regression — see §2.4.
* `renderTextLayer()` **is gone** (removed with v4); only the `TextLayer` class
  is exported. 3.11.174 does not export the class (it exports
  `renderTextLayer` + `updateTextLayer`), so the class migration can only land
  *with* the bump.
* `RenderParameters` in `6.5.438` documents `canvas: HTMLCanvasElement | null`
  as the supported input and keeps `canvasContext` only for backwards
  compatibility ("it is recommended to use the `canvas` parameter instead").
  `5.4.624` and `6.5.438` accept both; `4.10.38` is `canvasContext`-first.
* The build references `Promise.withResolvers` (Chrome 119+, Safari 17.4+,
  Firefox 121+) — that is the practical browser floor unless the `legacy/` build
  or a polyfill is used.

### 2.3 Target versions and steps

Do the work on a branch; each step below is independently shippable.

1. **While still on 3.11.174 (no behaviour change)**
   * Keep `isEvalSupported: false` in `PDFJS_DOCUMENT_OPTIONS` — it is the only
     remaining eval switch on this version and stays effective until the bump.
   * Make `PdfEditor.tsx` import `pdfjsLib` from `lib/pdfjs.ts` instead of
     `pdfjs-dist`, so exactly one place needs changing on upgrade.
   * Add `wasmUrl`/`iccUrl` constants to `lib/pdfjs.ts` (unused on v3, used
     after the bump) next to the staged `pdfjs-assets` URLs.
2. **Bump to `6.5.438`** in `frontend/package.json` (pinned exactly as today).
   Fallback if the WebView floor is a problem: `5.4.624`, which keeps
   `isEvalSupported` and also supports `canvas`. Do **not** stop on `4.x`: it
   still pulls `canvas` and stays exposed to the `tar` advisories.
3. **Worker** — `lib/pdfjs.ts`: switch to
   `import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'`
   (ESM worker), or construct it explicitly with
   `new Worker(new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url), { type: 'module' })`.
   Verify all three hosts: Vite dev server, `file://` inside Electron, Capacitor
   Android. Module workers need `type: 'module'` support and a JS MIME type —
   `file://` is the risky one, so smoke-test `npm run electron` early.
4. **Assets** — `vite.config.ts` `syncPdfjsAssets()`: add `wasm` and `iccs` to
   the staged folder list (the `.version` marker already invalidates on version
   change). `lib/pdfjs.ts`: point `wasmUrl` at `./pdfjs-assets/wasm/` and
   `iccUrl` at `./pdfjs-assets/iccs/`. Keep `globIgnores: ['pdfjs-assets/**']`
   in the Workbox config — the wasm bundle is megabytes and must stay out of the
   precache.
5. **Document options** — drop `isEvalSupported` (no longer accepted); keep
   cMaps/fonts. Consider pinning `useWasm: true` for reproducibility.
6. **Render calls** — replace `page.render({ canvasContext, viewport })` with
   `page.render({ canvas, viewport })` in `lib/pdfRenderer.ts` (two call sites)
   and `components/PdfEditor.tsx` (two call sites), passing the canvas element
   that owns the context. Keep `canvasContext` only if a code path renders into a
   context it does not own (none today).
7. **Text layer** — replace `pdfjsLib.renderTextLayer({ textContentSource,
   container, viewport, textDivs })` with the v4+ API:

   ```ts
   import { TextLayer } from 'pdfjs-dist';
   const layerTask = new TextLayer({ textContentSource: textContent, container: layer, viewport });
   await layerTask.render();
   ```

   Keep the existing `.textLayer` CSS class names; the generated markup is the
   same. `textDivs` is owned internally now, so any consumer must read
   `textLayer.textDivs` from the instance.
8. **Verify** — `npm run build` (frontend), `npm run package` (Electron),
   `npx cap sync android` + device run. Check bundle sizes (the minified worker
   grows from ~1.0 MB to ~1.3 MB) and that the PWA still installs and works
   offline.
9. **Cleanup** — remove `pdfjs-dist` from the root `package.json` (§1.6).

### 2.4 Security notes

* Keeping `isEvalSupported: false` until the bump preserves the current "no eval
  of embedded font programs" guarantee; v6 removes eval support entirely, so the
  guarantee survives the upgrade even though the flag disappears.
* The upgrade is also the fix for the `canvas`/`tar` advisories that `npm audit`
  reports for `pdfjs-dist@3.11.174` in `frontend/`, i.e. §2 is a security task,
  not just maintenance.
* Prefer the generic build over `legacy/` unless the Android WebView floor forces
  it; the legacy build ships larger, slower code.

### 2.5 Rollback

The change is confined to one package plus four code sites (`lib/pdfjs.ts`,
`lib/pdfRenderer.ts`, `components/PdfEditor.tsx`, `vite.config.ts`). Reverting
the branch restores 3.11.174 exactly; no data migration is involved because the
`.version` marker in `public/pdfjs-assets` is rebuilt on the next `vite build`.

---

## 3. `npm audit fix` (no `--force`) — result

| Tree | After `audit fix` | Remaining advisories |
| --- | --- | --- |
| root | 18 (8 moderate, 9 high, 1 critical; down from a report that still listed the removed `xlsx` advisories) | `electron-builder` → `app-builder-lib` / `dmg-builder` / `tar` chain (dev tooling). Fix requires `electron-builder@26`, a breaking `--force` upgrade that was deliberately not applied. |
| frontend | 12 (5 moderate, 6 high, 1 critical; 30 before the fix, as reported by `npm uninstall xlsx`) | `tar`/`glob`/`minimatch`/`rimraf` via `@capacitor/cli` + `@capacitor/assets` + `workbox-build`, `sharp` via `@capacitor/assets` (libvips CVE-2026-33327/33328/35590/35591), and `pdfjs-dist ≤4.7.76` (fixed by §2). `--force` would install `pdfjs-dist@6.5.438`, `@capacitor/assets@4.0.0` and `vite-plugin-pwa@1.1.0`. |

Every remaining advisory is build-time tooling (electron-builder, Capacitor CLI,
Workbox) or the pdf.js chain planned in §2; none of them ships in the web bundle
that users load.

---

## 4. Verification performed for this change set

| Check | Command | Result |
| --- | --- | --- |
| Types + production bundle | `npm run build` (repo root → `frontend`: `tsc -b && vite build`) | ✅ `build=0`; `dist/assets` has `vendor-pdfjs`, `vendor-pdflib`, `vendor-docx`, `vendor-mammoth`, `vendor-ui` and **no `vendor-xlsx`** |
| Lint (changed files) | `npx eslint src/App.tsx src/components/PdfTools.tsx src/lib/imagesToPdf.ts src/lib/pdfRenderer.ts src/store/AuthProvider.tsx vite.config.ts` | ✅ exit 0, no output |
| `xlsx` fully gone | `grep -c node_modules/xlsx package-lock.json frontend/package-lock.json` | ✅ `0` / `0`; no `node_modules/xlsx` in either tree |
| Images-to-PDF layout | jiti harness driving the real module with generated PNGs (`400×200`, `200×400`), reading MediaBoxes and the `Do` transform out of the produced PDF | ✅ A4 landscape → 841.89 × 595.28 with the picture at 793.89 × 396.945, `x = 24`, centred `y`; Letter/portrait/large → 612 × 792 with 504 × 252 at (54, 270); tall picture/no margins → 420.94 × 841.89 at `y = 0`; `fit` → page equals the picture; 2 pictures → 2 pages with per-picture orientation; WebP rejected with the "convert it to JPG or PNG" message; empty queue rejected; all four toast summaries exact |
| Compression DPI maths | jiti harness over `rasterScale` from `lib/pdfRenderer.ts` | ✅ presets 1 / 0.95 / 0.85; 72 DPI → 1.0×, 144 DPI → 2.0×, 30 DPI → 0.5× floor, 4800 DPI → 4× ceiling, `dpi: 0` falls back to the preset; a 5000 × 5000 pt page at 288 DPI is reduced to exactly 30 MP |

Known gap: the JPEG re-encode itself (`page.render` → `canvas.toDataURL` →
`embedJpg`) cannot run headlessly here because the native `canvas` binding is
not built in this environment (`node_modules/canvas/build` is absent) and no
Chromium is installed. That path is unchanged apart from the `dpi` parameter and
is covered by `tsc -b`/`vite build`; the "never larger than the input" guarantee
is a plain `byteLength` comparison in `compressPdfToPdf` (line ~275).

