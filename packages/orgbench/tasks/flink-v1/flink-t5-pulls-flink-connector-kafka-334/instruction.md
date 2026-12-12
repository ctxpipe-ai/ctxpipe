This is the second part of the topic integrity feature. The first part added the check to the static KafkaSource. This change makes it available in the table connectors and in the dynamic source.
When `scan.topic-integrity-check.enabled` is true, the source tracks the id of each subscribed topic. The job fails fast with a TopicIntegrityException if a topic is missing or was recreated.

Brief change log

- Table API: add the option scan.topic-integrity-check.enabled to the kafka, upsert-kafka and dynamic-kafka connectors. It is false by default.
- Dynamic source: DynamicKafkaSource already passes its properties to the enumerator of each cluster, so the check works there. One fix is needed. When the stream metadata changed, the enumerators restarted without their tracked topic ids, so a recreated topic was not detected. The ids of the active topics are now kept.

Newly added tests: testTableSourceTopicIntegrityCheck in the Kafka, upsert-Kafka and dynamic-Kafka table factory tests, and testTrackedTopicIdsSurviveMetadataChange in the dynamic source enumerator test.

Why does the topic integrity feature work this way, with an opt-in option that is false by default and tracked topic ids, and what was decided earlier that led to this second part?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
