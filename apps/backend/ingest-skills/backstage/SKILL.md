---
name: backstage
description: Read the Backstage catalog files of a source repository, and add the owners, the dependencies, and the APIs that they give to the knowledge files. Script only; no model.
---

# backstage

The host runs this skill as a plain command, once for each repository, on the assembled ref after `ownership`. No model runs it, and it makes no request.

1. The host runs `node /ctxpipe/skills/backstage/scripts/backstage.mjs --source /ctxpipe/source/<handle> --source-url <url> --source-path <path> --roots <root-to-file map>`.
2. The script reads each tracked `catalog-info.yaml` and `catalog-info.yml` outside vendored, hidden, and test fixture folders, and the relative targets of each `Location`. It reads no URL target. A file larger than 1 MiB, and each file after 16 MiB of catalog text, goes to `skipped`. A YAML document that the script cannot read goes to `skipped`, and the other documents of the file stay.
3. Each entity gets one file. A thing that has a file already gets no second one:
   - **Component:** the package file of the root whose folder holds the catalog file, else the package file of this source with the same name, else a new `Service`, `App`, or `Library` file from `spec.type`.
   - **Group:** with `github.com/team-slug`, the Team file `<org>/<team>` of `ownership`, else the Team file `group:<namespace>/<name>`.
   - **API:** the API file of `apis` for the same definition file, else the API file of this source with the same name, else a new one.
   - **Resource:** a `Database`, `Stream`, or `Infrastructure` file, when `spec.type` is clear.
   - An entity in a test or an example folder gets no new file: it is a sample.
   - System and Domain are text on the files of their parts. User, Template, the members of a Group, and email addresses are left out.
4. The claims are `OWNS` on the Team file, and `EXPOSES_API`, `CONSUMES_API`, `DEPENDS_ON`, and `PART_OF` on the file of the Component. A relation that the graph has no triple for, or whose target has no file, is a line of text.
5. An owner that no Group of the repository defines is the Team file that has its reference, else the Team file `<GitHub owner of the source>/<name>`. When there is none, the owner is text only.
6. A Component of another repository (`backstage.io/source-location`, else `github.com/project-slug`) that the Workspace links gets only the `OWNS` claim, on the Team file. Its file belongs to another source, so the script does not write on it. When the Workspace does not link the repository, the Component gets a file of its own.
7. Each line starts with `- Backstage:` and names the source repository and the catalog file. A claim line also names its claim. In a file that this source owns alone, the script removes each line that the catalog no longer gives, and its claim. A catalog file that is still there but that the script cannot read keeps its lines. It deletes a file that it made that says nothing more and that no other file claims, at most 20% of the files of the source in a step. On a file that another source or a person owns, the validator allows only additions, so old lines stay.
8. Only the annotations of the list in `catalog-lib.mjs` go into a file. A value that looks like a secret or an instruction does not.
9. It writes the staged tree and `/ctxpipe/out/patch.json`, and a summary that matches `schema.json` to stdout. When `more` is true, the host runs the skill again on the new base.
