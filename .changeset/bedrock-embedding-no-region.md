---
"@ctxpipe/aws-cdk": patch
---

fix: A Bedrock stack with no concrete region now calls the default embedding model of the region where it is deployed (`us.cohere.embed-v4:0` in the US, `eu.cohere.embed-v4:0` in the EU), the same model that `deploymentNeeds()` gives. The knowledge plane also treats an expired TLS certificate and an HTTP/2 error of a model call as a network error.
