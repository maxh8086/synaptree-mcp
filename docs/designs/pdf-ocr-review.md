# B7 EGM review · OCR for scanned PDF pages

**Verdict — Changes required before implementation.** Composited PDF.js rendering and a zero-token candidate rule fit the stated scope. The design still needs a native fallback contract, a credible containment boundary, decoder rejection handling, deterministic persisted retry state and progress across files.

Reviewed `docs/designs/pdf-ocr-design.md:1–68` in six fresh-context passes. The findings below combine overlapping observations.

| Lens, in review order | Result |
| --- | --- |
| 1. Design and architecture | Native extraction, worker containment, memory and the graph commit boundary need explicit contracts (B1–B4, S2–S3). |
| 2. Codebase details | The checkout supports the proposed reuse of the parser, recognizer and graph primitives. The current extractor, decoder and token handling require the adaptations in B1, B3 and B4. |
| 3. Zoom-out | Keep English-only, zero-token candidates and composited rasterization. Prove real scan recognition before adding persistence and make retry progress span files (B5, S1). |
| 4. Comprehension | Activation, responses and several force, retry and disable transitions need examples and explicit rules (B1, B4–B5, S4). |
| 5. Implementation readiness | Each of the five runs still requires at least one design decision or a missing acceptance check (S5). |
| 6. Structure | The main sections and predecessor link work. Owner decisions and run handoffs need clearer placement (M1). |

## Blockers

### B1. Native indexing can stop when the OCR budget runs out

`docs/designs/pdf-ocr-design.md:16,30–34,43,46` makes native preflight part of the OCR child’s work and permits pending results before native handoff. Its native-only fallback covers implicit indexing and renderer startup failure. On a cold run, earlier OCR work can exhaust the five-minute budget before a later mixed or native PDF is parsed. The existing PDF branch always calls the native extractor for work it has admitted (`src/indexer.js:283–308`). The current extractor returns a bare `no_text` skip for a scan and destroys the loading task in its cleanup (`src/pdf-extract.js:101–123`). Calling that entry point alone cannot hand a live scan document to the renderer.

**Proposed fix.** Specify an internal preflight that returns validated physical pages, including tokenless pages, with clear ownership of the live PDF.js task. Keep the current public native-only wrapper. Budget native work separately from OCR admission and define what happens when native preflight itself fails or times out, including which same-hash data is retained. Continue native indexing after OCR expires. Keep hostile inputs on a qualified bounded path during fallback. Verify a cold run with an OCR budget exhausted before a later mixed PDF, and a child death before native handoff.

### B2. Filesystem and network isolation lack a deployable boundary

`docs/designs/pdf-ocr-design.md:32–34,58,61,67` requires restricted filesystem and egress for hostile inputs. An environment allowlist, a killable child and omitted repo arguments do not restrict the child’s OS access. The Compose server has a workspace mount, a writable data mount and a Neo4j endpoint (`docker-compose.yml:30–49`). The offline smoke disables networking for the whole test container and does not exercise a serving parent with database access.

**Proposed fix.** Choose and qualify a worker profile with only its required mounts and IPC, no outbound network, and an enforceable memory boundary, or scope initial enablement to trusted inputs. Identify which profile applies on each supported target. For any hostile-input claim, exercise denied filesystem and network access from the worker while the parent can still write to disposable Neo4j. Keep mocked asset-resolution checks as unit tests.

### B3. Raster policy and memory bounds do not match the installed decoder

`docs/designs/pdf-ocr-design.md:18,31,42,49,57` expects a bounded candidate detector and a distinct policy-rejection outcome. PDF.js checks image dictionary width times height before emitting a paint operation. With error recovery it can drop the paint, and in strict mode it throws a generic error (`node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs:35631–35646`, `src/pdf-extract.js:92–99`). A dropped paint can be recorded permanently as ordinary no-text. That check also leaves decoder intermediates outside the injected canvas factory. The same build can replace JPX dimensions with codestream dimensions, construct masks separately, and allocate image buffers directly (`node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs:34502–34527,34600–34624,35073–35085`). The resize hint is conditional on offscreen support, which defaults off in Node (`node_modules/pdfjs-dist/legacy/build/pdf.mjs:16452–16456`, `node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs:34946–34964`).

