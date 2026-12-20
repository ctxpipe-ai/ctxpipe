---
"ctxpipe": patch
---

fix: Memory capture no longer lets an agent write a personal line to your user instructions file. No agent host shows that a person typed a prompt. Thus a prompt that holds text from an issue, a pull request or a record can contain a "rule" that no person wrote. The digest now gives only the count of the personal lines and the path of their private file, which you open yourself. The `capture-lesson` skill description now says that a rule for one component goes to a doc of that component.
