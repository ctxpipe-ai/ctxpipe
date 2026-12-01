---
"@ctxpipe/aws-cdk": patch
---

fix!: Fresh installs failed because AWS retired Aurora PostgreSQL 16.4 (`Cannot find version 16.4 for aurora-postgresql`). The construct now pins 16.13, the AWS default 16.x minor. The major version stays 16.

Upgrade: before the first deploy, read the cluster version with `aws rds describe-db-clusters`. If `EngineVersion` is higher than 16.13, set that version on the cluster before you deploy (see "Aurora PostgreSQL minor version" in the README). CloudFormation cannot move a cluster to a lower minor. This can happen after an automatic minor upgrade. An existing cluster on 16.4 to 16.11 is upgraded in place to 16.13 (a short database restart). A cluster that is already on 16.13 does not change. CloudFormation does not replace the cluster. For the other steps, follow [Upgrading from 3.2.0](https://docs.ctxpipe.ai/docs/self-hosting/upgrade-from-3-2).
