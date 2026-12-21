stanhu: Why are we using the S3 client directly when we already have GoCloud?

The context is a test-suite change that runs the MVCC state in an S3-compatible object store. It found that the S3 client's idle connections outlived the bucket: gocloud's URL opener keeps the transport private, so `TearDown` could not close them and every test package's goroutine-leak check failed. How did the MVCC object storage backend come to be built on the S3 client and GoCloud, and what was decided and left open around it?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
