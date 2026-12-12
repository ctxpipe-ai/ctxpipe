---
"ctxpipe": patch
---

fix: Memory capture works on OpenCode 2.x again. The OpenCode plugin of `memory init` used only the OpenCode 1.x `chat.message` hook, which OpenCode 2.x does not run, so OpenCode 2.x recorded no prompt. The plugin now gives OpenCode 2.x a `prompt` hook and keeps `chat.message` for OpenCode 1.x (tested on OpenCode 2.3.0 and 1.19.6). Run `npx ctxpipe memory init` again to update the plugin.
