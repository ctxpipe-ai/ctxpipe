---
"@ctxpipe/aws-cdk": major
---

fix!: **Models:** No self-host model setting points at OpenRouter by default: `MODEL_PROVIDER` has no default, and `cdk synth` fails with no `modelProvider`. `openai-like` and `azure` need `MODEL_PROVIDER_URL` and `MODEL_FAST_NAME`, while `bedrock` and `openrouter` keep their default tier models (see [Model configuration](https://docs.ctxpipe.ai/docs/self-hosting/models)).
