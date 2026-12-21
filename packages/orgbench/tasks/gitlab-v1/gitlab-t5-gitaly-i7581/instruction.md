Object storage is the go-forward design for MVCC, and no job in the gitaly project can verify an MR's code on it today. This item adds that verification: a blocking object-store entry in `test:mvcc`, an on-demand `verify:mvcc` gate that must pass before merge, the same environment runnable on a laptop, and per-RPC results on the MR.

Related: the nightly benchmark item (becomes the nightly child, MR 3), the skipped tests that gate the "same pass set" check, and the multi-client default, which is its regression test. Precedents: `test:s3` on the PoC branch, and the A/B comparison stack.

Goals: any gitaly MR that touches MVCC is verified on object storage before it merges, on demand, in its own environment, and it must pass. Every RPC scenario runs with N concurrent clients on one repository across two or more pods by default; single-client runs exist only as the latency baseline.

Why is the multi-client scenario the default here, and why does the benchmark run nightly instead of per MR? What came out of the earlier S3 test-target and benchmark work that this item builds on?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
