# Local language breadth

The README describes cross-file linking as a partial local approximation without a live language server. Synaptree currently has 29 registered extractor entries and 54 file extensions. Twenty entries use a Tree-sitter grammar. On the installed runtime, 19 grammars loaded. Dart requires ABI 15 while the runtime accepts ABI 13–14. Counts include TypeScript and TSX separately, plus markup and styles. File extension, grammar loading, and tested code-graph coverage measure different things.

In this brief, a language is one named programming language in Synaptree's registry. A grammar is the parser used for a language, while extensions route source files to a registry entry. An extractor entry combines that routing with Tree-sitter queries or a specialized fallback. Resource extractors retain indexed configuration or document content. Pattern extractors recognize limited forms from text. Tree-sitter parses syntax trees that Synaptree then examines. The parser ABI version identifies the grammar interface supported by the installed parser runtime.

A language fixture counts as graph coverage only when normal indexing recognizes its extension, loads the configured grammar, persists expected named nodes with exact source lines, and stores imports or caller/reference edges with the correct source call line. A resolved call must match the expected endpoint and direction. An unresolved target must remain a located reference or be absent. This measures Synaptree's local linker, which does not provide full language-server resolution.

The available inventory establishes grammar capability, not user-repository demand. Treat Zig and Objective-C as representative technical cases for now. Use the indexed language inventory and actual repository file counts to choose future additions rather than claiming these two lead in usage.

## Goals and boundaries

- Goal: add tested local graph support for Zig and Objective-C through the shared extractor, and deliver a measured registry coverage table.
- Goal: record whether Dart can be enabled safely through a pinned compatible grammar. This phase does not promise the roughly 40-language breadth target.
- Non-goal: provide language-server accuracy, trusted call edges for syntax the linker cannot resolve, or enable every grammar in the package without coverage fixtures.

## Proposed scope

- Publish a coverage table for the current registry. For each programming-language entry, report grammar loading, nodes, imports, references, and source ranges as separate results. The registry-wide table does not claim that each language passes every feature check. Report resource and document formats separately. A parser probe alone does not count as extractor coverage.
- Add Zig and Objective-C as representative grammar-configuration cases for the shared Tree-sitter extractor. The current small probe shows Zig `@import` and nested calls, plus Objective-C `#import`, message sends and method implementations. It does not show that these languages are more common in user repositories than other gaps. Use them to test current extraction mappings, then use the coverage table and repository demand to prioritize later additions. Prefer small configuration changes over new extraction code. Add custom logic only when a fixture demonstrates a syntax gap.
- Record Dart as a separately gated option in the design review. Prefer a separately packaged, compatible grammar over a shared runtime upgrade. Consider a shared upgrade only with evidence that all existing grammar outcomes remain unchanged. If neither option passes, document Dart as unavailable by default and leave it out of this implementation.

For Zig and Objective-C, success requires indexed fixtures that cover named top-level definitions, nested methods, module imports, receiver or message calls, source ranges, and caller/reference rows with expected endpoint, direction, and call-site line. The coverage inventory labels grammar load failure, parse failure, unsupported declarations, resolved edges, and unresolved references separately. A passing parser-only sample is insufficient.

The indexed fixtures must separately assert grammar loading, parsing, extracted nodes, import references, linked caller/reference edges and persisted source lines. An unresolved or ambiguous target is reported separately and does not count as a resolved call.

## Alternatives and trade-offs

- For Zig and Objective-C, configure the existing generic `extractTree` mappings first. The current path already shares declaration, import, call/reference and line-range handling. Add bespoke extraction only when a fixture demonstrates a syntax gap.
- Enabling every grammar shipped in `tree-sitter-wasms` could add registry entries quickly but would not establish graph support. Report breadth as unique programming-language entries. Count grammar loads and fixture coverage separately. The roughly 40-language target applies to registered programming languages, not extensions or grammar files.
- Dart choices are keeping it unavailable by default, supplying a separately pinned grammar compatible with the installed runtime, or upgrading the shared runtime and grammar package together. Keep-it-unavailable preserves current parser behavior but leaves a registered language unusable. A separate grammar needs a reproducible build. A shared upgrade can affect every grammar. Require exact dependency versions, identical pass/fail outcomes and representative root/declaration node types for each existing working grammar, plus an indexed Dart fixture covering declarations, imports and source lines. Keep Zig and Objective-C independently shippable if this compatibility gate fails.
- The intended need is a broader local code map without requiring a separate language server. The roughly 40-language comparison is an aspirational breadth target, not a deliverable or quality claim for this phase. Report unique programming-language count alongside tested syntax coverage and unresolved references.

## Risks and mitigations

- The local linker does not provide language-server accuracy. Keep ambiguous calls as references and trust only relationships supported by the current linker policy.
- A parser may load while the shared extractor misses syntax. Count only indexed fixture results as coverage and report each extraction stage separately.
- A shared parser upgrade can change other languages. Require the recorded compatibility fixture before considering Dart, and keep Zig and Objective-C independently shippable.

## Detailed Implementation Plan

1. The assigned implementation agent implements Zig and Objective-C through the shared extractor in one feature branch. Evaluate a compatible Dart grammar as a separate gate. Keep the two language additions independently shippable if Dart cannot meet it.
2. Add normal indexing fixtures for named definitions, nested methods, imports and message or receiver calls. Verify grammar loading, parsing, extracted nodes, linked edges and persisted source lines as separate assertions. Preserve ambiguous or missing references as such.
3. Run `npm.cmd test`. If a Dart option remains viable, compare exact pinned versions against every existing working grammar using the same smoke fixtures before and after the candidate. Record versions, inventory counts, per-language outcomes and test results before updating the changelog and raising a PR.

## Baseline evidence

- Main and index SHA match at `4b1e690` under the Windows `synaptree-mcp-host` key. The merged `ask_flow` item is recorded in the [implementation loop](implementation-loop.md).
- A runtime probe loaded each of the 20 registered grammar entries through `parserFor`. It loaded 19 and reported an ABI mismatch for Dart. It also parsed small Zig, Objective-C, and Elixir programs with existing bundled grammars. Registry entries and raw parse trees do not establish end-to-end extractor coverage.
- Dart alternatives gate: baseline versions are `tree-sitter-wasms@0.1.13` and `web-tree-sitter@0.22.6`. Pin candidate versions and grammar source. Run one valid fixture through each of the 19 grammars that currently load and require unchanged load and parse status plus root and representative declaration node types. Then require Dart to load and pass its indexed declaration, import/reference and source-line fixture. Reject an unpinned or irreproducible artifact and unexplained regressions. Zig and Objective-C stay independently shippable.
