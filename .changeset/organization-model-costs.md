---
"@ctxpipe/aws-cdk": patch
---

feature: The operator console reads the model cost of each organization in the view `console_read.organization_model_costs`: USD for each hour and stage, with no user. The backend and the worker write it once a minute, and a failed write does not stop or delay a model call. Each trace is now recorded, also when the `traceparent` header of a client asks for no sampling.
