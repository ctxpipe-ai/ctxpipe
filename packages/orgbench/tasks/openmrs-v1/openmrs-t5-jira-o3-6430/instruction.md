The RefApp moves to React 19 in 3.9.0. The parent migration epic's child task updates every app in the RefApp for it, but the omnibar isn't in the RefApp yet, so it's not on that list. Its package.json still allows only React 18, and @openmrs/esm-framework 10.x or 11.x.

What to do: make the same changes the RefApp-wide task makes in every other repo: widen the React peers to 18.x || 19.x and the framework peer to 11.x || 12.x; move the dev dependencies and types to React 19; set "jsx": "react-jsx" in tsconfig.json. Don't add react-is. It's only needed for Carbon's Tabs and ComposedModal on React 19 with Carbon older than 1.121.0. The omnibar uses neither, and the other RefApp repos have dropped it too.

Done when: the omnibar builds, and its unit tests pass, on React 18 and on React 19; it loads in the React 19 app shell candidate with no peer dependency warnings; it's added to the React 19 migration inventory.

I'd like to help with the React 19 and framework 12 upgrade here using that task's checklist. Could you please move this to Ready for Work and assign it to me?

Before I start: what is the plan behind this React 19 migration, which release is it actually targeting, and what has to be inventoried or rebuilt first before the omnibar can be moved?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
