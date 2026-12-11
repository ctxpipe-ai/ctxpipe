---
"@ctxpipe/aws-cdk": patch
---

fix: **Security:** The release has the fixes of these advisories: TanStack Start (reflected cross-site scripting), the MCP SDK 1.32 (GHSA-f897-62hf-6gxq and GHSA-46jr-4wx8-v453: `/mcp` refuses a body over 4 MiB and a tool call with more than 10,000 input elements), zod 4.6.7 (GHSA-mrhx-c7xc-m3w5), and glibc in the chat sandbox image (CVE-2026-136270). For a device login (`ctxpipe auth login`), only the CLI can start one, and the person compares the code with the page and presses Approve (GHSA-q84f-53jg-9ppm).
