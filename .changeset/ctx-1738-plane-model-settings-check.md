---
"@ctxpipe/aws-cdk": minor
---

feature!: **Models:** The knowledge plane has a decision model setting. On AWS CDK, `decisionModel` takes a `provider` (`openai` or an OpenAI-compatible server, `gemini`, or `openrouter`), an `apiKey`, and an optional `model` and `baseUrl`. On Docker Compose, the settings are `DECISION_MODEL_PROVIDER`, `DECISION_MODEL_NAME`, `DECISION_MODEL_URL` and `DECISION_MODEL_API_KEY`. `cdk synth` fails when the model settings cannot serve the knowledge plane, and names the props to change. Breaking: each install must set `decisionModel`, with one exception: an `openai-like` provider whose `baseUrl` is on OpenRouter has a default decision model through that provider. With that default, a `MODEL_PROVIDER_ALLOWLIST` must hold `typesafe`; else the worker keeps the knowledge plane off and logs an error.