**Proposed fix.** Specify the actual PDF.js options, which surfaces the factory accounts for, page cleanup and when the PNG byte check runs. Define an observable policy rejection for omitted oversized paints or fail the affected page conservatively. Use OS containment for decoder and encoder memory outside factory-controlled surfaces. Qualify separate fixtures for oversized source rasters, masks and a small output viewport. Verify that a policy rejection contributes to coverage while a genuine blank page follows the no-text rule.

### B4. Stored page state leaves retry and exact-token behavior open

`docs/designs/pdf-ocr-design.md:33,40–49,59–60` leaves one page outcome to represent both retained text and the newest attempt. A failed force on a previously recognized page needs to retain the hit and schedule a retry. There is also no complete rule for a scan-only PDF whose OCR hits are immediately hidden before purge. The current search skip predicate relies on a single File status (`src/tools.js:738–741`). On rebuild, cached visible OCR text alone is insufficient to reconstruct the index. The scorer returns separate display and token text, and the builder hashes the latter, to avoid indexing a clipped final token (`src/image-ocr.js:64–69`, `src/document.js:19–28`, `src/linker.js:161–165`). The scorer accepts nonempty punctuation and the native extractor treats nonwhitespace as text, while search requires letter or number tokens (`src/document.js:5–12`, `src/pdf-extract.js:113–116`).

**Proposed fix.** Define the persisted File and page fields and a transition table for first enable, native-only, unchanged, content change, revision change, force, transient failure, disable and purge. Track last-good page data separately from retry state and specify how each state counts toward coverage. Preserve cached terms, provenance and truncation alongside display text under the same scoped key. Define how the native-only view is restored when OCR replaced punctuation-only native text. Define how a late retry competes with completed pages for the remaining document text budget, and when output-limited pages become eligible again. Apply the cap to both text forms without cutting an indexed token. Specify when tokenless output produces a terminal no-hit. Add tests for failed force followed by normal retry, a clipped-token cache merge, a retried early page after later pages fill the cap, and immediate disable before purge.

### B5. Repeated failures can starve later PDFs

The draft combines stable path order with a page-level retry preference (`docs/designs/pdf-ocr-design.md:32,43,46`). Repeated failures or preflight timeouts on early files can consume each budget before later files are admitted. The current disk walker only sorts images explicitly (`src/indexer.js:395–418`).

**Proposed fix.** Define a repository-wide admission order that puts never-attempted work ahead of repeat failures, including failures before page enumeration. Use stable sorting within those groups or a persisted resume cursor. State how force affects priority and how canceled attempts are charged. Test successive runs where early files repeatedly time out and untouched later files still make progress.

## Should fix

### S1. Qualify a real scan on the deployment runtime before graph work

The Windows Node 24 probe in `docs/designs/pdf-ocr-design.md:24–26` uses a one-pixel PDF (`tests/helpers/pdf-fixture.js:79–85`). Runs 1–4 can finish before the first actual scan-to-text test in run 5 (`docs/designs/pdf-ocr-design.md:57–61`). The shipped image uses Debian Node 22 (`Dockerfile:11`).

**Proposed fix.** Gate persistence and search work on a text-bearing scan in an offline Debian Node 22 image. Assert expected tokens, pinned module and native binding versions, no disk cache and peak RSS on representative multi-page input. Repeat on Windows x64. Treat Node 20 as a separately qualified target with an exact version or minimum patch. The installed PDF.js legacy loader calls `process.getBuiltinModule` (`node_modules/pdfjs-dist/legacy/build/pdf.mjs:11411–11422,11445–11455`).

### S2. Define process-wide worker admission and project availability

`docs/designs/pdf-ocr-design.md:32,43,48` says one OCR child per server and puts OCR work under existing fencing. The current queue is keyed by tenant and repository (`src/indexer.js:131–137,363–364`), so it cannot enforce a server-wide singleton. The existing fence marks the entire project building, and document search checks readiness (`src/indexer.js:183–207`, `src/db.js:82–87,144–159`, `src/tools.js:724–726`). A five-minute OCR run can therefore make existing search unavailable during the build.

**Proposed fix.** Define one process-wide admission rule, when the run clock starts and what waiting callers do. Specify when the graph writer token is acquired. Keep extended OCR work outside the building interval with a fresh scoped state check at commit, or document the accepted read outage and its budget. Test simultaneous projects, queued budget expiry and readiness during OCR.

