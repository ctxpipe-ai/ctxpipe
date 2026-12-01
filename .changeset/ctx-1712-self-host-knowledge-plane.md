---
"@ctxpipe/aws-cdk": minor
---

feature: The new knowledge store (ClickHouse) is on for each organization. No setting turns it on or off: the `knowledge_plane` organization setting is removed. After the deploy, the worker indexes each Workspace in ClickHouse, and chat and MCP read the knowledge of each Workspace from it. Until the first index of a Workspace is complete, its knowledge tools give `workspace_not_ready`. On our hosted service, the first index of a Workspace took about 3 minutes at the median. For a large Workspace, it took up to about 30 minutes. The chat composer of each organization now shows the base branch picker.

The index and the searches send Workspace text, images and questions to three models: an embedding model, an image model, and a decision model. With OpenRouter model settings, the decision model is Jev, and each OpenRouter call uses zero data retention. With Bedrock, or with an OpenAI-compatible API that is not on OpenRouter, set `decisionModel`. See [Knowledge plane](https://docs.ctxpipe.ai/docs/self-hosting/knowledge-plane) for the models of each provider.

Docker Compose: the new one-shot service `clickhouse-secrets` generates the three ClickHouse passwords at the first start. You do not have to set them. A password that you set in `.env` replaces the generated one.

Upgrade: follow [Upgrading from 3.2.0](https://docs.ctxpipe.ai/docs/self-hosting/upgrade-from-3-2).
