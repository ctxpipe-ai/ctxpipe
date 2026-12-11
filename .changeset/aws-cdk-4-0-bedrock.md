---
"@ctxpipe/aws-cdk": minor
---

feature!: **Bedrock:** Workspace chat, ingestion and the knowledge plane work with `modelProvider` kind `bedrock`. The backend signs each model call with the task role, so a sandbox holds no AWS credential. Each model is now optional, and the defaults are models that a new AWS account can call: `openai.gpt-oss-120b-1:0` for the chat tiers, and in a US or EU Region, Cohere Embed v4 and Amazon Nova 2 Lite through the inference profile of the geography. Through such a profile, Bedrock can process the text in another Region of the same geography. In another Region, the knowledge plane embeds with Titan Text Embeddings V2 in the Region. The embedding calls keep to the quota of the account. Breaking: each chat tier must be an OpenAI model that the Bedrock Chat Completions API serves, and the default models must be enabled in the Amazon Bedrock console before the deploy.
