---
"@ctxpipe/aws-cdk": patch
---

feature: The knowledge plane converts PDF, DOCX, PPTX, XLSX, HTML and SVG files and images to text at projection time. The worker image now holds the file converter (`ctxpipe-convert`). A new ClickHouse table, `image_texts`, keeps the readings of the vision model.

One vision model reads the images. On OpenRouter, the default is `openai/gpt-6.1-terra`. To use another OpenRouter model that takes image input and has a ZDR endpoint, set `MODEL_VISION_NAME`. For the defaults of the other providers, see [Model configuration](https://docs.ctxpipe.ai/docs/self-hosting/models).
