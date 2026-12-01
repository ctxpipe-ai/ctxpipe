"""Tests of the rules of parity.py. run.sh --parity runs them before the
report: python3 bench/parity_test.py"""

import unittest
from collections import Counter

from parity import Source, above_baseline, classify, unknown_lint

PACKAGE = "scip-typescript npm p 1.0.0 "


def item(path, line, first, last, role, typescript, tsrs):
    return {"path": path, "range": [line, first, last], "role": role, "typescript": typescript, "tsrs": tsrs, "count": 1}


def run(lines, entry, reviewed=None):
    return classify(entry, Source(lines), reviewed or {})


class ClassifyTest(unittest.TestCase):
    def test_a_definition_that_only_scip_typescript_has_is_open(self):
        lines = ["export function foo() {}"]
        deleted = item("a.ts", 0, 16, 19, 1, PACKAGE + "`a.ts`/foo().", None)
        self.assertTrue(run(lines, deleted)[0].startswith("open"))
        # Also in a JavaScript document: no JavaScript rule matches it.
        self.assertTrue(run(lines, {**deleted, "path": "a.js"})[0].startswith("open"))

    def test_a_definition_that_only_scip_tsrs_has_is_open(self):
        lines = ["const x = { foo: 1 }"]
        added = item("a.ts", 0, 12, 15, 1, None, PACKAGE + "`a.ts`/foo0:")
        self.assertTrue(run(lines, added)[0].startswith("open"))

    def test_a_reviewed_difference_takes_its_reviewed_class(self):
        lines = ["export function foo() {}"]
        deleted = item("a.ts", 0, 16, 19, 1, PACKAGE + "`a.ts`/foo().", None)
        reviewed = {("a.ts", (0, 16, 19), 1): ("5", "reviewed")}
        self.assertEqual(run(lines, deleted, reviewed), ("5", "reviewed"))

    def test_a_name_that_require_binds_is_class_4(self):
        lines = ['const { NodeType } = require("./data");', "NodeType.String;"]
        entry = item("a.js", 1, 0, 8, 0, PACKAGE + "`data.js`/NodeType.", "local@[0, 8, 16]")
        self.assertEqual(run(lines, entry), ("4", "a name that `require` binds"))

    def test_a_javascript_identifier_with_no_cause_is_not_class_4(self):
        lines = ["foo();"]
        entry = item("a.js", 0, 0, 3, 0, PACKAGE + "`a.js`/foo().", PACKAGE + "`a.js`/bar().")
        self.assertTrue(run(lines, entry)[0].startswith("open"))

    def test_a_named_group_that_only_typescript_7_resolves_is_class_5(self):
        lines = ["m.groups.page"]
        entry = item("a.ts", 0, 9, 13, 0, None, "local 7")
        self.assertEqual(run(lines, entry), ("5", "a declaration that the walk does not visit"))

    def test_another_declaration_of_the_same_name_is_class_5(self):
        lines = ["d.durations.set(1)"]
        entry = item("a.ts", 0, 2, 11, 0, PACKAGE + "`t.ts`/R#durations.", PACKAGE + "`a.ts`/durations0:")
        self.assertEqual(run(lines, entry), ("5", "another declaration of the same name"))

    def test_another_symbol_of_another_name_is_open(self):
        lines = ["d.durations.set(1)"]
        entry = item("a.ts", 0, 2, 11, 0, PACKAGE + "`t.ts`/R#durations.", PACKAGE + "`a.ts`/other.")
        self.assertTrue(run(lines, entry)[0].startswith("open"))

    def test_a_counter_shift_is_class_3(self):
        lines = ["x"]
        entry = item("a.ts", 0, 0, 1, 1, PACKAGE + "`a.ts`/f().typeLiteral3:x.", PACKAGE + "`a.ts`/f().typeLiteral5:x.")
        self.assertEqual(run(lines, entry)[0], "3")


class BaselineTest(unittest.TestCase):
    def test_a_count_above_the_baseline_fails_and_a_count_below_is_a_note(self):
        counts = {("r", "5", "a"): 3, ("r", "4", "b"): 1, ("r", "3", "c"): 2}
        baseline = {("r", "5", "a"): 2, ("r", "4", "b"): 4, ("r", "3", "c"): 2}
        above, below = above_baseline(counts, baseline)
        self.assertEqual(above, [("r", "5", "a", 3, 2)])
        self.assertEqual(below, [("r", "4", "b", 1, 4)])
        # A new cause has no row, so its baseline is 0.
        self.assertEqual(above_baseline({("r", "1", "new"): 1}, {})[0], [("r", "1", "new", 1, 0)])


class LintTest(unittest.TestCase):
    def test_a_local_with_a_descriptor_is_known_only_up_to_the_count_of_scip_typescript(self):
        kind = "local with a descriptor"
        self.assertEqual(unknown_lint(Counter({kind: 13}), Counter({kind: 13}), 0), {})
        self.assertEqual(
            unknown_lint(Counter({kind: 14}), Counter({kind: 13}), 0),
            {f"{kind} above scip-typescript": 14},
        )

    def test_an_unknown_kind_and_a_missing_relationship_target_fail(self):
        unknown = unknown_lint(Counter({"global without information": 2}), Counter(), 1)
        self.assertEqual(
            unknown,
            {"global without information": 2, "relationship target with no information": 1},
        )


if __name__ == "__main__":
    unittest.main()
