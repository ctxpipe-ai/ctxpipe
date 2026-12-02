---
"@ctxpipe/aws-cdk": patch
---

improvement!: codesearch gives the folder of each repository a name that an indexer job cannot derive. This release moves the codesearch data to a new, empty location: the codesearch EFS access point gets the new root directory `/codesearch-v3` (the file system stays), and Docker Compose uses the new volume `codesearch_data_v3`. codesearch then indexes each repository again. The codesearch container keeps only the capabilities that its checkout sandbox needs (SETUID, SETGID, CHOWN, FOWNER, KILL and SETPCAP). The CDK deploy removes the old data in the `/codesearch` folder of the EFS file system with a task. The deploy waits up to 45 minutes for it; a larger old folder is removed after the deploy. If you set `REPO_CACHE_DIR` or `ZOEKT_INDEX_DIR` yourself, give new, empty paths. After the upgrade, you can remove the old Compose volumes `repo_cache`, `zoekt_index_deploy` and `indexer_cache`.
