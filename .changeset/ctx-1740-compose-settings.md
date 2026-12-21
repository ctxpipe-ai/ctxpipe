---
"@ctxpipe/aws-cdk": patch
---

fix: **Docker Compose:** The `deploy` profile passes the email, sign-in and GitHub App settings and `MODEL_VISION_NAME` from `.env` to the services. Before, a Compose deployment with no override file sent no verification email and showed no social sign-in. You can remove these settings from your `docker-compose.override.yml`.
