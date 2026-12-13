With source idleness enabled and parallelism above 1, a record that is on time at its source can reach a downstream event-time operator after a watermark equal to its own timestamp. The operator then treats it as late and, depending on the operator, drops or delays it.

Take a source subtask S, two subtasks A and B after a first exchange, and an event-time operator X after a second exchange. S has been idle, so A and B announced IDLE, and X leaves both of their channels out of its minimum watermark. S reads r with timestamp T. It sends r to A only, but ACTIVE and the watermark W(T) to both A and B. A has to process r before it gets to ACTIVE and W(T). B has nothing to process and forwards ACTIVE and W(T) right away. If B's W(T) reaches X while X still treats A's channel as idle, X advances to T, and r arrives with ts = T <= watermark.

When the race hits: unbounded OVER aggregations drop the record, on all versions; the event-time temporal join delays it until the next watermark up to 2.3, and drops it from 2.4.0 on; process table functions with ORDER BY drop it; windows drop it only if its timestamp is the window's last millisecond.

Why does the event-time temporal join drop late probe-side records from 2.4.0 on instead of delaying them, and how does that connect to the way idle sources and watermarks were already handled?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
