---
"@ctxpipe/aws-cdk": patch
---

fix: Codesearch runs scip-ruby only when the repository has a `.rb` or `.rbi` file. Before, a repository with only a Gemfile or a gemspec made scip-ruby fail with exit 1. When scip-ruby crashes on the code of a repository, codesearch now skips Ruby with an empty index, and the repository shows the gap ("Ruby code intelligence is missing"). Before, the crash failed the Ruby step.
