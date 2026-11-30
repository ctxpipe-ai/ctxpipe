---
"@ctxpipe/aws-cdk": patch
---

fix: Workspace chat and ingestion work with `modelProvider` kind `bedrock`. The backend sends each model call of the chat sandbox to the Chat Completions API of Bedrock and signs it with the task role, so the tools and tool calls of a turn stay and the sandbox holds no AWS credential. Each tier must be an OpenAI model that this API serves, for example `openai.gpt-oss-120b-1:0`.
