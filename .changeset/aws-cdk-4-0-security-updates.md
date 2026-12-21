---
"@ctxpipe/aws-cdk": patch
---

fix: **Security:** The release has the fixes of these advisories. TanStack Start fixes a reflected cross-site scripting. With the MCP SDK 1.32, `/mcp` refuses a body over 4 MiB and a tool call with more than 10,000 input elements (GHSA-f897-62hf-6gxq, GHSA-46jr-4wx8-v453). zod 4.6.7 fixes GHSA-mrhx-c7xc-m3w5. The chat sandbox image has the glibc fix for CVE-2026-136270. The codesearch image has the Debian symfony update DSA-6724-1. The file converter, the secret scrubber and scip-tsrs use serde_json 1.0.157 (RUSTSEC-2026-0649, RUSTSEC-2026-0650, RUSTSEC-2026-0659). Only the CLI can start a device login (`ctxpipe auth login`), and the person compares the code with the page and presses Approve (GHSA-q84f-53jg-9ppm).
