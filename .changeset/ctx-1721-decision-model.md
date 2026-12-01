---
"@ctxpipe/aws-cdk": minor
---

feature: The knowledge plane calls its decision model through the `decide()` activity of TanStack AI. A self-hosted install can set the decision model with `DECISION_MODEL_PROVIDER` (`openrouter`, `openai` or `gemini`), `DECISION_MODEL_NAME`, `DECISION_MODEL_URL` and `DECISION_MODEL_API_KEY`. With no decision setting, the decision model is Jev on OpenRouter, as before.

The `CtxPipe` construct has a new optional `decisionModel` prop (`provider`, `apiKey`, and optional `model` and `baseUrl`). It keeps the key in its own Secrets Manager secret and gives the decision model settings to the backend and the worker. A Bedrock install must set it, because Bedrock has no decision model.

The knowledge plane calls its embedding model and its image model through the `embed()` and `chat()` activities of TanStack AI. They run on the model provider of the install: OpenRouter (as before), an OpenAI-compatible API (`text-embedding-3-large`, `gpt-6.1-terra`), or Bedrock. On Bedrock in a US or EU region, the defaults are Cohere Embed v4 and Amazon Nova 2 Lite through the inference profile of the geography. In another region, they are Titan Text Embeddings V2 at 1024 dimensions and GPT-6.1 Terra, never through a global profile. The `CtxPipe` construct takes `modelProvider.models.vision` for the image model (`MODEL_VISION_NAME`). With Bedrock or an OpenAI-compatible API, and a decision model of its own, the new knowledge store starts. Azure has no plane models.
