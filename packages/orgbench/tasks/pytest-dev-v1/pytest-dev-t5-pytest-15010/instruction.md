For Decimal values, `pytest.approx` can display the raw relative factor instead of the effective tolerance, ignore a larger absolute tolerance, or show `???` with valid defaults.

Output:

The comparison windows are `[99, 101]`, `[98, 102]`, and `[99.9999, 100.0001]`: both endpoints compare equal, while `101.1`, `102.1`, and `100.00011`, respectively, compare unequal. The comparisons are correct in these examples; the display does not communicate their tolerance.

Expected: the values after `±` should represent offsets of `1`, `2`, and `0.0001`. The float equivalent already displays `100.0 ± 1` for `pytest.approx(100.0, rel=0.01)`.

The existing `test_decimal_approx_float_rel` explicitly expects the raw relative factor. The cases above additionally demonstrate the omitted dominating absolute tolerance and unknown default. A related issue and pull request address a `FloatOperation` exception during repr.

Reproduced on pytest 9.1.1 and a development commit, with CPython 3.12.3 on Linux 6.8.0-100-generic x86-64.

What earlier changes to the Decimal repr led to this, and what did the earlier FloatOperation fix do and decide?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
