---
"@ctxpipe/aws-cdk": minor
---

feature!: **Bedrock:** Workspace chat, ingestion and the knowledge plane work with `modelProvider` kind `bedrock`. The backend signs each model call with the task role, so a sandbox holds no AWS credential. Each model is now optional, and the defaults are models that a new AWS account can call. The chat tiers use `openai.gpt-oss-120b-1:0`. In a US or EU Region, the embedding model is Cohere Embed v4, and the image model is Amazon Nova 2 Lite. Both go through the inference profile of the geography. Through such a profile, Bedrock can process the text in another Region of the same geography. In another Region, the knowledge plane embeds with Titan Text Embeddings V2 in the Region. The embedding calls keep to the quota of the account. Each chat tier must be an OpenAI model that the Bedrock Chat Completions API serves. Enable the default models in the Amazon Bedrock console before the deploy.
