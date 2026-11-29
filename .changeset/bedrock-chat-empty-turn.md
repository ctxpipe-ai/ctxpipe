---
"@ctxpipe/aws-cdk": patch
---

fix: When the model ends a Workspace chat turn without text and without a tool call, the chat shows a clear error. Before, the turn ended with no answer. The chat telemetry now records the length of the answer text and the kinds of its deltas for each model call.
