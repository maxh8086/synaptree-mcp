# Edge provenance CPU evaluation

This note records a small, local CPU-only comparison of model-assisted labels against seven synthetic edge examples. The deterministic linker classifier remains the production behavior.

## Results

| Model and prompt | Correct labels | Reported elapsed time | Observation |
| --- | ---: | ---: | --- |
| `llama3.2:1b`, refined prompt | 1/7 | 1.7 s | An initial malformed echo returned 0/7 in 5.6 s. |
| `qwen2.5:1.5b` | 5/7 | 2.94 s | Two of seven labels were incorrect. |
| `ts-granite3-3-2b-65536:latest` | 6/7 | 6.58 s | The miss was the precedence of `ambiguous` over `inferred`. |

These are single, uncontrolled calls. They are not cold-start or warm-start benchmarks, and the seven synthetic examples are not representative of repository call edges. The results do not establish accuracy, repeatability, or acceptable indexing cost on real code. The latency values are observations from these calls, not a throughput estimate.

## Production decision

Production labeling remains deterministic. A model reviewer is not included in indexing or traversal. Reconsider offline model review only after a larger, manually labeled set of real unresolved edges demonstrates a repeatable accuracy improvement and acceptable review cost. Any future review must keep its suggestions separate from deterministic provenance and call trust.
