---
"@ctxpipe/aws-cdk": patch
---

fix: A Bedrock stack with no concrete Region now calls the default embedding model of its deploy Region. This is the model that `deploymentNeeds()` gives, for example `us.cohere.embed-v4:0` in the US. The knowledge plane also treats an expired TLS certificate and an HTTP/2 error of a model call as a network error.
