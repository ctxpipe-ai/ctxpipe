---
"ctxpipe": minor
---

feature: `ctxpipe aws deploy --yes` deploys the app of `ctxpipe aws init`. It runs `ctxpipe aws doctor` and stops on a blocker. It makes the decision-key secret and the SES identity of the admin address, and it runs `cdk bootstrap` when doctor says so. Then it runs `cdk deploy` with the stack tag and writes `cdk-outputs.json`. When the deploy fails, it reads the failed stack events, the stopped ECS tasks and the target health before the rollback removes them, and it names the doctor check of each known cause.
