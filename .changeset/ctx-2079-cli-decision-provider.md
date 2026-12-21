---
"ctxpipe": minor
---

improvement!: **AWS:** `ctxpipe aws init` takes the decision model of the knowledge plane, with no default provider: `--decision-provider` (`openai`, `gemini` or `openrouter`, required), and the optional `--decision-model`, `--decision-base-url` and `--decision-key-secret` (the key source: an existing Secrets Manager secret). It writes them to `ctxpipe.aws.json`. By default, the app calculates the key secret from the provider and the endpoint at each synth, so the key of one endpoint never goes to another. `ctxpipe aws deploy` makes that secret from `DECISION_MODEL_API_KEY` (it was `OPENROUTER_API_KEY`). `ctxpipe aws doctor` no longer sends the key to OpenRouter: it checks only that the secret holds one plain key. To move an app folder of an earlier `init`, run `ctxpipe aws init` again with `--decision-provider`.
