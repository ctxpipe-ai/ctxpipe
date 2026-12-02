The Python wrappers module in the AWS connector contains Python wrappers for KinesisStreamsSource, KinesisStreamsSink, and KinesisFirehoseSink. However, this package is not published to PyPI, preventing PyFlink users from installing it via pip.

This is blocking PyFlink DataStream applications on the new Flink major version from consuming Kinesis Data Streams, since:

- The apache-flink PyPI package only wraps the legacy FlinkKinesisConsumer (SourceFunction-based)
- SourceFunction was removed in the new major version
- The new source-interface based KinesisStreamsSource wrappers exist in the connector but aren't pip-installable

Why is the Python Kinesis source support in this state, what was decided or is still open about it, and which earlier change led to the old wrappers no longer working?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
