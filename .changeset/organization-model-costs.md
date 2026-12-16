---
"@ctxpipe/aws-cdk": patch
---

feature: The operator console reads the model cost of each organization in the view `console_read.organization_model_costs`: USD for each hour and stage, with no user. The backend and the worker write it once a minute, and a failed write does not stop or delay a model call. Each trace is now exported, also when the `traceparent` header of a client asks for no sampling, unless you set `OTEL_TRACES_SAMPLER`; the costs count each call with each sampler. The OpenAI-compatible routes now have a trace span with the usage and cost of each call, and a streamed answer of them ends with a usage chunk.
