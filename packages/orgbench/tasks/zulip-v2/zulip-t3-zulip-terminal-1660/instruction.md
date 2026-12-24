This completes the remaining part of the earlier work: detecting pygments overrides in themes which are redundant, since they are the same as the style already translated automatically from pygments.

- The first commit removes 20 such overrides from `zt_blue` and `zt_light`. They only differ from the translated styles by the space after the comma, which urwid ignores.
- The second commit adds `redundant_pygments_overrides()`, and shows a warning at startup if the theme has any, after the existing incomplete-theme warning.

Only overrides that match the token's own translated style are reported. An override that matches a style the token would otherwise *inherit* from its parent is not reported, to avoid false positives.

To check that the first commit makes no visual difference, I compared the urwid foreground/background attributes generated for every style in both themes, before and after the change, at 16, 256 and 24-bit color depths; all 810 were identical.

Why do the themes have pygments overrides that can be redundant in the first place, and which earlier discussion decided that the translation should be automatic and that redundant overrides should be warned about?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
