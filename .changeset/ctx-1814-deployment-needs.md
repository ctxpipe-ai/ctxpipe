---
"@ctxpipe/aws-cdk": minor
---

feature: The new `deploymentNeeds(props, { region, hostedZoneName })` function gives the facts of this release for a set of props, with no AWS call: the models that the stack calls, the Aurora PostgreSQL version, the CDK bootstrap version, the Service Quotas that the size needs, the SES sender, and the monthly cost of the size. `ctxpipe aws doctor` uses it.

On Bedrock, each model is now optional, and the defaults are models that a new AWS account can call: the chat tiers `openai.gpt-oss-120b-1:0`, the embedding model Cohere Embed v4 through the inference profile of the geography in a US or EU region (`us.cohere.embed-v4:0`, `eu.cohere.embed-v4:0`; else `cohere.embed-v4:0`), and the image model Amazon Nova 2 Lite through that profile (`us.amazon.nova-2-lite-v1:0`, `eu.amazon.nova-2-lite-v1:0`) instead of GPT-6.1 Terra. In another region, the image model stays GPT-6.1 Terra. A stack that sets its models keeps them.
