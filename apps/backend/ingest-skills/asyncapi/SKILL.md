---
name: asyncapi
description: Write a knowledge file of kind Stream for each channel of the AsyncAPI 2.x and 3.x files of the source, with a PRODUCES_TO or CONSUMES_FROM claim from the Service of the root that holds the file. Script only; no model.
---

# asyncapi

The host runs this skill as a plain command, once for each repository, on the assembled ref after the root steps and before the repository-wide step of `dependencies`. No model runs it.

1. The host writes `/ctxpipe/step.json`, the context index, and the root-to-file map, and runs `node /ctxpipe/skills/asyncapi/scripts/asyncapi.mjs --source /ctxpipe/source/<handle> --source-url <url> --source-path <path> --roots <root-to-file map>`.
2. The script parses each tracked `.yaml`, `.yml`, and `.json` file that holds the word `asyncapi`. A file with a top-level `asyncapi` version 2.x or 3.x is an AsyncAPI file, whatever its name. The script does not read files in vendored, hidden, generated, test, example, and fixture folders; `skipped` counts them. A file has at most 4 MiB, and one run parses at most 32 MiB.
3. A `$ref` goes to a place in the same file, or by a relative path to a regular file of the same git tree. The script reads git blobs at HEAD, so it follows no symbolic link. It fetches no URL. After 32 references in a row it stops. `skipped` counts the references that it did not read.
4. Direction. AsyncAPI 2.x gives the view of the client: `subscribe` says that the application sends (`PRODUCES_TO`), and `publish` says that the application receives (`CONSUMES_FROM`). AsyncAPI 3.x gives the view of the application: `send` is `PRODUCES_TO`, and `receive` is `CONSUMES_FROM`. The channel of a 3.x `reply` gets the opposite direction of its operation.
5. The name of a stream is the address of the channel. On a server with only the protocols `ws` or `http`, an address is a path of that application, so the name is `<title> <address>`. The same is true for an address that starts with `/` in a file with no server. A 3.x channel with no address gets `<title> <channel key>`.
6. When the context has a `Stream` file with the name (letters and digits only, as in `dependencies`), the script adds to it. Else it creates `knowledge/streams/<name>.md`. The file gets one `## Related` line for each application and direction, with the title of the application, the message names, and the AsyncAPI file.
7. The claims go to the `Service` file of the deepest root that holds the AsyncAPI file. When that root has the files of more than one application, a claim needs a `Service` with the name of the application. Without a `Service`, the stream gets only its line, and `skipped` names the file.
8. A claim and a line that the AsyncAPI files no longer give go away, in a file that this source owns alone. A `PRODUCES_TO` or `CONSUMES_FROM` claim with `script` evidence comes only from this skill; `dependencies` writes `model` evidence. When `dependencies` found the same claim in the code, the claim stays with that evidence. A `Stream` file that nothing uses any more is deleted, up to 20% of the files that the source owns in one run.
9. The script does not write examples, default values, bindings, servers, contact data, or payload schemas. A name or a title with a character that the script does not quote, or with a URL, is not written. A stream name that the host refuses as a heading (it names an AI agent or model) is not written, and `skipped` counts it.
10. It writes the staged tree and `/ctxpipe/out/patch.json`, and a result that matches `schema.json` to stdout. A page ends only at the step limits of the host validator.
