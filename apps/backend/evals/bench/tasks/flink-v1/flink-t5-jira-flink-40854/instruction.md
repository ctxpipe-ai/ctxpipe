Valid JSON parses to the same VARIANT as before in PARSE_JSON and TRY_PARSE_JSON. Only a STRING that holds invalid UTF-8 behaves differently now. Such strings come from sources that wrap bytes without validating them.

Input bytes 22 FF 22: PARSE_JSON before gave "\uFFFD" and after gives an error. TRY_PARSE_JSON before gave "\uFFFD" and after gives NULL.
Input bytes 22 C0 AF 22: PARSE_JSON before gave "\uFFFD\uFFFD" and after gives "/".

The first two rows match the earlier change which made CAST(BYTES AS STRING) fail on invalid UTF-8 by default. The last row comes from Jackson decoding overlong UTF-8 sequences instead of rejecting them. Rejecting those too would need a separate UTF-8 validation pass. Open question whether that is worth the cost.

Why does invalid UTF-8 now error in these functions, what was decided earlier about invalid UTF-8 in BYTES to STRING casts, and what is still open?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
