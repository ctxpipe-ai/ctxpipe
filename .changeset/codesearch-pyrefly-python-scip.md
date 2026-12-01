---
"@ctxpipe/aws-cdk": minor
---

improvement: Codesearch indexes Python code with pyrefly 1.5.0 (`pyrefly check --report-scip`) in place of scip-python. A large Python repository no longer stops at the Node heap limit, and pyrefly uses less than 1 GiB on large projects. pyrefly reads no type checker config of the repository, runs no program from it, and resolves imports only inside the repository. A repository with a symlink to a path outside it gets no Python code graph; its other languages are indexed as before. Each Python repository gets the new symbols at its next index.
