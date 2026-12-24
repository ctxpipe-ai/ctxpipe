Add end-to-end tests covering the behaviour specified for FlinkMiniCluster, beyond the basic lifecycle test added with the controller:
 * recovery with and without Kubernetes HA
 * last-state upgrade behaviour
 * savepoint-based upgrades
 * Flink restart-strategy handling of task failures
 * absence of spurious errors during pod restarts under HA
 * savepoint-based migration of a job from a FlinkMiniCluster to a FlinkDeployment

What is the design for FlinkMiniCluster that these tests rely on, and what is still open about it?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
