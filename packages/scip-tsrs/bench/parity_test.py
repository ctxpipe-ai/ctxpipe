"""Tests of the rules of parity.py. run.sh --parity runs them before the
report: python3 bench/parity_test.py"""

import unittest
from collections import Counter

import os
import tempfile

from parity import Source, baseline_changes, classify, digest, lint_completed, unknown_lint

PACKAGE = "scip-typescript npm p 1.0.0 "


def item(path, line, first, last, role, typescript, tsrs):
    return {"path": path, "range": [line, first, last], "role": role, "typescript": typescript, "tsrs": tsrs, "count": 1}


def run(lines, entry):
    return classify(entry, Source(lines))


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

    def test_a_deleted_definition_of_a_require_binding_is_open(self):
        lines = ['const { foo } = require("./a");']
        deleted = item("b.js", 0, 8, 11, 1, "local@[0, 8, 11]", None)
        self.assertTrue(run(lines, deleted)[0].startswith("open"))

    def test_a_member_access_to_a_symbol_of_another_name_is_not_class_4(self):
        lines = ["obj.foo();"]
        entry = item("a.js", 0, 4, 7, 0, PACKAGE + "`a.js`/T#foo().", PACKAGE + "`a.js`/T#bar().")
        self.assertTrue(run(lines, entry)[0].startswith("open"))
        same_name = {**entry, "tsrs": PACKAGE + "`b.js`/U#foo()."}
        self.assertEqual(run(lines, same_name), ("4", "a member access"))

    def test_a_prototype_member_definition_is_class_4(self):
        lines = ["Object.defineProperty(", "\tElement.prototype,", "\t'attributes',"]
        entry = item("a.jsx", 2, 1, 13, 1, None, "scip-typescript npm typescript 6.0.3 lib/`lib.dom.d.ts`/Element.attributes.")
        self.assertEqual(run(lines, entry), ("4", "a prototype member"))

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


class NameTest(unittest.TestCase):
    def test_a_constructor_and_an_accessor_have_the_name_of_their_member(self):
        lines = ['const tc = require("./t");', "new Plugin(); tc.run(); this.request = 1;"]
        plugin = item("a.js", 1, 4, 10, 0, PACKAGE + "`p.js`/Plugin#`<constructor>`().", None)
        self.assertEqual(run(lines, plugin)[0], "5")
        getter = item("a.js", 1, 29, 36, 0, None, PACKAGE + "`l.js`/L#`<get>request`().")
        self.assertEqual(run(lines, getter), ("4", "a member access"))
        # `tc` binds the module: 0.6.2 gives the file, TypeScript 7 the local.
        module = item("a.js", 1, 14, 16, 0, PACKAGE + "`t.js`/", "local@[0, 6, 8]")
        self.assertEqual(run(lines, module), ("4", "a name that `require` binds"))
        # 0.6.2 gives the exported value of the module, `module.exports = run`.
        value = {**module, "typescript": PACKAGE + "`t.js`/run()."}
        self.assertEqual(run(lines, value), ("4", "a name that `require` binds"))
        # A declaration of another file is not a cause.
        other = {**module, "typescript": PACKAGE + "`u.js`/run().", "tsrs": None}
        self.assertNotEqual(run(lines, other)[0], "4")


class PrototypeTest(unittest.TestCase):
    def test_only_the_member_of_a_prototype_is_a_prototype_member(self):
        lines = ["const foo = obj.prototype;", "String.prototype.cap = 1;"]
        deleted = item("a.js", 0, 6, 9, 1, PACKAGE + "`a.js`/foo.", None)
        self.assertTrue(run(lines, deleted)[0].startswith("open"))
        member = item("a.js", 1, 17, 20, 1, None, "scip-typescript npm typescript 6.0.3 lib/`lib.es5.d.ts`/String.cap.")
        self.assertEqual(run(lines, member), ("4", "a prototype member"))


class CommonJsTest(unittest.TestCase):
    def test_an_export_assignment_is_class_4(self):
        lines = ["module.exports.Parser = SyntaxParser;"]
        entry = item("a.js", 0, 15, 21, 0, PACKAGE + "`a.js`/SyntaxParser#", "local 9")
        self.assertEqual(run(lines, entry), ("4", "a CommonJS export assignment"))

    def test_the_local_of_a_require_destructuring_is_class_4(self):
        lines = ["const {", "\t_close,", '} = require("./syntax").parser;', "_close();"]
        entry = item("a.js", 3, 0, 6, 0, PACKAGE + "`syntax-parser.js`/close.", "local@[1, 1, 7]")
        self.assertEqual(run(lines, entry), ("4", "a name that `require` binds"))


class BaselineTest(unittest.TestCase):
    def test_other_differences_than_the_baseline_fail_also_with_the_same_count(self):
        old = [item("a.ts", 0, 0, 1, 0, "x", "y")]
        new = [item("a.ts", 1, 0, 1, 0, "x", "y")]
        baseline = {("r", "5", "a"): (1, digest(old))}
        self.assertEqual(baseline_changes({("r", "5", "a"): (1, digest(old))}, baseline), [])
        self.assertEqual(baseline_changes({("r", "5", "a"): (1, digest(new))}, baseline), [("r", "5", "a", 1, 1)])
        # The checkout of tanstack-query takes the newest svelte, so a release of
        # svelte alone is no other difference. Another library is one.
        def symbols(library, version):
            return [item("a.ts", 0, 0, 1, 0, f"scip-typescript npm {library} {version} index.d.ts/A#", None)]

        self.assertEqual(digest(symbols("svelte", "5.61.0")), digest(symbols("svelte", "5.63.0")))
        self.assertNotEqual(digest(symbols("svelte", "5.61.0")), digest(symbols("typescript", "5.61.0")))
        self.assertNotEqual(digest(symbols("typescript", "6.0.3")), digest(symbols("typescript", "6.0.4")))
        # A cause with no row has a baseline of 0, and a row with no
        # differences now also fails.
        self.assertEqual(baseline_changes({("r", "1", "b"): (2, "d")}, {}), [("r", "1", "b", 2, 0)])
        self.assertEqual(baseline_changes({}, baseline), [("r", "5", "a", 0, 1)])


class LintTest(unittest.TestCase):
    def test_a_lint_that_did_not_end_normally_is_not_complete(self):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "lint.exit")
            self.assertFalse(lint_completed(path, []))
            for status, messages, completed in [("0", [], True), ("1", ["error: x"], True), ("1", [], False), ("137", ["error: x"], False)]:
                with open(path, "w", encoding="utf-8") as file:
                    file.write(status + "\n")
                self.assertEqual(lint_completed(path, messages), completed, status)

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
