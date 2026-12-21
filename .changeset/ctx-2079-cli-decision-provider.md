---
"ctxpipe": minor
---

feature: **AWS:** `ctxpipe aws init` takes the decision model of the knowledge plane: `--decision-provider` (`openai`, `gemini` or `openrouter`, required, with no default), and the optional `--decision-model` and `--decision-base-url`. It writes them to `ctxpipe.aws.json`. `ctxpipe aws deploy` makes the secret of the decision-model key from `DECISION_MODEL_API_KEY`.
