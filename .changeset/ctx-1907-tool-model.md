---
"@ctxpipe/aws-cdk": minor
---

feature!: MCP: the tools teach one loop, "ask, open, follow". The server instructions say what ctxpipe holds and when to use it. Then they give the loop: search with a short question or the key terms, open the hits with `read_file`, and follow their linked items. The tool descriptions say when to use each tool and when not to. `search_knowledge`, `read_file`, and `search_code` load when the session starts, and `list_workspaces` loads only when the agent needs it. `get_related` is now `follow_links`, with the same arguments. There is no alias: update a client that calls `get_related`. A call can leave out `org` when the connection reads only one organization. The Claude plugin goes to 0.3.0, and its skill teaches the new loop.
