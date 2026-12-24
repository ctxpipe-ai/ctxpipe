Opening a user card from the buddy list would sometimes throw the card into the middle of the screen. The buddy list rebuilds its rows on every presence change (and on the periodic presence ping), which replaces the row the card is pinned to. On the next scroll, Popper can't find that row and falls back to showing the card as a centered overlay. Scrolling the row out of view hits the same path.

To reproduce: Keep your window short (on a large monitor, shrink the window so the buddy list gets a scrollbar). Open a User Card from the Buddy list. Wait for the periodic presence ping (or have another user go idle/active) - this rebuilds the buddy list row and detaches the one the card was anchored to. Scroll the list a little. Bug: The Card jumps to Centre.

Which files in the organization's repositories must change to fix this?

Write your answer to `/app/answer.md`. End it with a section `## Files` that lists each file that the change needs, one on each line, as `<repository>:<path>` (the name of the repository and the path from its root). If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
