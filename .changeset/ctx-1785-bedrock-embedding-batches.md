---
"@ctxpipe/aws-cdk": patch
---

fix: On Bedrock in a US or EU region, the knowledge store embeds with Cohere Embed v4 at 1024 dimensions. Each call holds up to 96 texts. The calls go through the inference profile of the geography (`us.cohere.embed-v4:0` or `eu.cohere.embed-v4:0`). Thus Bedrock can process the embedded text in another region of the same geography. Before, Titan kept it in the stack region. Before, the knowledge store used Titan Text Embeddings V2, which takes one text in each call. At the default quota of a new AWS account (60 calls a minute), the first projection of a Workspace with 2,000 chunks took more than 30 minutes. Now it takes about 3 minutes. In another region, the knowledge store still uses Titan in the region, so the text stays in the region. The old knowledge store uses Cohere Embed v4 by default too, so a default install needs no new model access.

After the upgrade, the worker indexes each Workspace with Titan vectors again. The hourly tip check queues these projections, also when no new commit comes.

The embeddings of the old knowledge store on Bedrock (`models.embedding`) also go in batches of up to 96 texts. A search question is now a Cohere `search_query`. They are paced to the quota of the account, and each throttled call is sent again. Before, a new AWS account throttled most of these calls, and the hydrate stored no embeddings.
