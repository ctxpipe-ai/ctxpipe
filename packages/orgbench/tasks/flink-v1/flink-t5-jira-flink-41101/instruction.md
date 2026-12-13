Since a restart of an exactly-once JdbcSink rolls back the prepared transactions of its own job, those of an earlier job, after a restore from a savepoint or a retained checkpoint into a new job, stay prepared and keep their locks until someone rolls them back by hand. So do those of the same job at another parallelism.

discoverAndRollbackOnRecovery was meant for this, but TransactionId.belongsTo() only matches TransactionId instances and drivers return their own Xid, so it never rolls anything back. Fixing that isn't enough: a transaction id doesn't name the sink, so a wider match also rolls back the transactions of another sink, or of a job that still runs.

A restore at a lower parallelism doesn't get that far: it has failed with "more than one state to recover" since 3.2.0.

We should add an optional transaction id prefix, as the KafkaSink has, and roll back the leftovers under it.

Comment by martijnvisser: What's left here are the transactions of an earlier job, for example after a restore from a savepoint into a new job.

Why is the exactly-once JDBC sink built on the unified sink API the way it is, and which earlier decisions led to it?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
