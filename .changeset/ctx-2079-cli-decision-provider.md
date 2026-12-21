---
"ctxpipe": minor
---

improvement!: **AWS:** `ctxpipe aws init` takes the decision model of the knowledge plane, with no default provider: `--decision-provider` (`openai`, `gemini` or `openrouter`, required), and the optional `--decision-model`, `--decision-base-url` and `--decision-key-secret` (the key source: an existing Secrets Manager secret). It writes them to `ctxpipe.aws.json`. By default, the key is in a secret whose name holds the provider and the endpoint, so the key of one endpoint never goes to another. `ctxpipe aws deploy` makes that secret from `DECISION_MODEL_API_KEY` (it was `OPENROUTER_API_KEY`). To move an app folder of an earlier `init`, run `ctxpipe aws init` again with `--decision-provider`.
