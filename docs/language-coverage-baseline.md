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
| Dart | `.dart` | Tree-sitter (vendored pin) | Pass, ABI 14 from `grammars/tree-sitter-dart.wasm` | `indexer.test.js` | `indexer.test.js` | `indexer.test.js` | `indexer.test.js` |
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
- Dart compatibility probes found that `tree-sitter-wasms@0.1.12` has no Dart wasm and `tree-sitter-dart@1.0.0` is a native NAN package. Dart is now enabled through the vendored pin below; the shared runtime is unchanged.

## Dart grammar gate

Runtime: `web-tree-sitter@0.22.6`, which accepts grammar ABI 13 through 14. Each candidate was packed from npm outside the repo and loaded with the runtime's `Language.load`.

| Source | Version | Dart wasm in package | Result |
| --- | --- | --- | --- |
| `tree-sitter-wasms` | 0.1.0–0.1.12 | None | No Dart grammar |
| `tree-sitter-wasms` | 0.1.13 (bundled) | `out/tree-sitter-dart.wasm` | ABI 15, rejected |
| `@vscode/tree-sitter-wasm` | 0.3.1 | None | No Dart grammar |
| `@kreuzberg/tree-sitter-language-pack` | 1.10.9 | None | No Dart grammar |
| `@plurnk/plurnk-mimetypes-grammar-dart` | 2.0.0 (MIT) | `dart.wasm` | ABI 15, rejected |
| `@willbooster/tree-sitter-dart` | 24.0.0 (MIT) | `tree-sitter-dart.wasm` | Invalid language header, rejected |
| `tree-sitter-dart-orchard` | 0.7.1 (MIT) | `tree-sitter_dart_orchard.wasm` | ABI 14, loads and parses |
| `ast-grep-tree-sitter-dart`, `@vokturz/tree-sitter-dart`, `@driftlog/tree-sitter-dart`, `@sengac/tree-sitter-dart`, `@ast-grep/lang-dart` | latest | None | No wasm in package |

Selected: `tree-sitter-dart-orchard@0.7.1`, file `grammars/tree-sitter-dart.wasm` (copied from the package as `tree-sitter-dart_orchard.wasm`), sha256 `f6d499af964c3bafdc5897f0dcd50e8e4d7daab06bb9b511dc9436adaac46d05`. Licence: MIT, copyright UserNobody14 and others, text in `grammars/LICENSE-tree-sitter-dart.txt`. The wasm is not rebuilt in this repo. `parserFor` prefers `SYNAPTREE_GRAMMARS_DIR`, then `grammars/`, then the bundled set, so the pin affects only Dart.

Node names used by the extractor match this grammar: `class_definition`, `enum_declaration`, `mixin_declaration`, `method_declaration`, `function_declaration`, `import_or_export`, `method_invocation`. Method and function definitions use the declaration node so that calls in the body attach to them.

Smoke check before and after the change: 80 extraction results from `tests/` fixtures (JS, Python, Go, Zig, Objective-C and others) are byte-identical in their extracted output. Only `tests/unit/indexer.test.js` differs because it was edited. Grammar loads: 21 of 22 before (Dart failed), 22 of 22 after.

Known limits: abstract methods without a body, getters and setters, and constructors are not indexed as symbols. Imports are linked only for relative `./` paths, which matches the shared linker policy.
