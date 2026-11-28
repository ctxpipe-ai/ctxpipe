---
kind: Decision
name: "Webhook resends with exponential backoff and jitter"
summary: The sender waits longer after each failed attempt, with random jitter, for up to 24 hours.
claims:
  - to: ./webhook-resends-at-a-fixed-interval.md
    predicate: SUPERSEDES
    confidence: 1
    valid_from: "2026-10-01"
---

# Webhook resends with exponential backoff and jitter

**Status:** Accepted
**Date:** 2026-09-22

After a failed attempt, the sender waits 30 seconds, then doubles the wait after each further failure, up to 6 hours between attempts. Each wait gets up to 20% random jitter. The sender stops after 24 hours and puts the event in the dead-letter table.

The fixed interval of the earlier design sent the attempts of all failing endpoints at the same moments. After an outage of a large customer, these attempts came in waves and filled the worker pool (see the incident of July 2026). Backoff with jitter spreads them out.

This design replaces the fixed interval of 5 minutes from 1 October 2026.
