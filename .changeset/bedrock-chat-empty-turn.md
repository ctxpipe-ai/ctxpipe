---
"@ctxpipe/aws-cdk": patch
---

fix: When the model ends a Workspace chat turn with no answer text after its last tool call, the chat shows a clear error and the run is stored as failed. Before, the turn ended with no answer. The chat telemetry now records the length of the answer text and the kinds of its deltas for each model call.
