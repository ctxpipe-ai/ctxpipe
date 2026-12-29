# Evals of the backend

- [`knowledge/`](knowledge/README.md): the retrieval evals, with questions that have known answers.
- [`bench/`](bench/README.md): the backend parts of OrgBench.

## A change of a model or an ingestion prompt names its eval result

The description of a pull request has one line `Eval:` when it changes one of these files:

- a file that names the models: `src/retrieval/services/modelTierSpecs.ts`, `src/retrieval/embeddings/textEmbeddings.ts`, `src/retrieval/jev/decision-model.ts`, or `packages/aws-cdk/src/internal/knowledge-plane-settings.ts`;
- an ingestion prompt: a `SKILL.md` or a schema in `ingest-skills/`;
- a [version marker](../ingest-skills/versions/README.md), because it says that ingestion writes other knowledge.

Write the line in one of these forms. The text after the comma is necessary.

```text
Eval: pass, corpora-1 hold-out nDCG@10 0.70 to 0.73 and no guard worse, report in CTX-1234
Eval: fail, <what got worse, and why the change merges>
Eval: no effect, <why no answer and no written file can change>
Eval: not measured, <why, and the issue that measures it>
```

`pass` has a threshold:

| Change | Measure | Threshold |
| --- | --- | --- |
| An embedding model, the decision model, or the vision model | A [knowledge eval](knowledge/README.md) against the kept run. For the vision model, the [comparison of the vision models](knowledge/README.md#compare-the-vision-models) | The hold-out set improves or stays the same, and no guard gets worse ([ADR-069](../../../.ai/memory/decisions/ADR-069-knowledge-plane-evals-and-rollout.md) decision 7) |
| An ingestion prompt, or the model of an ingestion step | The changed skills on the frozen sources of the eval corpora, before and after the change | The new output has at least 90% of the units and of the claims of the old output, and the validator rejects less than 5% of the ops. A unit or a claim that the change removes on purpose does not count: name it |

A replacement of a model for another reason, for example its provider, can keep the hold-out set the same. A change that tunes the retrieval must improve it.
