-- The reason of a blocked write access selects the button that fixes it (the
-- match is on the text), and three texts changed. A Workspace keeps its reason
-- until GitHub answers again, so change the stored texts too. A second run
-- changes no row: no row then has an old text.
UPDATE "workspaces"
SET "read_only_reason" = "texts"."new"
FROM (
  VALUES
    (
      'This repository is not in the GitHub App installation. An installation owner or admin must add it, then refresh.',
      'The GitHub App has no access to this repository. An owner of the GitHub account can give access.'
    ),
    (
      'The GitHub App cannot write to this repository. Grant Contents: write so ctxpipe can push a conversation branch.',
      'The GitHub App cannot write to this repository. An owner of the GitHub account can approve the permission Contents: Read and write.'
    ),
    (
      'ctxpipe could not check write access because GitHub returned an error or a rate limit. Check again later.',
      'ctxpipe could not check write access because GitHub returned an error or a rate limit. ctxpipe checks again automatically.'
    )
) AS "texts" ("old", "new")
WHERE "workspaces"."read_only_reason" = "texts"."old";
