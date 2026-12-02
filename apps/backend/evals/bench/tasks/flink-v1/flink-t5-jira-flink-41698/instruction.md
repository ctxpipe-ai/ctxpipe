When a topic is removed from the subscription of a KafkaSource and the job is restored from a checkpoint or savepoint, the readers keep reading the restored splits of that topic. The only signal is the line "Discovered removed partitions: [...]", which KafkaSourceEnumerator logs at INFO on every partition discovery (every 5 minutes by default). There is no metric to alert on.

We ran into this in production: after a topic switch with a savepoint restore, a job kept reading the old topic for several weeks. The INFO line was the only evidence, and it was easy to miss: with JobManager HA it only appears on the leader, and in one of our regions the JobManager logs were not collected at all.

Proposal, without changing which partitions are read:

- Add a gauge KafkaSourceEnumerator.removedPartitions in the enumerator metric group (...coordinator.enumerator.KafkaSourceEnumerator.removedPartitions): the number of partitions that are assigned to readers but were not returned by the last partition discovery.
- Log a WARN when the set of removed partitions changes, and DEBUG while it stays the same, so a long-lasting state does not flood the log.

The gauge is registered by KafkaSource#createEnumerator / #restoreEnumerator, not by the KafkaSourceEnumerator constructor, because the dynamic Kafka source creates one enumerator per cluster on the same context and would register colliding metrics.

I would like to work on this. Why does the source keep reading removed partitions in the first place, what was decided earlier about handling removed splits, and what is still open?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
