---
"@ctxpipe/aws-cdk": patch
---

fix: Workspace chat on Bedrock answers again when Bedrock loses a generation. In about 1 of 20 generations, gpt-oss announces a tool call in its hidden reasoning, and Bedrock sends neither the call nor any text. The turn then ended with "The model ended its turn without an answer". The model proxy now asks again, up to three times in all, when a generation ends with no text, no reasoning, and no tool call. The telemetry and the run's cost include each lost generation.
