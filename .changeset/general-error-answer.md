---
"@ctxpipe/aws-cdk": patch
---

improvement: **API:** An unexpected error gives a general message in the API and in the chat, and the backend log has the error. For a chat turn, look for the step `workspace-chat-run-error`: an error that the chat engine reports has its message and, when the engine gives them, the code, the error type and the request id of the model provider.
