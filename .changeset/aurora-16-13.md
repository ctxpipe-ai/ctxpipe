---
"@ctxpipe/aws-cdk": patch
---

fix!: **AWS CDK:** A new install works again. Version 3.2.0 pins Aurora PostgreSQL 16.4, which AWS retired (`Cannot find version 16.4 for aurora-postgresql`). The construct now pins 16.13, and an existing cluster on 16.4 to 16.11 moves to 16.13 in place, with a short database restart. Before the deploy, read the `EngineVersion` of the cluster. If it is higher than 16.13, set that version in your CDK app, because CloudFormation cannot move a cluster to a lower minor version.
