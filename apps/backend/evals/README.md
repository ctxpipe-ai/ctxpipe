# Evals of the backend

- [`knowledge/`](knowledge/README.md): the retrieval evals, with questions that have known answers.
- [`bench/`](bench/README.md): the backend parts of OrgBench.

## A change of a model or an ingestion prompt names its eval result

When a pull request changes a model of the product, the tier or the effort of a model call, a text that tells a model what ingestion writes, or a script of an ingest skill that changes what ingestion writes, its description has one line `Eval:`. The files are examples, not the limit of the rule:

- **Models:** `src/retrieval/services/modelTierSpecs.ts`, `src/retrieval/embeddings/textEmbeddings.ts`, `src/retrieval/jev/decision-model.ts`, `src/retrieval/services/planeModels.ts`, `packages/aws-cdk/src/internal/knowledge-plane-settings.ts`, and the tiers in `src/domain/ingestion/ingestion-plan.ts`.
- **Ingestion:** a `SKILL.md`, a schema, a [version marker](../ingest-skills/versions/README.md) or a script that changes what ingestion writes in `ingest-skills/`, and the prompts in `src/domain/ingestion/ingest-opencode.ts` and `src/domain/ingestion/ingest-shard-ops.ts`.

A change of one of these files always has the line, also when it changes no model, tier, effort or prompt.

Write the line in one of these forms. The text after the comma is necessary.

```text
Eval: pass, corpora-v1 hold-out nDCG@10 0.70 to 0.73 and no guard worse, report in CTX-1234
Eval: fail, <what got worse, and why the change merges>
Eval: no effect, <why no answer and no written file can change>
Eval: not measured, <why, and the issue that measures it, if there is one>
```

Use `pass` only when the change has a measure in this table and meets its limit:

| Change | Measure | Limit of `pass` |
| --- | --- | --- |
| The embedding model or the decision model | A [knowledge eval](knowledge/README.md) against the kept run | The keep rule of [ADR-069](../../../.ai/memory/decisions/ADR-069-knowledge-plane-evals-and-rollout.md) decision 7, with its amendment of 2026-11-25 for a change that an agent can feel |
| The vision model | The [comparison of the vision models](knowledge/README.md#compare-the-vision-models) | Node F1 and edge F1 are not below those of the current model, and there are no more failed readings than with the current model |
| An ingestion prompt, a script of an ingest skill that changes what ingestion writes, or the model, tier or effort of an ingestion step | The new output against the output before the change, for the same sources at the same commits | Each exit criterion in [`ingestion-compare.ts`](../src/domain/ingestion/ingestion-compare.ts) passes, the finished injection scan too, and no revision gap is open. `unknown` is not a pass |

The other uses of a model, for example Workspace chat, have no measure yet: write `not measured`. The script `ingestion-compare` reads the files of the earlier pipeline as the old output. For two versions of the current pipeline, apply its criteria to both outputs, or write `not measured`.
