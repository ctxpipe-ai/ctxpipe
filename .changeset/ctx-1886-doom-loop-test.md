---
"@ctxpipe/aws-cdk": patch
---

fix: Workspace chat no longer stops for 25 s or more at the start of a new conversation when its sandbox can reach the npm registry. At start, OpenCode installed its plugin package with npm into the new config folder of the conversation. During the install, OpenCode did not answer, also not to a permission answer. Now each chat sandbox and the OpenCode warm-up prepare that config folder, so OpenCode does not install the package, and the chat needs no network for it.
