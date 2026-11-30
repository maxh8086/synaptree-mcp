# Language coverage baseline

Inventory captured from `src/langs.js` and the installed Tree-sitter runtime on the language-breadth branch. A grammar load means `parserFor` returned a parser. It does not by itself establish symbol or relationship coverage.

| Registry entry | Extensions | Extraction mode | Grammar load | Nodes | Imports | References | Source ranges |
| --- | --- | --- | --- | --- | --- | --- | --- |
| JavaScript | `.js`, `.mjs`, `.cjs`, `.jsx` | Tree-sitter | Pass | Existing fixtures | Existing fixtures | Existing fixtures | Existing fixtures |
| TypeScript | `.ts`, `.mts`, `.cts` | Tree-sitter | Pass | Shared JS/TS tests | Shared JS/TS tests | Shared JS/TS tests | Shared JS/TS tests |
| TSX | `.tsx` | Tree-sitter | Pass | Existing fixture | N/A | N/A | Existing fixture |
| Python | `.py`, `.pyi` | Tree-sitter | Pass | Existing fixtures | Existing fixtures | Existing fixtures | Existing fixtures |
| Go | `.go` | Tree-sitter | Pass | Existing fixtures | Existing fixtures | Existing fixtures | Existing fixtures |
| Java | `.java` | Tree-sitter | Pass | Existing fixtures | Existing fixtures | Existing fixtures | Existing fixtures |
| C# | `.cs` | Tree-sitter | Pass | Existing fixtures | Existing fixtures | Existing fixtures | Existing fixtures |
| C | `.c`, `.h` | Tree-sitter | Pass | Existing fixtures | Existing fixtures | Existing fixtures | Existing fixtures |
| C++ | `.cpp`, `.cc`, `.cxx`, `.hpp`, `.hh`, `.hxx` | Tree-sitter | Pass | Existing fixtures | Existing fixtures | Existing fixtures | Existing fixtures |
| Rust | `.rs` | Tree-sitter | Pass | Existing fixtures | Existing fixtures | Existing fixtures | Existing fixtures |
| PHP | `.php` | Tree-sitter | Pass | Existing fixtures | Existing fixtures | Existing fixtures | Existing fixtures |
| Ruby | `.rb` | Tree-sitter | Pass | Existing fixtures | Existing fixtures | Existing fixtures | Existing fixtures |
| Kotlin | `.kt`, `.kts` | Tree-sitter | Pass | Existing fixtures | Existing fixtures | Existing fixtures | Existing fixtures |
| Swift | `.swift` | Tree-sitter | Pass | Existing fixtures | Existing fixtures | Existing fixtures | Existing fixtures |
| Scala | `.scala`, `.sc` | Tree-sitter | Pass | Existing fixtures | Existing fixtures | Existing fixtures | Existing fixtures |
| Dart | `.dart` | Tree-sitter | Fail, ABI 15 exceeds runtime 13–14 | Not verified | Not verified | Not verified | Not verified |
| Zig | `.zig` | Tree-sitter | Pass | `indexer.test.js` | `indexer.test.js` | `indexer.test.js` | `indexer.test.js` |
| Objective-C | `.m`, `.mm` | Tree-sitter | Pass | `indexer.test.js` | `indexer.test.js` | `indexer.test.js` | `indexer.test.js` |
| Lua | `.lua` | Tree-sitter | Pass | Existing fixture | N/A | Existing fixtures | Existing fixture |
| Bash | `.sh`, `.bash`, `.zsh` | Tree-sitter with pattern fallback | Pass | Existing fixtures | N/A | Existing fixtures | Existing fixtures |
| HTML | `.html`, `.htm` | Tree-sitter | Pass | Existing fixtures | N/A | N/A | Existing fixtures |
| CSS | `.css`, `.scss` | Tree-sitter | Pass | Existing fixtures | N/A | N/A | Existing fixtures |
| JSON | `.json` | Resource | N/A | Resource handling | N/A | N/A | N/A |
| YAML | `.yaml`, `.yml` | Resource | N/A | Resource handling | N/A | N/A | N/A |
| TOML | `.toml` | Resource | N/A | Resource handling | N/A | N/A | N/A |
| SQL | `.sql` | Pattern | N/A | Existing fixture | N/A | N/A | Existing fixture |
| GraphQL | `.graphql`, `.gql` | Pattern | N/A | Existing fixture | N/A | N/A | Existing fixture |
| Protocol Buffers | `.proto` | Pattern | N/A | Existing fixture | N/A | N/A | Existing fixture |
| R | `.r`, `.R` | Pattern | N/A | Existing fixture | N/A | N/A | Existing fixture |
| Terraform | `.tf`, `.tfvars`, `.hcl`, `.tofu` | Pattern | N/A | Existing fixtures | Existing fixtures | Existing fixtures | Existing fixtures |
| Markdown | `.md`, `.markdown` | Document | N/A | Document spans | Links | N/A | Heading locations |

The branch currently registers 31 entries and 57 extensions, including Zig and Objective-C. Registry and grammar counts measure availability only. The new-language fixtures in `tests/unit/indexer.test.js` exercise the normal indexing path. Entries marked “existing fixtures” have established project tests, but the original suite does not provide a uniform measured feature score across every entry.

## Baseline evidence

- Package versions: `tree-sitter-wasms@0.1.13`, `web-tree-sitter@0.22.6`.
- `parserFor` loaded all Tree-sitter grammars except Dart.
- Small parser probes found Zig functions, imports and nested calls, and Objective-C imports, method implementations and message sends. These probes informed the feature fixtures but are not counted as end-to-end coverage.
- Dart compatibility probes found that `tree-sitter-wasms@0.1.12` has no Dart wasm and `tree-sitter-dart@1.0.0` is a native NAN package. No compatible pinned Dart wasm candidate was identified. Dart remains deferred without changing the shared runtime.
