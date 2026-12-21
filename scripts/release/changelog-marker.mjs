// The changelog of Changesets (`.changeset/config.json`): the default
// changelog, with the hidden marker of its changeset at the end of the first
// line of each entry. scripts/release/carry-edits.mjs reads the marker to keep
// the edits of the version PR (ADR-020, item 8).

import changelog from "@changesets/cli/changelog"

export const marker = (name) => `<!-- cs:${name} -->`
// The marker at the end of a line, before spaces that an editor can add. A
// marker in the middle of a line is text, for example in a changeset summary.
export const markerPattern = / <!-- cs:(\S+?) -->[ \t]*$/

export default {
  ...changelog,
  getReleaseLine: async (changeset, type, options) => {
    const [first, ...rest] = (await changelog.getReleaseLine(changeset, type, options)).split("\n")
    return [`${first} ${marker(changeset.id)}`, ...rest].join("\n")
  },
}
