---
"@ctxpipe/aws-cdk": patch
---

fix: **Telemetry:** The backend no longer stops when its OTLP collector is down at shutdown, and a failed export writes one log line each minute. On ECS, backend and worker telemetry carry the task ID as `service.instance.id` and report `process.memory.usage`. The backend writes model call spans as OpenTelemetry spans with the GenAI keys. Outgoing HTTP client spans carry only the stable HTTP attributes, for example `http.request.method` and `url.full`.
