---
"@ctxpipe/aws-cdk": patch
---

fix: `search_knowledge` now finds hits for a long query. Before, a query of more than about 130 words ran past the time budget of the search and gave no hits, and ClickHouse kept the query running. The keyword part of the search now uses the 32 rarest terms of the query. When the time budget of a search ends, the search stops its ClickHouse queries. Each query of a search has a time limit of 10 s and a memory limit of 2 GiB on the server. When the keyword query passes the memory limit, it runs again with fewer terms, and the search still gives hits.
