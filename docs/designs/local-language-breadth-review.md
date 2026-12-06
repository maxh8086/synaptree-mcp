# Local language breadth EGM review

## Stage 5: Initial Zoom Out

- Major: keep Zig and Objective-C work independently shippable because the optional Dart runtime repair could affect all current grammars.
- Major: use the existing generic Tree-sitter extraction path and add language-specific logic only if a fixture demonstrates a gap.
- Nit: specify the evidence the fixtures cover, including definitions, imports, and receiver or message calls.

## Stage 6: Comprehension

- Major: define registry, language, grammar and extension counts and observable coverage terms.
- Major: pin parser/runtime versions and a compatibility gate for Dart alternatives.
- Nit: count unique programming languages rather than grammars or extensions toward the roughly 40-language comparison.

## Stage 7: Design Critique

- Major: justify the paired languages against actual extraction features and define user goals and minimum coverage outcomes.
- Major: compare concrete alternatives and measured compatibility criteria for Dart.
- Nit: report missing grammars, ABI mismatches and unresolved references distinctly so partial extraction is not described as support.

## Resolution

The brief now defines indexed graph coverage for both languages, starts with the generic extractor and adds special handling only for a proven fixture gap, and gives explicit Dart alternatives and compatibility tests. Zig and Objective-C remain independently shippable if the Dart gate fails. The coverage table counts unique programming languages and separates grammar availability from tested features. The owner approved the combined scope before implementation work.

## Review scope

All reviewers saw the combined Zig, Objective-C, and Dart proposal. Their reports used `synaptree-mcp-host` indexed at `4b1e690`. The review did not inspect deferred implementation items.

[Reviewed design](local-language-breadth-brief.md)
