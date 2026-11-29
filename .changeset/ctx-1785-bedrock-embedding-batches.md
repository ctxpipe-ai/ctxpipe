---
"@ctxpipe/aws-cdk": patch
---

fix: On Bedrock, the knowledge store embeds with Cohere Embed v4 at 1024 dimensions, with up to 96 texts in each call, through the inference profile of the geography of the stack region (`us.cohere.embed-v4:0` or `eu.cohere.embed-v4:0`; in other regions `global.cohere.embed-v4:0`). Before, it used Titan Text Embeddings V2, which takes one text in each call, and at the default quota of a new AWS account (60 calls a minute) the first projection of a Workspace with 2,000 chunks took more than 30 minutes. Now it takes about 5 minutes at the default quotas. Enable Cohere Embed v4 in the Amazon Bedrock console. An install that stores Titan vectors indexes each Workspace again after the upgrade.

The embeddings of the old knowledge store on Bedrock (`models.embedding`) also go in batches of up to 96 texts, and they are paced to the quota of the account: each throttled call is sent again. Before, a new AWS account throttled most of these calls, and the hydrate stored no embeddings.
