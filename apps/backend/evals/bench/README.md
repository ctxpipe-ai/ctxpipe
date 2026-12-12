# The backend parts of OrgBench

[OrgBench](../../../../packages/orgbench/README.md) is the package `packages/orgbench`. This folder holds only the parts that import the backend:

| File | What it is |
| --- | --- |
| `stack.sh`, `stack.yaml`, `hydrate-twin.ts`, `index-repos.ts`, `mint-key.ts` | The bench stack: the stores of the arm `ctx` on this host, and the backend of a checkout on them. `run.py` of the package starts `stack.sh` as a script. See [The bench stack](../../../../packages/orgbench/RUNNER.md#the-bench-stack). |
| `store-to-context.ts`, `jira-markup.ts` | The converters of a vendor-JSON store into the context repository, with the mirror renderers of the product. See [The converters](../../../../packages/orgbench/RUNNER.md#the-converters). |
| `taskset.ts`, `zulip-v2-excluded.json`, `zulip-v1-excluded.json` | The steps that make a task set from the candidates of a miner. `factory eval knowledge:orgbench` runs them with the model client of [`../knowledge`](../knowledge/README.md). See [How the tasks are made](../../../../packages/orgbench/RUNNER.md#how-the-tasks-are-made). |
