# HTML graph export (item 12)

* **Author:** Claude (Sonnet 5.5), reviewed by six Goldfish lenses
* **Date:** 2026-12-02

## Overview

Add one export that writes a project's code graph to a single `.html` file. The file holds its data, styles and a small viewer script inline and makes no network requests, so a recipient can open it offline. It is for sharing a read-only view. It is not a backup or restore format, and it cannot be imported. The existing JSON (`export_graph`), SVG, PNG, CSV and Mermaid exports do not change.

## Analysis

The core idea holds: an offline file, a hard size cap, text inserted with `textContent`, and escaped embedded JSON. The review found the first draft too big and under-specified.

1. **"Whole graph" cannot be drawn.** `layoutTrace` in `ui/src/layout.js` copies its `seen` set at every recursive step, so cost grows with the number of paths. It can hang at 2,000 nodes and 5,000 edges. It is also a browser module in `ui/`, so it cannot be inlined. A wide level becomes one tall column. The viewer therefore does not draw the whole graph.
2. **The cap must fire before the data is loaded.** `export_graph` runs unbounded queries over `properties(n)`, which pulls up to 8 KB of source per node into memory first. The export needs count queries before it fetches rows.
3. **"Whole graph" is not the unit.** Most real repositories have more than 2,000 nodes, so a whole-graph export would mostly return a stop message. The unit is a filtered subgraph, narrowed on the server by folder or file and by language before the cap check.
4. **"Safe rendering" is a claim until tests exist.** Hostile names must be tested in every field that reaches the page.
5. **Privacy.** A shared file carries paths and symbol names off the machine. An allowlist of fields is used instead of `export_graph`'s denylist.
6. **A 5 MB string cannot go through MCP inline.** The MCP path stringifies results, and 5 MB is roughly 1.5M tokens in agent context.

## Goals vs. Non-Goals

