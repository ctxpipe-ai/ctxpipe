---
"@ctxpipe/aws-cdk": major
---

fix!: **Models:** No self-host model setting points at OpenRouter by default. `MODEL_PROVIDER` has no default. `openai-like` and `azure` need `MODEL_PROVIDER_URL` and `MODEL_FAST_NAME`; `bedrock` and `openrouter` keep their default tier models. The decision model is Jev only when the model settings choose OpenRouter and set no decision model; each other install sets `DECISION_MODEL_PROVIDER` and `DECISION_MODEL_API_KEY` (AWS CDK: `decisionModel`). The worker logs the problem `no-provider` or `no-decision-model` (it was `no-decision-key`), and `cdk synth` fails with no `modelProvider` (see [Model configuration](https://docs.ctxpipe.ai/docs/self-hosting/models)).
