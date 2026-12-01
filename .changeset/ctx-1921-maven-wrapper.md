---
"@ctxpipe/aws-cdk": patch
---

fix: Java code intelligence now indexes a Maven repository whose wrapper (`mvnw`) pins a SHA-256 hash of the Maven distribution or of the wrapper jar. The codesearch image now has `unzip` and `curl`. Before, the wrapper got the `.tar.gz` distribution in place of the `.zip`, or it could not get the wrapper jar, and the hash check stopped the build.
