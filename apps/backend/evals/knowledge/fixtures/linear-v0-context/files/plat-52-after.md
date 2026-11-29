---
source: linear
type: issue
id: 0c5e8b2d-4a7f-4e19-9b3c-000000000052
identifier: PLAT-52
title: Resends ignore the Retry-After header
url: https://linear.app/lumen-example/issue/PLAT-52/resends-ignore-retry-after
state: In Progress
priority: High
team: Platform
teamKey: PLAT
teamId: 5d1f0c2a-8b3e-4f6a-9c71-0e2b4a6d8f10
project: null
projectId: null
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
labels:
  - retry-storm
labelIds:
  - 9e2b7d41-6c0a-4f38-a5d2-1b7f3e9c4a30
relations: []
createdAt: 2026-10-08T15:00:00.000Z
updatedAt: 2026-10-28T13:05:00.000Z
completedAt: null
canceledAt: null
githubReferences: []
attachments: []
---

# PLAT-52: Resends ignore the Retry-After header

When an endpoint answers 429 or 503 with a Retry-After header, the sender resends on its own schedule and ignores the header.

Plan: wait at least the time that the header gives, up to 1 hour, before the next attempt to that endpoint.
