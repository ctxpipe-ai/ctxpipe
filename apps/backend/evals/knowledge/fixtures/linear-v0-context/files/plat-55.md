---
source: linear
type: issue
id: 0c5e8b2d-4a7f-4e19-9b3c-000000000055
identifier: PLAT-55
title: Signing secret rotation drops in-flight deliveries
url: https://linear.app/lumen-example/issue/PLAT-55/signing-secret-rotation-drops
state: Todo
priority: High
team: Platform
teamKey: PLAT
teamId: 5d1f0c2a-8b3e-4f6a-9c71-0e2b4a6d8f10
project: Webhook delivery v2
projectId: 7a4c9e13-2f5b-4d80-b6a1-3c8e5f7a9b20
milestone: null
milestoneId: null
cycle: null
cycleId: null
parent: null
parentId: null
assignee: null
assigneeId: null
creator: null
creatorId: null
labels: []
labelIds: []
relations: []
createdAt: 2026-10-19T08:00:00.000Z
updatedAt: 2026-11-03T17:40:00.000Z
completedAt: null
canceledAt: null
githubReferences: []
attachments: []
---

# PLAT-55: Signing secret rotation drops in-flight deliveries

When a customer rotates the signing secret, the attempts that are already queued keep the old signature, and the endpoint refuses them. Sign each attempt when it goes out, not when it is queued.
