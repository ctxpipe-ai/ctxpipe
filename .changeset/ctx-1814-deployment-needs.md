---
"@ctxpipe/aws-cdk": major
---

feature!: The new `deploymentNeeds(props, { region, hostedZoneName })` function gives the facts of this release for a set of props, with no AWS call: the models that the stack calls, the Aurora PostgreSQL version, the CDK bootstrap version, the Service Quotas that the size needs, the SES sender, and the monthly cost of the size.

On Bedrock, each model is now optional. The defaults are models that a new AWS account can call:

- Chat tiers: `openai.gpt-oss-120b-1:0`.
- Embedding model of the model proxy: `us.cohere.embed-v4:0` or `eu.cohere.embed-v4:0` in a US or EU region, through the inference profile of the geography. In another region, it is `cohere.embed-v4:0`.
- Image model of the knowledge plane: `us.amazon.nova-2-lite-v1:0` or `eu.amazon.nova-2-lite-v1:0` in a US or EU region. It replaces GPT-6.1 Terra there. In another region, the image model stays GPT-6.1 Terra.

Nova 2 Lite answers through the Converse API of Bedrock.

Action for an existing US or EU Bedrock stack that does not set `models.embedding` or `models.vision`: enable the new models in the Amazon Bedrock console before the deploy. The new image model rebuilds each Workspace once and reads each image again. The embedding profile can process the text in another region of the same geography. To keep the old models, set `models.embedding: "cohere.embed-v4:0"` and `models.vision: "us.openai.gpt-6.1-terra"` (or `eu.`).
