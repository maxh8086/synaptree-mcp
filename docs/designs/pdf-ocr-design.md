# B7 · OCR for scanned PDF pages

**Status** Design draft with [owner decisions](#owner-decisions) recorded · **Date** 2026-12-03

**Predecessor** [Approved image OCR brief](image-ocr-brief.md), which excludes scanned PDFs.

## Scope

An explicit disk index can recognize English scans on the local CPU. Hits retain their 1-based physical PDF page numbers. Native indexing continues independently of OCR. This version covers trusted PDFs only. Handwriting, vector outlines, region OCR, layout reconstruction and additional languages are out of scope.

## Rendering options

Extracting an embedded raster can save work on a single JPEG scan. Tiled or masked scans still need crop, rotation and compositing. Use PDF.js and its optional Skia binding to render the composed page. The existing Windows x64 Node 24 one-pixel probe proved that this pair can render pixels. Real scan recognition and deployment qualification are implementation gates below.

The checked versions are PDF.js 4.10.38 (Apache-2.0), canvas and its Windows x64 MSVC binding 0.1.100 (MIT), Tesseract and core 7.0.0 (Apache-2.0), and English data 1.0.0 (MIT). The lockfile lists canvas's Linux x64 GNU binding at 0.1.100. Its README gives glibc 2.18 as the minimum. Verify actual binding loads and bundled native notices in the release checks.

## Native pass and page OCR

- Keep the bounded disk reader and `extractPdf(bytes, limits)` native-only contract, including its existing nonwhitespace rule and skip reasons. Add internal `preflightPdf(bytes, limits)` returning a typed skip or `{task, doc, pages, totalCodePoints}`. Validate the entire document first and include every physical page, even empty pages. Keep the 1,000,000 input bytes, 100 pages, 250,000 native code points and existing encryption checks. The caller owns a successful task. Preflight cleans up streams and destroys the task on failure. The wrapper closes it before returning.
- For each due PDF, run native preflight in a native-only child and accept a validated handoff before any OCR work. Give native work 30 s per PDF from spawn, independent of OCR availability and deadlines, including with OCR off. Finish the native pass across the whole repository before OCR admission. After a native timeout, crash or malformed handoff, keep validated same-hash native and same-key OCR data, mark native retry due, and continue to the next PDF. For a new hash keep only a retryable File with no stale pages. Deterministic native skips keep their legacy reasons. A runtime error is retryable and does not fail graph readiness. Database write failures follow the existing failed-build path.
- OCR opens the same bounded bytes separately. The parent supplies the physical pages with zero `documentTokens` from native preflight. A searchable hidden layer or a digital header skips the page. Inspect with `getOperatorList` and render with display intent and annotations disabled. The paint allowlist is `paintImageXObject`, `paintImageXObjectRepeat`, `paintInlineImageXObject`, `paintInlineImageXObjectGroup`, `paintImageMaskXObject`, `paintImageMaskXObjectGroup`, `paintImageMaskXObjectRepeat`, `paintSolidColorImageMask`. Resources alone and vector paths do not qualify. Clipped or decorative images can qualify.
- Both paths use byte input, local CMap/font factories, `isEvalSupported:false`, `enableXfa:false`, `useWorkerFetch:false` and `useSystemFonts:false`. Keep `stopAtErrors:true` for native. For OCR set `stopAtErrors:false`, `verbosity:VerbosityLevel.WARNINGS`, `maxImageSize:20000000`, `isOffscreenCanvasSupported:false`, `isImageDecoderSupported:false` and the bounded `CanvasFactory`. Leave `canvasMaxAreaInBytes` at its default because this build's resize path depends on offscreen support. The PDF.js 4.10.38 Node fake worker logs to the child process console. Install a scoped `console.log` sink before inspection through render and restore it in `finally`. Capture only flags, with no raw messages. Recovery can omit an oversized paint, so match the pinned warning `Image exceeded maximum allowed size and was removed.` even when the operator list is empty and record terminal `pixel_limit`. Treat other PDF.js inspection/render warnings or errors conservatively as `render_error`, including async image decode warnings followed by a null image. Only a clean inspection with no qualifying paint yields `no_hit`. Gate this on the real oversized fixture and a corrupt raster fixture.
- Render the rotated crop box on white at up to 200 DPI. Round allocation dimensions up, reject nonfinite or nonpositive geometry, and reduce scale to fit 8,192 px per side and 20 million pixels. The factory checks each output/scratch create and reset before allocation and tracks at most 160 MiB of live RGBA surfaces. After encoding, check the in-memory PNG against 5 MiB before calling Tesseract. Mapped canvas and PNG limits are terminal `canvas_limit` and `png_limit`. The PDF.js guard checks dictionary dimensions. JPX codestream dimensions, nested masks, decoder buffers and encoder intermediates can exceed what the factory measures. The service memory cap covers allocations outside that accounting.
- Use `resolveOcrPackages`, `startTesseract` and `scoreRecognition` with the bundled English assets, `cacheMethod:'none'` and confidence floor 50. Inspection and render have distinct PDF.js intent cache keys. After each page, settle or cancel work, release its surfaces and PNG, and call page cleanup after the last use of both caches. Close the loading task and the recognizer on exit. Reuse one recognizer within a PDF and exit the process between PDFs.

## Supervision, admission and commit

- Fork one document per child, with Node advanced IPC and bounded byte input. Use a minimal platform environment, an absolute entry point, local assets, no repo path, credentials or shell, and bounded diagnostic capture with reason codes only. This is a killable process for trusted inputs. The serving container has mounts and database networking. Deploy OCR with a 1 GiB service memory cap (Compose `mem_limit: 1g`). A cap breach can stop the service.
- Protocol v1 is `hello(version, mode)` → parent `start(bytes, pages?)` → native `native(pages)` or `done(reason)`, then exit. OCR sends `ready` after opening the PDF and starting Tesseract → parent sends one `page(number)` at a time → child returns one `result(number, outcome, text?, tokenText?, truncated?)` → parent sends `finish` → child sends `done` and exits. Native success sends `done` after `native`. Accept only frames in sequence with allowed fields, reasons and types. Cap bytes at 1,000,000, page lists at 100 unique ascending physical numbers, native text at 250,000 code points and each OCR text form at 8,192. Reject malformed frames, discard the unvalidated frame, and preserve earlier validated handoffs. A runtime-start `done(reason)` may precede OCR `ready`.
- Parent uses monotonic `performance.now()`. OCR admission starts a 5-minute deadline when the project enters the process-wide FIFO slot. Waiting callers queue without using their OCR budget or holding a graph writer. Skip admission for implicit refreshes and for runs with no due OCR. Clip each OCR deadline to remaining run time. Allow 60 s from spawn through `ready`, 30 s per page from dispatch through result, and at most 2 s for normal exit after `done`, clipped to the active deadline. Native handoff has its own deadline. On timeout, malformed IPC, lost child or sustained RSS sampling failure, stop dispatch, kill if still live and await child exit before reuse. Previously validated native and page results survive cleanup failure.
- Limit child old space to 256 MiB. Sample live RSS in the parent using Linux `/proc/<pid>/status` VmRSS every 250 ms and Windows `Get-Process -Id` WorkingSet64 every 1 s with one bounded query in flight. Kill/reap above 512 MiB or after two failed samples while the child is still live. Sampling can overshoot. Use the existing OS process handle via Node; use SIGKILL on Linux and Node's terminating kill on Windows. The OCR engine's thread belongs to that process. The native lane uses the same limits and proceeds independently of the OCR slot.
- Sort due files across the repository by current-key OCR file-attempt bit (false first), then normalized relative path in ordinal order. Within a file, try never-attempted pages first, then repeat work, ascending physical page within each group. Force adds completed pages to repeat work without resetting priority. Mark the document attempt when OCR spawns or explicit native preflight fails before page enumeration. Budget-deferred and queued files keep their priority. Reserve one of 200 page slots at dispatch. Charge completed raster candidates, rejections and dispatched cancellations/unknown outcomes. Refund only a confirmed no-paint page. Startup/native failures consume no page slot. Stop dispatch on either cap. Neither counter gates native work.
- Stage PDF results outside the existing graph building interval. Under the existing per-project queue, snapshot scoped File state and project revision before staging. Before write, recheck changed disk hashes for staged PDFs and acquire the existing writer token with an expected project revision and no active writer, under the DB state lock. On revision conflict return a retryable conflict and commit nothing staged. On a disk hash mismatch discard that PDF's staged result and defer it to refresh. Keep the existing readiness fence for graph writes and use `replaceFile` for atomic scoped File, Resource and edge replacement. No PDF parsing or recognition inside the fence. Reuse the PDF work predicate in the unchanged fast path and per-file branch. Only a normal graph build or commit interrupts existing search.

## State and coverage

The cache key is tenant, project, file path, `sha256` and a PDF-only policy revision covering pinned renderer, OCR engine, language and limits. Missing runtime does not change the revision. Persist the legacy native File status/reason and a `pdf_native_pending` bit, plus `pdf_ocr_revision`, `pdf_ocr_attempted`, `pdf_ocr_partial` and `pdf_ocr_pages` on File. The latter is JSON with at most 100 rows keyed by physical page, storing latest state (`unattempted`, `pending`, `no_hit`, `rejected`, `recognized`), a fixed reason, and an attempt bit. Pending reasons use `startup_timeout`, `page_timeout`, `run_budget`, `page_budget`, `worker_exit`, `protocol_error`, `rss_limit`, `rss_unavailable`, `render_error` or `runtime_unavailable`. Unattempted work can omit a reason. No-hit reasons are `no_paint`, `low_confidence` and `no_tokens`. Native retry reasons use the existing File reason field with `native_timeout` or `native_error`. Without page enumeration, persist the File flags with an empty page map. Persist last-good OCR separately on the stable page Resource with `document_ocr:true`, `document_ocr_revision`, display text, exact term digests and truncation. Keep any displaced punctuation-only native text on that Resource as `pdf_ocr_native_text`. Missing markers mean native. Set markers in the PDF branch after `buildFile` creates page resources and assigns scope. Read with new scoped `pdfState(t)` and `pdfPages(t, path, hash)` calls. Keep shared document and image revisions unchanged.

| Event | State and retained data |
| --- | --- |
| First enable or new PDF | Extract native. On implicit refresh record eligible pages unattempted. On explicit refresh enqueue them. Old PDFs without OCR state are due even at the same hash. |
| Unchanged or native-only refresh | Keep current-key OCR and attempt state. Retry native if due. Do native-only work on implicit refresh and defer OCR. |
| Content change | Replace old page data and reset attempts for the new hash, including if native fails. |
| OCR revision change | Hide stale OCR immediately. Keep native, drop old OCR on refresh and reset attempts for the new revision. Restore displaced native punctuation when dropping OCR. |
| Force | Attempt completed and rejected pages within the same caps. Success replaces that page. A terminal no-hit/rejection removes its old OCR and restores native punctuation. |
| Transient failure or canceled dispatch | Mark pending and retain same-key last-good OCR, terms and truncation. The next explicit index retries it without force. Undispatched work retains its attempt bit. |
| No raster, low confidence, or no complete tokens after the per-page cap | Terminal no-hit. Keep native punctuation and do not count the page as partial. |
| Limit rejection | Terminal rejected for the key. Count toward partial coverage. Retry on key change or force. |
| Disable | Hide marked OCR at query time before limit, without waiting for a refresh. Use the stored native File status for coverage. |
| Next successful refresh while disabled | Purge OCR fields/results and restore native punctuation from stored page metadata. Keep native rows even if a fresh native pass fails for the same hash. Re-enable starts fresh. Delete removes all File/page state. |

Reserve all native text against the 250,000-code-point document cap, including punctuation that OCR overlays. Keep last-good allocations for other pages. A retry uses only the remaining room plus its own prior allocation, so a late retry of an early page cannot displace later hits. Bound both text forms, use token-safe clipping on the complete token stream, and retain exact digests from `documentTokenContent` across cache merges. Mark clipped hits truncated. If document budget removes all complete tokens from an otherwise token-bearing OCR result, record `output_limit`. It becomes due again on force or key change. Page-cap tokenless output is terminal no-hit.

With OCR enabled, `pdf_ocr_partial` means any unattempted, pending or rejected work, including unknown pages after native failure. Search counts a PDF once in `skipped_documents` when partial, on an older/missing OCR revision awaiting backfill, or if it has no visible searchable page. Exclude known terminal native rejections from the backfill rule and count them using legacy skip. With OCR off, use legacy native skip coverage for PDFs. Count visible truncated resources before the result limit. Pass through `ocr:true` from the PDF marker in `formatDocumentHit`. Apply switch/revision filters to hit and truncation queries before limits. Keep document-only exclusions in embeddings, code search, snippets and `loadProjectGraph`. Strip all added PDF fields in `export_graph` and `import_graph`, including on input that lacks a document-only marker.

## Operator workflow and response

Keep npm optional dependencies enabled. Locally run `npm install --no-save --ignore-scripts tesseract.js@7.0.0 tesseract.js-core@7.0.0 @tesseract.js-data/eng@1.0.0` (`npm.cmd` in Windows PowerShell), then set `$env:SYNAPTREE_PDF_OCR='1'` in PowerShell or `export SYNAPTREE_PDF_OCR=1` in Linux before starting the server. For containers, build with `docker compose build --build-arg WITH_OCR=1`, set the switch in the service environment and recreate the service. Default is off and independent of image OCR. Use consistent switch and revision settings among servers sharing a graph. Purge before downgrade.

Call `index_repository({"project":"pilot","root_path":"/workspace/pilot"})`, then `search_documents({"project":"pilot","query":"invoice","limit":10})`. The PDF can return these hits.

- `{"file":"invoice.pdf","page":1,"excerpt":"Invoice summary","source_truncated":false}`
- `{"file":"invoice.pdf","page":2,"excerpt":"Invoice total","source_truncated":false,"ocr":true}`

If page 2 is still pending, only page 1 matches and `skipped_documents` is 1 in a project containing only that PDF. Call explicit index again to retry. Set `force:true` to revisit completed pages. Disable the switch and restart/recreate the serving process to hide OCR on the next search, then refresh to purge.

Each `index_repository` response has `pdf_ocr` with nonnegative integer `attempted_pages` and `recognized_pages` for this run (charged dispatches and newly recognized committed pages, respectively, zero when no OCR executes), plus `pending_pages`, `rejected_pages` and `partial_files` from committed coverage over the project (all zero when disabled). Pending counts known unattempted or pending pages. Unknown page counts contribute only to `partial_files`. A retried page with retained text can count as pending. `rejected_by_reason` contains nonzero persisted page counts keyed only by `pixel_limit`, `invalid_geometry`, `canvas_limit`, `png_limit` or `output_limit`, or `{}`. On a detected PDF runtime failure add `pdf_ocr_unavailable: {missing: string[]}` for known missing/unloadable components (allowlisted component names only). Image `ocr_unavailable` keeps its existing shape and can coexist. Timeouts and crashes use retry state, independent of runtime-unavailable reporting.

## Owner decisions

1. Trusted PDFs only for this version. Use a killable child, deadlines and a documented container memory cap. No sandboxed worker or hostile-input claim.
2. Reuse `WITH_OCR=1`. Qualify Windows x64 and Debian Node 22. Claim Node 20 only after separate qualification.
3. OCR only raster-painted pages with zero searchable native tokens. Scans with digital headers are skipped.
4. Pilot caps are 200 candidate pages and five minutes per run. Disable hides OCR hits immediately. The next refresh purges them.

**New decisions for owner review.** None. The deployment cap, native timeout and buffering thresholds above are design defaults subject to acceptance measurements.

## Implementation and acceptance

Each run leaves a verifiable checkpoint for the next run. Run commands from the checkout in PowerShell or Linux. Record command, outcome, test skips and relevant runtime measurements. Required smoke and integration commands fail on missing prerequisites or any skipped required case. Complete the first gate before database or search work.

### 1. Offline scan proof

Change new `src/pdf-ocr.js`, `tests/helpers/pdf-fixture.js`, new `tests/smoke/pdf-ocr.test.js`. Add the bounded single-page renderer and offline recognizer. Embed `tests/fixtures/images/text-light.png` as pixels on physical page 2, with a blank page 1. Assert zero native tokens on page 2 and exact OCR tokens `invoice` and `total` there. Repeat on an 8-page fixture, assert PNGs ≤5 MiB, peak process RSS ≤512 MiB, expected package/binding versions, Node 22, and unchanged isolated working and home cache directories. This gate leaves a working scan-to-text path.

Build prerequisite with `docker build --platform linux/amd64 --build-arg WITH_OCR=1 -t synaptree-b7-ocr .`. Acceptance uses the Debian image and blocks network access:

```sh
docker run --rm --network none --memory 768m --read-only --tmpfs /tmp -v "${PWD}/tests:/app/tests:ro" synaptree-b7-ocr node --test tests/smoke/pdf-ocr.test.js
```

### 2. Preflight and raster policy

Change `src/pdf-extract.js`, `src/pdf-ocr.js`, `tests/helpers/pdf-fixture.js`, `tests/unit/pdf-extract.test.js`, new `tests/unit/pdf-ocr.test.js`. Implement `preflightPdf`, `inspectPdfPage(doc, number)`, and `renderPdfPage(doc, number)`. Fixture pages 1–7 are blank, vector-only, rotated raster, tiled inline raster in a form, stencil mask, searchable hidden text over raster and header over raster. Only 3–5 qualify. At 200 DPI a rotated 72 × 144 pt crop gives a white-backed 400 × 200 PNG. An oversized dictionary raster on a 72 × 72 pt page yields `pixel_limit` even with a tiny viewport. Include a legal soft mask that renders, an oversized stencil paint that rejects, and an injected factory allocation beyond the live cap. Keep native-only invalid, encrypted, oversized and text checks independent of Skia. Raster tests require it. Corrupt decoded raster is retryable, and warning flags reset between pages. Leaves a renderer with explicit outcome mapping.

```sh
node --test tests/unit/pdf-extract.test.js tests/unit/pdf-ocr.test.js
```

### 3. Child supervision

Change new `src/pdf-ocr-worker.js`, new `src/pdf-ocr-process.js`, new `tests/unit/pdf-ocr-process.test.js`. Inject clock/timers, child launcher and RSS sampler into the parent and a recognizer factory into the child handler. The injected clock must produce these outcomes. 30 s before native handoff → retry with no new pages, 60 s before OCR ready → pending, 30 s after page dispatch → preserve prior page and cancel current page, 5 min while queued → full budget on entry, 5 min after admission → cancel and reap, >512 MiB → kill/reap. Check duplicate and malformed frames and a real child exit without handoff. Reap each process in a batch of 16 single-page PDFs and record startup and post-reap parent RSS (growth ≤64 MiB). Leaves a bounded worker API with no graph dependency.

```sh
node --test tests/unit/pdf-ocr-process.test.js
```

### 4. Cache and scheduling rules

Change new `src/pdf-ocr-state.js`, new `tests/unit/pdf-ocr-state.test.js`. Encode the transition table, sorting and merge as pure operations. Check failed force retains page 2 and ordinary retry replaces it. Clip a final token and prove cache merge preserves only complete term digests. Fill the cap with a later page and prove page 1 retry becomes `output_limit` without eviction. Check force reset rules, disable/purge restoration, changed hash, stale revision and two runs of early pre-enumeration failure with untouched later files advancing. Leaves one shared work predicate and deterministic state transitions.

```sh
node --test tests/unit/pdf-ocr-state.test.js
```

### 5. Scoped persistence and fence

Change `src/db.js`, new `tests/unit/pdf-ocr-db.test.js`. Add scoped state/page reads and conditional writer acquisition while preserving existing callers. Under a fake transaction verify scoped reads compare file hash and project, rejected stale/active writers leave readiness unchanged, and successful replacement advances the fence and writes File/pages/edges atomically. Leaves the DB contract ready for refresh wiring.

```sh
node --test tests/unit/pdf-ocr-db.test.js
```

### 6. Disk refresh wiring

Change `src/config.js`, `src/refresh.js`, `src/indexer.js`, new `tests/unit/pdf-ocr-index.test.js`. Use supervised native and OCR passes, mark built PDF Resources after `buildFile`, and emit stats. On a cold run exhaust OCR on an earlier scan and still commit the later mixed PDF's native page. Kill a native child before handoff and verify same-hash pages survive, changed-hash pages disappear and the next file succeeds. Exercise two concurrent projects, one OCR child, search readiness while staging, conflict discard, missing runtime, implicit no-recognition, unchanged no-op, force/retry, purge and delete. Leaves an index populated under existing fences.

```sh
node --test tests/unit/pdf-ocr-index.test.js tests/unit/indexer.test.js tests/unit/pdf-reader.test.js tests/unit/image-index.test.js
```

### 7. Search and transfer

Change `src/tools.js`, `src/document-search.js`, `tests/unit/document-search.test.js`, `tests/unit/document-tools.test.js`, new `tests/integration/pdf-ocr-search.test.js`. In isolated test projects, assert the example hit shapes and native/image compatibility. With a truncated OCR hit ahead of the native hit and limit 1, expect OCR on to return the OCR hit with `truncated_sources:1`, `skipped_documents:0`; off returns native with both counts 0. Stale revision returns native with truncation 0 and skips 1. A scan-only OCR hit hidden before purge adds one legacy skip. Verify exact tokens, tenant isolation, and the `export_graph` and `import_graph` property/edge exclusions with real Neo4j. Leaves a searchable and transferable graph.

Use a disposable Neo4j 5 instance (for example `docker run --rm -d -p 127.0.0.1:17687:7687 -e NEO4J_AUTH=none neo4j:5-community`). Set `SYNAPTREE_TEST_NEO4J_URI` to `bolt://127.0.0.1:17687` using `$env:` in PowerShell or `export` on Linux. Use the existing test username/password/database variables for an authenticated instance.

```sh
node --test tests/unit/document-search.test.js tests/unit/document-tools.test.js tests/integration/pdf-ocr-search.test.js
```

### 8. Release qualification and docs

Change `Dockerfile` (build option comment), `docker-compose.yml`, `README.md`, `tests/smoke/pdf-ocr.test.js`, new `scripts/check-pdf-ocr-release.js`. On Windows x64 with Node 22 and the pinned optional dependencies installed, the release script runs the local scan proof, builds both Debian Node 22 images, and repeats the network-disabled OCR gate. It checks the base image defaults to OCR off with Tesseract absent, and runs native checks in an isolated install with `npm ci --omit=dev --omit=optional --ignore-scripts`. Assert scan tokens and page from run 1, no disk cache, peak RSS ≤512 MiB and image size delta ≤100 MiB using `docker image inspect`. Report exact runtime and binding versions, bundled native notices and measured startup and RSS. Verify the serving container's 1 GiB cap with `docker inspect` and document trusted input scope. Leaves reproducible evidence for both supported targets.

```sh
node scripts/check-pdf-ocr-release.js
```
