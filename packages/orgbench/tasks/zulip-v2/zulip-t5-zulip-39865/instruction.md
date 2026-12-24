Enforces lowercase characters and disallows spaces in custom Code Playground language names by updating the playground language regex in the realm playgrounds model. Note: this PR has been updated based on the UX discussion in CZO to ensure users receive loud frontend validation and clear UI hints instead of silently mutating their input.

I still am not sure what is the better solution - enforcing lowercase or normalizing names in backend.

Why are custom Code Playground language names being restricted this way, what was decided earlier about requiring lowercase, and what was still open?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
