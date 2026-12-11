---
"@ctxpipe/aws-cdk": minor
---

feature: **AWS CDK:** `CtxPipe` deploys ClickHouse 26.10 on one Graviton EC2 host in a private subnet. The data is on an encrypted EBS volume, old parts go to a private S3 bucket, and a stack delete keeps a snapshot of the volume. Only the backend, the worker and the migrate task reach it, and the stack generates the passwords of its admin, reader and writer users. The `size` sets the instance and the volume: `small` t4g.large and 50 GiB, `medium` r7g.large and 100 GiB, `large` r7g.xlarge and 200 GiB. ClickHouse uses at most 70% of the host memory. `knowledgeStoreAlarms` holds a status check alarm and an alarm for a ClickHouse mutation that is pending for an hour or more. The VPC gets an S3 gateway endpoint.
