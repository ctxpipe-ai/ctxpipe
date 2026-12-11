---
"@ctxpipe/aws-cdk": minor
---

feature: **Knowledge plane:** The knowledge plane reads PDF, DOCX, PPTX, XLSX, HTML and SVG files as text, and an image model reads images. The worker image holds the file converter. Each model provider has a default image model. `MODEL_VISION_NAME` (AWS CDK: `models.vision`) sets another (see [Model configuration](https://docs.ctxpipe.ai/docs/self-hosting/models)).
