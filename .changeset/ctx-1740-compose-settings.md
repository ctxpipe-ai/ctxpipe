---
"@ctxpipe/aws-cdk": patch
---

fix: The Docker Compose deploy profile passes the email, sign-in, and GitHub App settings and the image model from `.env` to the services. Before this change, the backend and the worker did not get `SMTP_CONNECTION_URL`, `EMAIL_FROM_ADDRESS`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_WEB_URL`, `GITHUB_REDIRECT_URI`, `GOOGLE_*`, `MICROSOFT_*`, `ATLASSIAN_*`, `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_APP_SLUG`, or `MODEL_VISION_NAME`. Without an override file, a Compose deployment sent no verification email and showed no social sign-in. You can remove these settings from your `docker-compose.override.yml`.
