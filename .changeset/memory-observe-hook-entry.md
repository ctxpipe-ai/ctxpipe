---
"ctxpipe": patch
---

fix: The in-repo capture hook (`.agents/hooks/memory-capture.sh`) runs `memory capture observe` from its own entry, which imports only the capture code and node builtins. Before, it loaded the full CLI, so a checkout with a stale `node_modules` failed on each prompt and captured nothing. The hook that `npx -y ctxpipe` runs does not change.
