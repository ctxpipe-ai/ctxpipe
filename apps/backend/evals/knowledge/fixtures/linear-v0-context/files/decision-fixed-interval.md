---
kind: Decision
name: "Webhook resends at a fixed interval"
summary: The sender resends a failed webhook attempt every 5 minutes, at most 12 times.
---

# Webhook resends at a fixed interval

**Status:** Superseded
**Date:** 2026-05-12

When a customer endpoint does not answer with a success code, the sender tries the same event again 5 minutes later. It stops after 12 attempts (one hour) and puts the event in the dead-letter table.

A fixed interval is easy to explain to customers, and the dashboard can show the time of the next attempt.