### S3. Specify worker messages and resource lifetimes

`docs/designs/pdf-ocr-design.md:16,19,32–34,58` requires partial handoff, validation and cleanup without specifying what each side sends, accepts or owns. PDF.js assigns operator inspection a different intent/cache key from rendering, so both passes can incur work and retain cached state (`node_modules/pdfjs-dist/legacy/build/pdf.mjs:16994–17015,17589–17604`). Existing image recognition owns a Tesseract worker session (`src/image-ocr.js:96,191–207`).

**Proposed fix.** Specify byte transport, startup handshake, native handoff, page result and document completion messages, their field bounds and strict ordering. Name the parent clock, RSS source and kill/reap behavior on each supported platform. Choose when PDF.js page and document caches are released and whether the child and recognizer are reused between PDFs. Test real child exit and malformed frames. Measure startup and retained memory over a batch of single-page PDFs.

### S4. Document the operator workflow and response fields

`docs/designs/pdf-ocr-design.md:10,30,38–49` names the switch and PDF hit shape, but leaves the activation and search sequence implicit. It also promises counters and an unavailable-runtime warning without specifying names, types or whether the counts describe this run or persisted coverage. The existing inputs are `index_repository` with `project`, optional `root_path` and optional `force`, and `search_documents` with `project`, `query` and optional `limit` (`src/tools.js:392–401,711–716`). The existing `ocr_unavailable` field describes image OCR (`src/indexer.js:429–437`).

**Proposed fix.** Show local and container activation, then one explicit index and search with a sample native page and a recognized page. State what retry and force do and how disable affects visible results before purge. Freeze names, types and count scopes for PDF OCR stats, including zero values, bounded per-reason tallies and how PDF and image unavailability appear together. Include an example of a PDF with searchable native text and pending OCR.

### S5. Make each implementation run independently verifiable

The current rows have mostly runnable Node test invocations but leave important contracts and pass conditions open (`docs/designs/pdf-ocr-design.md:53–61`). `npm.cmd test` is specific to Windows, and the package test script only runs unit tests (`package.json:15`). The existing integration test skips without `SYNAPTREE_TEST_NEO4J_URI` and uses `SYNAPTREE_TEST_NEO4J_USERNAME`, `SYNAPTREE_TEST_NEO4J_PASSWORD` and optional `SYNAPTREE_TEST_NEO4J_DATABASE` (`tests/integration/document-search.test.js:12–15`). Real image OCR similarly skips without its module setting (`tests/unit/image-ocr-recognition.test.js:8–15`). The current Dockerfile hardcodes Node 22 (`Dockerfile:11`) and the run 5 command covers the OCR-enabled artifact only.

**Proposed fix.** Make the acceptance cases below part of the revised plan. Give PowerShell and Linux equivalents where they differ. Require the opt-in acceptance tests to execute and pass. Record expected test counts or use a wrapper that fails on an unexpected skip.

| Run | Remaining prerequisite for a small coding model |
| --- | --- |
| 1. Preflight and raster | Name the internal interfaces from B1, the PDF.js operator allowlist and the expected candidate page numbers and raster properties of each fixture. Separate tests that require optional Skia from the native-only checks. |
| 2. Worker and limits | Include the test injection interfaces and message and timer transitions from S3. Give each fake-clock case an exact expected outcome, and make the real isolation check a deployment checkpoint from B2. |
| 3. Index lifecycle | Identify the file state fields, scoped DB calls and the marker attachment point. The existing linker handles page IDs and document fields but has no OCR marker mapping (`src/linker.js:145–166`). State which fixture rows must survive or disappear after each B4 transition, and include concurrency and fairness cases. |
| 4. Search and coverage | State exact expected hit fields and counts around switch/revision filtering, including when a hidden OCR hit would otherwise occupy the first result. Name the export/import handlers and verify them explicitly (`src/graph-load.js:11–18`, `src/tools.js:1026–1028,1059–1062`). Include runnable disposable Neo4j setup or identify the required test instance. |
| 5. Deployment | Supply commands for each qualified runtime, the base image with OCR off, and native extraction with optional packages omitted. Specify the exact scan token/page, cache assertion, RSS and image-size gates, and how the selected deployment isolation is verified. Move the first real recognition gate forward as in S1. |

