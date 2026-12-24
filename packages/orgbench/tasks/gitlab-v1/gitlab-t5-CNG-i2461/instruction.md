## Background

The `nix` variant pins the hardened-builds flake with `NIX_FLAKE_REV`. `HARDENED_BUILDS_FLAKE_REF` is derived from it. The pin was useful during initial development. Now there are more maintainers, so we should decide whether a hard rev pin is still the right approach.

Today, bumping the rev is manual. The tracker issue lists the flake-rev bump workflow as an open item. Automatic bumps via renovate-gitlab-bot were merged. That is an interim measure, because automatic updates are better than someone having to remember to bump the rev.

## Ideas raised so far

- Track the default branch (`main`) of hardened-builds as the flake input, or a floating tag that can be moved without touching the image repo.
  - Pro: moving the tag needs no change here, and landing fixes straight from a branch is easier.
  - Con: the rev pin gives a stronger, explicit chain of trust and reproducibility.
- Record the `NIX_FLAKE_REV` actually used in each produced image, as a file, an env variable, or a signed/attested image annotation.
  - Then `NIX_FLAKE_REV` itself could trail the branch or tag, while each deployed image still has a direct reference to the exact rev that built it.
- **Backports**
  - Backport branches should not pick up the latest rev if it contains breaking changes.
  - We do still want security and dependency fixes to reach backports.
  - We need a policy for this, for example per-release pinned revs or a stable/maintenance tag or branch in hardened-builds that only receives compatible fixes.

## Questions to answer

- [ ] Keep the explicit rev pin (with automated bump MRs), or move to a branch/tag reference?
- [ ] How do we preserve provenance if the reference floats? Should the image record or attest the resolved rev?
- [ ] What is the backport strategy? Which revs or refs do stable branches use, and how do security and dependency fixes reach them?
- [ ] How do the renovate-bot automation and any policy chosen here fit together?
- [ ] Do the cache keys that include `NIX_FLAKE_REV` (see the nix variant design doc) need to change if the reference floats?

Raised in the hardened-builds Slack discussion by @balasankarc, @jhebden.

What was decided earlier about how the flake rev pin is bumped and why is it set up this way, and what is still open?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