* **In-Scope Goals:**
  * A new pure module `src/html-export.js` with `buildHtml({project, nodes, edges, caps})` returning a string.
  * A viewer kept as a real file, `src/html-viewer.client.js` (about 300 lines, plain JS and SVG, no React), read with `fs.readFileSync` at build time. Its source must not contain `</script`.
  * Viewer features: a search box, a list grouped by folder and file, and a callers and callees panel for the selected symbol. The panel shows 1 hop only, grouped by edge type, with real `<button>` entries. It draws at most `MAX_DRAWN_EDGES` (default 200) with a "+N more" row. `ambiguous` and `observed` flags are shown (dashed line or label).
  * Server-side filters: `folder` or `file` (repo-relative, `STARTS WITH` on a normalised path, reject `..` and absolute paths), `language`, and `edge_types` (validated with the existing `assertEdge`). Filters AND together. Default edge types are the call-flow edges, and File, Folder and Project nodes are excluded unless requested. A node whose edges are all filtered out stays visible.
  * Shared loader: extract the query from `src/tools.js` (about lines 993-1005) into one helper that keeps tenant and project scoping, the `document_only` filter on both endpoints, and the dangling-edge filter. It adds an explicit field projection and count queries. The existing `export_graph` tests stay green.
  * Cap behaviour: counts are taken after filters and after excluding `document_only`; edges count only when both endpoints survive. Defaults are 2,000 nodes, 5,000 edges and 5,242,880 bytes, measured with `Buffer.byteLength` on the final string. Boundaries are inclusive. Checks run in the order nodes, edges, bytes. Nothing is truncated silently and no partial file is produced. The error is the same on MCP and HTTP: HTTP 413 with `{code:'export_too_large', nodes, edges, bytes, limits}`, and a message that names the narrowing arguments. Callers may lower the limits but never exceed the hard ceiling.
  * Data contract: allowlisted fields only (qualified_name, name, label, file_path, language, start_line, end_line; edge from, to, type, line, ambiguous, observed). No source, summary, signature, docstring, refs, embedding or annotations. The payload carries a version string (`synaptree-html/1`), the project name and the index identity. The page shows a banner saying it is a read-only snapshot that contains file paths and symbol names.
  * Security model: a `<script type="application/json" id="data">` block read with `JSON.parse(textContent)`, plus one separate inline script. In the JSON, escape `<`, `>`, `&`, U+2028, U+2029 and `-->`. Title and filename are HTML-escaped separately. SVG is built with `createElementNS`; ids are index numbers; no `href` is built from data; lookups use `Map` so `__proto__` cannot pollute. A CSP meta tag comes first in `<head>` with `default-src 'none'`, a script hash, `img-src data:`, `base-uri 'none'` and `form-action 'none'`. The real defence is escaping and `textContent`; the CSP is a second layer and the docs do not claim `frame-ancestors` or sandbox protection.
  * Determinism: nodes sorted by `qualified_name` with a codepoint comparison, edges by `(from, to, type, line)`, a whitelist mapper for field order, no `Date.now()` or random ids. Two runs, and a shuffled-input run, produce identical bytes.
  * Delivery: HTTP route `GET /export/html` under `api` (bearer auth applies), read under `readyRead`. It returns a JSON envelope `{filename, html, stats}`, so `wrap` and the UI's bearer fetch work unchanged. The UI turns the envelope into a Blob download.
  * MCP: no inline HTML. The tool `export_html` is deferred to a follow-up, or returns only `{stats}` plus a pointer to the route. It stays out of `CORE_TOOLS` (`src/mcp.js` is not edited).
  * UI: one button next to the existing exports, labelled as a project export, reusing `download()`, showing the 413 message as flash text.
  * Tests: hostile-name fixtures (see below), cap boundaries at 1999/2000/2001 and 4999/5000/5001 with an injectable limit, determinism, no-network scan, two-project isolation, `document_only` exclusion, strict-arg rejection, core-profile exclusion, and a 2,000-node dense-graph timing test. The viewer runs under `vm.runInNewContext` with a small fake DOM in `tests/fixtures/fake-dom.js` (not a `helpers` directory, which the repo's directory contract bans) that throws on `innerHTML` and `document.write`. No new dependency.
* **Out-of-Scope Non-Goals:** import or restore, note backup, a wiki, live data or network access, editing, the whole-project note graph, authored notes and rationale links in the file, ADRs, in-viewer folder and language filters, any whole-graph layout, changes to `ui/src/layout.js`, and changes to the JSON, SVG, PNG, CSV and Mermaid exports.

Hostile fixtures, applied to node name, qualified_name, file_path, edge type and project name: `</script><script>alert(1)</script>`, `"><img src=x onerror=1>`, `<!--`, `-->`, U+2028, U+2029, `__proto__`, `constructor`, `toString`, `${x}`, a backtick, quotes, `&`, a `javascript:` path, the empty string, a very long name, right-to-left text and NUL. Assertions: exactly one executable script; the data block round-trips through `JSON.parse`; the viewer source contains none of `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, `Function(`, `fetch`, `XMLHttpRequest`, `WebSocket`; no `https?://`, `//`, `url(`, `<link`, `@import`, `<iframe` or `<base` appears except the one SVG namespace string.

## Key Decisions & Staging for Next Steps

Conflicts between lenses, with the default chosen here (change any on request):

* MCP reply: no inline HTML; MCP tool deferred. (Four lenses against inline.)
* Query: shared helper for predicates and scoping, plus an explicit projection.
* Filters: server-side arguments only, plus a viewer search box.
* CSP: script hash (the test checks the hash matches the script bytes).
* Route format: JSON envelope.

Tasks for a Haiku implementer, each test-first with one command:

* T0. Update `docs/designs/design_draft.md` row 151: promote HTML export from "assess" to "build", keep the wiki out, and separate it from the note graph at row 155.
* T1. Extract the shared loader from `src/tools.js`. Run `node --test tests/unit/smoke.test.js tests/unit/tools.test.js tests/unit/document-tools.test.js`.
* T2. `src/html-export.js` pure functions: projection, sort, caps, determinism. Run `node --test tests/unit/html-export.test.js`.
* T3. `buildHtml`: CSP hash, data block, one script, hostile names, no-network scan.
* T4. Viewer pure functions (`applyFilters`, `neighbors`, grouping) in `tests/unit/html-viewer.test.js`. Exact signatures are set in the spec.
* T5. Viewer DOM layer under the fake DOM. T4 and T5 are the riskiest; the spec fixes their signatures and constants.
* T6. The count queries and the 413 error in the loader, with strict-arg, tenant, `document_only` and core-profile tests.
* T7. The HTTP route and its test.
* T8. The UI button. Verify with `npm --prefix ui run build`. The committed `src/ui/dist` is rebuilt only if the repo's rule requires it.
* T9. README tool and route list and CHANGELOG, then `npm test`.

Files to create: `src/html-export.js`, `src/html-viewer.client.js`, `tests/unit/html-export.test.js`, `tests/unit/html-viewer.test.js`, `tests/fixtures/fake-dom.js`. Files to modify: `src/tools.js`, `src/server.js`, `ui/src/App.jsx`, `README.md`, `CHANGELOG.md`, and possibly `ui/src/export.js` and `scripts/build-client.mjs` if a non-JS asset must ship. Do not touch: `ui/src/layout.js`, `src/mcp.js`.

Rollout is additive with no schema or index change. Rollback is removing the route, the button and the new files.

Open checks before T1: confirm whether `language` is a stored node property or derived from the file extension; confirm whether the SEA build and the package `files` list ship a non-JS asset; confirm the route path does not collide with an existing one.
