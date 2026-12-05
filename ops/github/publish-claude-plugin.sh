#!/usr/bin/env bash
# Publish the Claude plugin: commit the tree of plugins/ctxpipe on main to the
# branch claude-plugin, which the Claude plugin directory tracks. The commit is
# a fast-forward. The script does nothing when the branch already holds that
# tree. The ruleset claude-plugin lets only a repository admin push the branch.
set -euo pipefail

git fetch -q origin main
tree="$(git rev-parse 'FETCH_HEAD:plugins/ctxpipe')"
source="$(git rev-parse --short FETCH_HEAD)"
parent=""
if git fetch -q origin claude-plugin 2>/dev/null; then
  if [ "$(git rev-parse 'FETCH_HEAD^{tree}')" = "$tree" ]; then
    echo "claude-plugin already holds plugins/ctxpipe of main ${source}."
    exit 0
  fi
  parent="$(git rev-parse FETCH_HEAD)"
fi
commit="$(git commit-tree "$tree" ${parent:+-p "$parent"} -m "Publish plugins/ctxpipe from main ${source}")"
git push -q origin "${commit}:refs/heads/claude-plugin"
echo "claude-plugin is now ${commit}, plugins/ctxpipe of main ${source}."
