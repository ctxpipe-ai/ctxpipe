The autoscaler caps a source's parallelism at its partition count only for Kafka and Pulsar. For every other source the only available limit is a single maximum parallelism for the whole job, which forces a trade-off between limiting downstream operators and leaving source subtasks idle.

Scaling a source beyond its number of partitions or splits adds no throughput: the extra subtasks receive no work. An earlier fix restored the cap for Kafka and Pulsar, whose partition counts the autoscaler detects from connector-specific metrics. Other sources, such as Apache Fluss tables with a fixed number of buckets or the Iceberg source discussed in an older issue, provide no such signal.

The only remaining option, job.autoscaler.vertex.max-parallelism, applies to every vertex of the job. Jobs that read from other sources must either cap the whole job at the source's partition count, so downstream operators such as a lookup join cannot scale beyond it, or leave the job uncapped, so source subtasks above the partition count stay idle while holding slots.

What earlier changes and decisions led to the cap being lost and then restored, and what is still open for other sources?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