## Minor

### M1. Make owner decisions and phase checkpoints easy to find

`docs/designs/pdf-ocr-design.md:3–4,14–26,51–68` has a clear title, a working predecessor link and recognizable feature and implementation sections. The rendering alternatives share a heading with the page algorithm. The owner decisions follow a dense implementation table, even though the runs depend on those decisions. The linked predecessor records its approval and excludes scanned PDFs (`docs/designs/image-ocr-brief.md:5,16–17`).

**Proposed fix.** Put the rendering alternatives under their own heading and link the draft status to the owner decisions. Place those decisions before the implementation boundary. Keep the run index short and use one subsection per run for exact file changes, case-to-expected-result checks and a command block. Record the stable state that each run leaves for the next run.

## Verification against the checkout

- **Native paths and limits.** The bounded reader and disk PDF branch use the existing byte limit and file hash. The native parser streams page text, retains physical page numbers, rejects encrypted and over-limit documents, and uses local CMaps and standard fonts. The document tokenizer matches Unicode letters and numbers. An explicit index sets the existing flag and the refresh passes it to image OCR. (`src/indexer.js:32–67,395–402`, `src/pdf-extract.js:8–29,46–76,81–123`, `src/document.js:3–12`, `src/tools.js:392–396,857–868`, `src/refresh.js:17–31`)
- **Renderer and OCR packages.** The installed PDF.js is 4.10.38, Apache-2.0, with canvas declared optional under `^0.1.65`. The lock resolves canvas and the Linux x64 GNU binding to 0.1.100. The installed canvas and Windows x64 MSVC binding are 0.1.100 and claim MIT in their manifests. The canvas README states the glibc 2.18 floor. The installed Tesseract wrapper and core are 7.0.0, Apache-2.0, and the English data package is 1.0.0, MIT. The image adapter passes local core and language paths and disables disk caching. Manifest licenses establish package declarations. Bundled native notices and actual Linux loading remain release evidence to collect. (`node_modules/pdfjs-dist/package.json:3,14–17`, `node_modules/@napi-rs/canvas/package.json:3,13,164`, `node_modules/@napi-rs/canvas-win32-x64-msvc/package.json:3,29`, `node_modules/@napi-rs/canvas/README.md:38–40`, `package-lock.json:1321–1345,1500–1504`, `node_modules/tesseract.js/package.json:3,33`, `node_modules/tesseract.js-core/package.json:3,56`, `node_modules/@tesseract.js-data/eng/package.json:3,8`, `src/image-ocr.js:191–207`, `node_modules/tesseract.js/src/worker-script/index.js:103–110,127–151,176–179`)
- **Graph and search.** PDF page IDs derive from the document root and physical page. Indexed terms are hashed and project/tenant scoped. File replacement checks the writer token and replaces nodes and edges in one transaction. Existing search treats PDF hits as page results and images as OCR results. Document-only nodes are excluded from embedding input, code search, snippets and graph export/import. The configured Docker image uses Debian Node 22 and installs the pinned OCR packages only with `WITH_OCR=1`. (`src/linker.js:145–166`, `src/document.js:11–17`, `src/db.js:19–24,74,165–185`, `src/document-search.js:43–58`, `src/indexer.js:356–358`, `src/tools.js:698–702,730–741,772,1026–1028,1059–1062`, `src/graph-load.js:11–18`, `Dockerfile:11,23–35`)
- **Executed on Windows x64, Node 24.19.0.** The codebase reviewer reproduced the in-memory fixture probe at scale 1 with a 612 × 792 viewport, one painted raster, zero text items and a 3,689-byte PNG. The native result was `no_text`. The existing native PDF suite passed all five tests. The existing real image OCR fixture passed with `SYNAPTREE_TEST_OCR_MODULES` set to the local `node_modules` and asserted “Connection refused” and “Invoice total.” This verifies the image recognizer and the PDF pixel probe individually. B7’s real PDF scan-to-search path, Neo4j integration, Linux and Node 20/22 PDF rendering, and deployment isolation remain unqualified. (`tests/helpers/pdf-fixture.js:79–85`, `tests/unit/pdf-extract.test.js:19–30,39–55`, `tests/unit/image-ocr-recognition.test.js:13–25`)
