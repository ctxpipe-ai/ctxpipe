---
"@ctxpipe/aws-cdk": patch
---

improvement!: **Codesearch:** codesearch moves its data to a new, empty location and indexes each repository again. The EFS access point gets the root directory `/codesearch-v3`, and Docker Compose uses the volume `codesearch_data_v3`. Each repository folder has a name that an indexer job cannot derive. The CDK deploy removes the old `/codesearch` folder with a task. Breaking: codesearch needs `CODESEARCH_DATA_TOKEN`, a random value of the deploy that stays the same at each later deploy. The CDK sets it. On Docker Compose, `pnpm start` writes one into `.env`; if you start Compose another way, run `node scripts/ensure-codesearch-data-token.mjs` first. After the upgrade, you can remove the old Compose volumes `repo_cache`, `zoekt_index_deploy` and `indexer_cache`.
