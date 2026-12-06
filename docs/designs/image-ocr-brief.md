# Item 10 follow-up: image OCR for search_documents

* **Author:** Claude (Sonnet 5.5)
* **Date:** 2026-12-02
* **Status:** approved by the user on 2026-12-02 (revision not re-reviewed)
* **Builds on:** `docs/item-10-document-search-plan.md` (PR #36). That plan deferred OCR until items 10 to 13 closed; the user asked to start it now.

## Why

Text in screenshots and diagram exports is invisible to `search_documents`. No usage data or image counts support how often this matters; T1 measures it on real repositories before the numbers below are fixed.

**Alternative considered:** a system `tesseract` binary. Smaller for the package, but a manual install on Windows and a version we cannot pin.

## Scope

**In:** PNG and JPEG, English, local CPU, results in `search_documents`, off by default.
**Out:** scanned PDFs, other languages and formats, APNG frames after the first, handwriting, image descriptions, vision models, audio, video, redaction.

## Packages (npm registry metadata, 2026-12-02)

| Package | Version | License | Unpacked |
|---|---|---|---|
| `tesseract.js` | 7.0.0 | Apache-2.0 | 1.4 MB plus small dependencies |
| `tesseract.js-core` | 7.0.0 | Apache-2.0 | 45.3 MB |
| `@tesseract.js-data/eng` | 1.0.0 | MIT | 13.9 MB |

**Install is explicit.** Optional peer dependencies (`peerDependenciesMeta.optional`), so a normal install adds nothing; README gives the one command; Docker gets a build argument `WITH_OCR=1`. `tesseract.js` has a `postinstall` script; set `allowScripts` false for it. Unverified until T0: npm behaviour with optional peers, local `langPath`/`corePath`/`workerPath`, no disk cache, no network, confidence scale, Node 20 and 22 support.

## Public contract

* `SYNAPTREE_IMAGE_OCR=1` turns it on; added to `src/config.js`, `src/refresh.js` options and `docker-compose.yml`.
* Result: `{file, excerpt, source_truncated, ocr: true}`, no `line` or `page`; `ocr` is absent on other results. This amends item 10's "exactly one of line or page". Order: score, then path.
* Off: image results are filtered out at query time, so old text is not searchable even before a refresh. The next successful refresh deletes it, including in a root with only images. Processes sharing a database with different switch values will delete and rebuild; README says so.
* Packages missing while on: `ocr_unavailable` in `index_repository`; stored image text is kept.
* README warns that screenshots can contain secrets and that `query_graph` can read stored text.

## When recognition runs

Only on an explicit `index_repository`. Implicit refreshes from read tools never recognise: they keep unchanged image records, delete removed ones, and mark changed ones pending (old text removed).

Per run: images in sorted order, one worker started on first need, at most 200 recognition attempts and 5 minutes total (both provisional). 30 s per image; initialisation has its own 60 s limit; after a timeout or crash the worker is terminated and recreated. Terminated in `finally`. Image, worker and package errors never fail the build or its readiness.

## Limits (provisional until T1)

File over 5 MiB, or over 20,000,000 pixels read from the PNG IHDR or JPEG SOF header before decoding. Mean confidence below 50 (of 100) is `no_text`. Text capped at 8,192 code points with the same rule as Markdown sections.

## Outcomes

| Outcome | Stored | Old text | Retried | Counts as skipped / partial |
|---|---|---|---|---|
| indexed | hash, version, text | replaced | on change | no |
| `no_text` | hash, version | removed | on change | no |
| `oversize`, `too_many_pixels`, `invalid_image` | hash, version, reason | removed | on change | yes |
| `over_cap`, time budget, implicit refresh | pending, no version | removed if hash changed, else kept | next explicit index | yes |
| `timeout`, recogniser error | pending, no version | removed if hash changed, else kept | next explicit index | yes |

`force` re-recognises within the caps and never replaces good text with a pending state. A separate `image_extraction_version` is used so Markdown and PDF are not re-extracted.

## Implementation notes

* One bounded binary reader shared with PDF, parameterised by limit. Hash all images first; read bytes only for those selected.
* Image branches in `walk`, ignore handling, version check, apply, removal (`indexer.js` near line 322) and `detect_changes`.
* One `Resource` per image: `document_format='image'`, `document_only=true`; File node holds status, reason, hash, version. Same exclusions from legacy search, export, import, embeddings, summaries, snippets and code search as PDF.
* `search_documents`: include `image` in the format filter, count image truncation, update the tool description.
* `src/image-ocr.js` takes an injected `recognise(bytes, {signal}) -> {text, confidence}`, so unit tests need no packages.

## Tasks (tests first, each ends with `npm.cmd test`)

* **T0.** Install packages (needs user approval, about 61 MB plus small dependencies, from the npm registry). Offline smoke on Node 20 and the Node 22 image. Stop if recognition needs the network.
* **T1.** Measure real screenshots (dark theme, small font, photos) and image counts; fix limits and confidence floor.
* **T2.** `src/image-ocr.js` and `tests/unit/image-ocr.test.js`: header parsing, boundaries, each outcome, timeout, crash.
* **T3.** Index lifecycle in `src/indexer.js`, `src/refresh.js`, `src/config.js`: retry, on/off, image-only root, missing packages, clean `detect_changes`, implicit refresh never recognises.
* **T4.** `src/tools.js`, `src/document-search.js`: result shape, filtering when off, partial counts, export and embedding exclusion.
* **T5.** Neo4j integration on a disposable container, `package.json`, lock file, `Dockerfile`, `docker-compose.yml`, README, CHANGELOG, item 10 plan amendment.

Do not change `src/mcp.js`.

## T0 and T1 results (2026-12-02)

* Offline recognition worked in `node:20.0.0-bullseye-slim` and `node:22-bookworm-slim` with `--network none`, and on Windows Node 24. No traineddata file was written to disk. Options used: `langPath` = `@tesseract.js-data/eng/4.0.0_best_int`, `corePath` = `tesseract.js-core` package folder, `cacheMethod: "none"`, `gzip: true`.
* Worker start 165 to 600 ms. Generated text images 40 to 130 ms; repository diagrams and screenshots (up to 700 KB) 1 to 2 s.
* Confidence (0 to 100): clean and dark 94 to 96; 10 px text 71 (with errors); real screenshots and diagrams 63 to 93; QR code 26; blank 0. The 50 floor and the 5 MiB, 20 million pixel, 200 image and 5 minute limits are kept. Sample is small.
* Corrupt input rejects the promise and also calls `errorHandler`; set one so it cannot crash the process.
