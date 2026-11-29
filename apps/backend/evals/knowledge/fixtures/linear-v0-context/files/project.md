---
source: linear
type: project
id: 7a4c9e13-2f5b-4d80-b6a1-3c8e5f7a9b20
title: Webhook delivery v2
url: https://linear.app/lumen-example/project/webhook-delivery-v2
state: started
teamIds:
  - 5d1f0c2a-8b3e-4f6a-9c71-0e2b4a6d8f10
startDate: 2026-08-01
targetDate: 2026-12-15
---

# Webhook delivery v2

Move outbound webhook delivery off the shared job queue onto a dedicated delivery service. Each customer endpoint gets its own queue, so that one slow endpoint cannot delay the events of the others.
