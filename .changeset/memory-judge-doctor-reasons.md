---
"ctxpipe": patch
---

fix: `memory doctor` names the reason when a Claude Code or Codex session uses the cue capture and not the judge, for example a `codex` version on which the call with no tools is not proven yet. When the judge's call ends, also at its time limit, every process of the call ends, so a launcher cannot leave the real `codex` running.
