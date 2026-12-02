//! The snapshot tests (ADR-077, decision 7). The test indexes each project of
//! `tests/snapshots/input/` with the scip-tsrs binary, formats each document
//! in the snapshot format of scip-typescript 0.6.2 (`src/SnapshotTesting.ts`)
//! and compares it with the 0.6.2 output in `tests/snapshots/output/`.
//!
//! A line that is different fails the test, unless
//! `tests/snapshots/known-differences.txt` has it with its class from ADR-077,
//! decision 3. An entry that no difference uses also fails the test.
//!
//! Each index also passes `scip lint` of the pinned scip command-line tool
//! (`scip-cli.txt`, installed by `scripts/install-scip.sh`).
//!
//! The additions (ADR-077, known difference 8 of decision 3) are lines of
//! their own: `addition <field> <value>`. The comparison with 0.6.2 does not
//! read them. `tests/snapshots/additions.txt` has each of them, so that a
//! review sees each addition, and the test fails when they change.
//!
//! `UPDATE_SNAPSHOTS=1` writes the actual outputs to
//! `tests/snapshots/actual/`, with `unexplained.txt` (the differences that the
//! list does not have, as entries of class `?`) and `additions.txt`. It never
//! changes the 0.6.2 outputs.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use protobuf::Message;
use scip::types::{Document, Index, Relationship, SymbolInformation, SymbolRole};
use similar::{ChangeTag, TextDiff};

const STRIP_INDEXER_PREFIX: &str = "scip-typescript npm ";
const FORMAT_OPTIONS_PREFIX: &str = "// format-options:";
/// The marker of a line that shows an addition (known difference 8).
const ADDITION: &str = "addition ";
/// The `scip lint` error of a local symbol that has references and no
/// definition in its document, for example the import of a module that
/// TypeScript 7 does not resolve (known difference 6). As 0.6.2, the indexer
/// writes the `SymbolInformation` of a symbol at its definition. Each global
/// symbol has its information in a document or in the external symbols
/// (ADR-077, decision 9), so this message for a global symbol fails the test.
const LOCAL_WITHOUT_DEFINITION: (&str, &str) = (
    "for symbol local ",
    "but there is no matching SymbolInformation in external symbols or any document",
);
/// The `scip lint` error of a relationship to a symbol that the lint did not
/// see yet. `lintMainPure` of scip 0.10.0 reads the documents from a Go map,
/// in a random order, and checks the relationships of each document before it
/// reads the next document. Thus the same index gets this error for a random
/// subset of the relationships to other documents at each run. The test
/// ignores this error and checks the relationship targets itself
/// (`check_relationship_targets`).
const NO_EARLIER_RELATIONSHIP_TARGET: &str =
    "but couldn't find #2 in external symbols or some other document";

/// One different line of a snapshot: the output file, `-` (only in the 0.6.2
/// output) or `+` (only in the scip-tsrs output), and the line.
type Difference = (String, char, String);

fn snapshots() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/snapshots")
}

#[test]
fn snapshots_match_scip_typescript() {
    let root = snapshots();
    let known = known_differences(&root.join("known-differences.txt"));
    let update = std::env::var("UPDATE_SNAPSHOTS").as_deref() == Ok("1");
    let actual_root = root.join("actual");
    if update && actual_root.exists() {
        fs::remove_dir_all(&actual_root).unwrap();
    }

    check_scip_version();
    let mut differences = Vec::new();
    let mut additions = Vec::new();
    for project in sorted_entries(&root.join("input")) {
        let name = project.file_name().unwrap().to_str().unwrap().to_owned();
        let index = index_project(&project, &name);
        let expected_root = root.join("output").join(&name);
        let mut expected_files: BTreeSet<String> = files_below(&expected_root)
            .into_iter()
            .map(|file| relative(&file, &expected_root))
            .collect();
        assert!(!index.documents.is_empty(), "{name}: empty SCIP index");
        for document in &index.documents {
            let source = fs::read_to_string(project.join(&document.relative_path)).unwrap();
            let obtained = format_snapshot(&source, document);
            let path = format!("{name}/{}", document.relative_path);
            let expected =
                fs::read_to_string(expected_root.join(&document.relative_path)).unwrap_or_default();
            expected_files.remove(&document.relative_path);
            let (compared, file_additions) = split_additions(&obtained);
            additions.extend(
                file_additions
                    .into_iter()
                    .map(|addition| format!("{path} {addition}")),
            );
            differences.extend(line_differences(&path, &expected, &compared));
            if update {
                let file = actual_root.join(&path);
                fs::create_dir_all(file.parent().unwrap()).unwrap();
                fs::write(file, &obtained).unwrap();
            }
        }
        additions.extend(external_symbol_additions(&name, &index));
        // A 0.6.2 output with no scip-tsrs document: each line is missing.
        for file in expected_files {
            let expected = fs::read_to_string(expected_root.join(&file)).unwrap();
            differences.extend(line_differences(&format!("{name}/{file}"), &expected, ""));
        }
    }

    let found: HashSet<&Difference> = differences.iter().collect();
    let unexplained: Vec<&Difference> = differences
        .iter()
        .filter(|difference| !known.contains_key(*difference))
        .collect();
    let unused: Vec<String> = known
        .iter()
        .filter(|(difference, _)| !found.contains(difference))
        .map(|((path, sign, line), class)| format!("{class} {path} {sign}{line}"))
        .collect();
    let unexplained_text: String = unexplained
        .iter()
        .map(|(path, sign, line)| format!("? {path} {sign}{line}\n"))
        .collect();
    let additions_text: String = additions.iter().map(|line| format!("{line}\n")).collect();
    if update {
        fs::create_dir_all(&actual_root).unwrap();
        fs::write(actual_root.join("unexplained.txt"), &unexplained_text).unwrap();
        fs::write(actual_root.join("additions.txt"), &additions_text).unwrap();
    }
    assert!(
        unexplained.is_empty(),
        "{} snapshot lines differ from scip-typescript 0.6.2 and are not in \
         known-differences.txt. Fix the indexer, or add each line with its class \
         from ADR-077, decision 3 (UPDATE_SNAPSHOTS=1 writes them to \
         tests/snapshots/actual/unexplained.txt):\n{unexplained_text}",
        unexplained.len()
    );
    assert!(
        unused.is_empty(),
        "known-differences.txt has entries that no snapshot line uses. Remove them:\n{}",
        unused.join("\n")
    );
    let committed: Vec<String> = fs::read_to_string(root.join("additions.txt"))
        .unwrap()
        .lines()
        .filter(|line| !line.trim().is_empty() && !line.starts_with('#'))
        .map(str::to_owned)
        .collect();
    let changed: String = line_differences(
        "additions.txt",
        &committed.join("\n"),
        &additions.join("\n"),
    )
    .into_iter()
    .map(|(_, sign, line)| format!("{sign}{line}\n"))
    .collect();
    assert!(
        changed.is_empty(),
        "the additions (known difference 8) are not those of \
         tests/snapshots/additions.txt. Check each change, then copy \
         tests/snapshots/actual/additions.txt (UPDATE_SNAPSHOTS=1):\n{changed}"
    );
}

/// The external symbols of an index (ADR-077, decision 9), which 0.6.2 does
/// not write: one addition line for each field, as
/// `<fixture> external <symbol> | <field> <value>`. A documentation entry is
/// a JSON string, so that it is on one line.
fn external_symbol_additions(name: &str, index: &Index) -> Vec<String> {
    let mut lines = Vec::new();
    for info in &index.external_symbols {
        let prefix = format!(
            "{name} external {} |",
            info.symbol.trim_start_matches(STRIP_INDEXER_PREFIX)
        );
        let kind = info
            .kind
            .enum_value()
            .map_or_else(|value| value.to_string(), |kind| format!("{kind:?}"));
        lines.push(format!("{prefix} kind {kind}"));
        lines.push(format!("{prefix} display_name {}", info.display_name));
        for entry in &info.documentation {
            lines.push(format!(
                "{prefix} documentation {}",
                serde_json::to_string(entry).unwrap()
            ));
        }
    }
    lines
}

/// Removes the addition lines from a snapshot. Returns the snapshot that the
/// test compares with 0.6.2, and each addition line, with its prefix
/// removed, after the occurrence line that it belongs to.
fn split_additions(snapshot: &str) -> (String, Vec<String>) {
    let mut compared = String::new();
    let mut additions = Vec::new();
    let mut occurrence = "";
    for line in snapshot.split_inclusive('\n') {
        let content = line
            .strip_prefix("//")
            .map(|rest| rest.trim_start_matches(' '));
        match content.and_then(|rest| rest.strip_prefix(ADDITION)) {
            Some(addition) => {
                additions.push(format!("{} | {}", occurrence.trim(), addition.trim_end()));
            }
            None => {
                if line.starts_with("//") && line.contains(" definition ") {
                    occurrence = line
                        .rsplit_once(" definition ")
                        .map_or(line, |(_, symbol)| symbol);
                }
                compared.push_str(line);
            }
        }
    }
    (compared, additions)
}

/// Indexes one input project with the scip-tsrs binary and checks the index
/// with `scip lint`. The flags come from the fixture, as in `main.test.ts` of
/// scip-typescript 0.6.2: `--infer-tsconfig` when it has no `tsconfig.json`,
/// and the Yarn, pnpm or npm flag of its `package.json`. The `yarn` and the
/// `pnpm` of `tests/snapshots/bin/` list the workspaces.
fn index_project(project: &Path, name: &str) -> Index {
    let output = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("{name}.scip"));
    link_workspace_packages(project, name);
    let manifest: serde_json::Value =
        serde_json::from_slice(&fs::read(project.join("package.json")).unwrap()).unwrap();
    let package_manager = manifest["packageManager"].as_str().unwrap_or("");
    let npm = package_manager.starts_with("npm@");
    let flags = [
        ("--infer-tsconfig", !project.join("tsconfig.json").exists()),
        (
            "--yarn-workspaces",
            !manifest["workspaces"].is_null() && !npm,
        ),
        ("--pnpm-workspaces", package_manager.contains("pnpm")),
        ("--npm-workspaces", npm),
    ];
    let path = std::env::join_paths(
        std::iter::once(snapshots().join("bin"))
            .chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
    )
    .unwrap();
    let run = Command::new(env!("CARGO_BIN_EXE_scip-tsrs"))
        .arg("index")
        .args(flags.iter().filter(|(_, on)| *on).map(|(flag, _)| flag))
        .arg("--output")
        .arg(&output)
        .current_dir(project)
        .env("PATH", path)
        .output()
        .unwrap();
    assert!(
        run.status.success(),
        "{name}: scip-tsrs failed: {}",
        String::from_utf8_lossy(&run.stderr)
    );
    let lint = Command::new("scip")
        .arg("lint")
        .arg(&output)
        .output()
        .unwrap();
    let problems: Vec<String> = [lint.stdout, lint.stderr]
        .iter()
        .flat_map(|bytes| {
            String::from_utf8_lossy(bytes)
                .lines()
                .map(str::to_owned)
                .collect::<Vec<_>>()
        })
        .filter(|line| {
            !line.trim().is_empty()
                && !line.ends_with(NO_EARLIER_RELATIONSHIP_TARGET)
                && !(line.contains(LOCAL_WITHOUT_DEFINITION.0)
                    && line.ends_with(LOCAL_WITHOUT_DEFINITION.1))
        })
        .collect();
    assert!(
        problems.is_empty(),
        "{name}: scip lint found problems:\n{}",
        problems.join("\n")
    );
    let index = Index::parse_from_bytes(&fs::read(&output).unwrap()).unwrap();
    check_relationship_targets(&index, name);
    index
}

/// Fails when a relationship goes to a symbol that has no `SymbolInformation`
/// in a document or in the external symbols. This is the check of
/// `NO_EARLIER_RELATIONSHIP_TARGET` without the random order of `scip lint`.
fn check_relationship_targets(index: &Index, name: &str) {
    let infos = || {
        index
            .documents
            .iter()
            .flat_map(|document| &document.symbols)
            .chain(&index.external_symbols)
    };
    let defined: HashSet<&str> = infos().map(|info| info.symbol.as_str()).collect();
    let missing: Vec<String> = infos()
        .flat_map(|info| {
            info.relationships
                .iter()
                .filter(|relationship| !defined.contains(relationship.symbol.as_str()))
                .map(move |relationship| format!("{} -> {}", info.symbol, relationship.symbol))
        })
        .collect();
    assert!(
        missing.is_empty(),
        "{name}: relationships to a symbol with no information:\n{}",
        missing.join("\n")
    );
}

/// The order of the documents of the `syntax` fixture in the index of
/// scip-typescript 0.6.2 (`scip print --json`). 0.6.2 writes the source files
/// of the config in the order of `program.getSourceFiles()`: a file comes
/// after the files that it imports, not in the order of the file names.
const SYNTAX_DOCUMENT_ORDER: [&str; 31] = [
    "src/ClassWithPrivate.ts",
    "src/accessors.ts",
    "src/class.ts",
    "src/conflicting-const-interface.ts",
    "src/constructor.ts",
    "src/reusable-types.ts",
    "src/decorators.ts",
    "src/destructuring.ts",
    "src/enum.ts",
    "src/function.ts",
    "src/namespace.ts",
    "src/interface.ts",
    "src/import.ts",
    "src/overload.d.ts",
    "src/inheritance.ts",
    "src/issue-45.d.ts",
    "src/local.ts",
    "src/module.d.ts",
    "src/object-literals-arrow-function.ts",
    "src/object-literals-call-signatures.ts",
    "src/object-literals-nested.ts",
    "src/object-literals.ts",
    "src/property-assignment.ts",
    "src/property-assignment-reference.ts",
    "src/string-literals.ts",
    "src/structural-type.ts",
    "src/surrogates.ts",
    "src/symbol-kinds.ts",
    "src/type-alias.ts",
    "src/type-parameter.ts",
    "src/typings.ts",
];

#[test]
fn documents_have_the_order_of_scip_typescript() {
    let index = index_project(&snapshots().join("input/syntax"), "syntax-order");
    let order: Vec<&str> = index
        .documents
        .iter()
        .map(|document| document.relative_path.as_str())
        .collect();
    assert_eq!(order, SYNTAX_DOCUMENT_ORDER);
}

/// Makes the `node_modules` links of the workspace packages of a fixture.
/// The `prepare` script of scip-typescript 0.6.2 makes them with
/// `pnpm install` and `yarn install` before its snapshot tests. Git ignores
/// them.
fn link_workspace_packages(project: &Path, name: &str) {
    // The fixture, the link, and the target of the link.
    const LINKS: [(&str, &str, &str); 3] = [
        (
            "pnpm-workspaces",
            "packages/b/node_modules/@example/a",
            "../../../a",
        ),
        (
            "multi-project",
            "node_modules/@example/a",
            "../../packages/a",
        ),
        (
            "multi-project",
            "node_modules/@example/b",
            "../../packages/b",
        ),
    ];
    for (fixture, link, target) in LINKS {
        let link = project.join(link);
        if fixture == name && fs::symlink_metadata(&link).is_err() {
            fs::create_dir_all(link.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink(target, &link).unwrap();
        }
    }
}

/// Fails unless `scip` on PATH is the version of `scip-cli.txt`.
fn check_scip_version() {
    let pins =
        fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("scip-cli.txt")).unwrap();
    let pinned = pins
        .split("/releases/download/")
        .nth(1)
        .and_then(|rest| rest.split('/').next())
        .unwrap();
    let install = "Install it with `scripts/install-scip.sh <a directory on PATH>`.";
    let run = Command::new("scip")
        .arg("--version")
        .output()
        .unwrap_or_else(|error| panic!("cannot run scip ({error}). {install}"));
    let version = String::from_utf8_lossy(&run.stdout);
    assert_eq!(
        version.trim(),
        format!("scip version {pinned}"),
        "scip on PATH is not the pinned version. {install}"
    );
}

/// The entries of the known differences: `<class> <output file> <-|+><line>`.
/// The class is a number from 1 to 7 (ADR-077, decision 3). An empty line and
/// a line that starts with `#` are not entries.
fn known_differences(file: &Path) -> HashMap<Difference, u8> {
    let mut known = HashMap::new();
    for (number, line) in fs::read_to_string(file).unwrap().lines().enumerate() {
        if line.trim().is_empty() || line.starts_with('#') {
            continue;
        }
        let entry = (|| {
            let (class, rest) = line.split_once(' ')?;
            let class: u8 = class.parse().ok().filter(|class| (1..=7).contains(class))?;
            let (path, rest) = rest.split_once(' ')?;
            let mut chars = rest.chars();
            let sign = chars.next().filter(|sign| matches!(sign, '-' | '+'))?;
            Some(((path.to_owned(), sign, chars.as_str().to_owned()), class))
        })();
        let Some((difference, class)) = entry else {
            panic!(
                "known-differences.txt:{}: not `<class 1-7> <file> <-|+><line>`: {line}",
                number + 1
            );
        };
        known.insert(difference, class);
    }
    known
}

fn line_differences(path: &str, expected: &str, obtained: &str) -> Vec<Difference> {
    TextDiff::from_lines(expected, obtained)
        .iter_all_changes()
        .filter_map(|change| {
            let sign = match change.tag() {
                ChangeTag::Delete => '-',
                ChangeTag::Insert => '+',
                ChangeTag::Equal => return None,
            };
            let line = change.value().trim_end_matches('\n').to_owned();
            Some((path.to_owned(), sign, line))
        })
        .collect()
}

fn sorted_entries(directory: &Path) -> Vec<PathBuf> {
    let mut entries: Vec<PathBuf> = fs::read_dir(directory)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    entries.sort();
    entries
}

fn files_below(directory: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    for entry in sorted_entries(directory) {
        if entry.is_dir() {
            files.extend(files_below(&entry));
        } else {
            files.push(entry);
        }
    }
    files
}

fn relative(file: &Path, root: &Path) -> String {
    file.strip_prefix(root)
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned()
}

#[test]
fn a_known_difference_needs_a_class() {
    let file = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("no-class.txt");
    fs::write(&file, "syntax/src/a.ts -// a line\n").unwrap();
    let result = std::panic::catch_unwind(|| known_differences(&file));
    assert!(result.is_err());
    fs::write(&file, "# a comment\n3 syntax/src/a.ts -// a line\n").unwrap();
    let known = known_differences(&file);
    let line = ("syntax/src/a.ts".to_owned(), '-', "// a line".to_owned());
    assert_eq!(known.get(&line), Some(&3));
}

/// A position or a range of the snapshot format, in UTF-16 code units.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct Range {
    start: (i32, i32),
    end: (i32, i32),
}

impl Range {
    fn from_scip(range: &[i32]) -> Option<Range> {
        match *range {
            [line, start, end] => Some(Range {
                start: (line, start),
                end: (line, end),
            }),
            [start_line, start, end_line, end] => Some(Range {
                start: (start_line, start),
                end: (end_line, end),
            }),
            _ => None,
        }
    }
}

/// The format options of a fixture (`parseOptions` of `SnapshotTesting.ts`).
#[derive(Default)]
struct FormatOptions {
    show_docs: bool,
    show_kinds: bool,
    show_ranges: bool,
}

/// `parseOptions` of `SnapshotTesting.ts`: the options of the first
/// `// format-options:` line.
fn parse_options(lines: &[&str]) -> FormatOptions {
    let mut options = FormatOptions::default();
    let Some(line) = lines
        .iter()
        .find(|line| line.starts_with(FORMAT_OPTIONS_PREFIX))
    else {
        return options;
    };
    for option in line[FORMAT_OPTIONS_PREFIX.len()..].trim().split(',') {
        match option.trim() {
            "showDocs" => options.show_docs = true,
            "showKinds" => options.show_kinds = true,
            "showRanges" => options.show_ranges = true,
            other => panic!("Invalid format option: {other}"),
        }
    }
    options
}

fn symbol_name(symbol: &str) -> &str {
    symbol.strip_prefix(STRIP_INDEXER_PREFIX).unwrap_or(symbol)
}

fn is_definition(roles: i32) -> bool {
    roles & SymbolRole::Definition as i32 > 0
}

fn spaces(count: i32) -> String {
    " ".repeat(count.max(0) as usize)
}

/// The first 40 UTF-16 code units of a line, and `...` when the line is
/// longer. As in JavaScript, a cut in a surrogate pair leaves a lone
/// surrogate, and the UTF-8 encoder writes U+FFFD for it.
fn truncate_utf16(line: &str) -> String {
    let units: Vec<u16> = line.encode_utf16().collect();
    if units.len() <= 40 {
        return line.to_owned();
    }
    String::from_utf16_lossy(&units[..40]) + "..."
}

/// `pushDoc` of `formatSnapshot`: the kind, the documentation and the
/// relationships of a symbol, after its occurrence. The additions of
/// known difference 8 come after the kind, under the same option.
fn push_doc(out: &mut String, options: &FormatOptions, prefix: &str, info: &SymbolInformation) {
    if options.show_kinds {
        out.push_str(prefix);
        out.push_str(&format!("kind {:?}", info.kind.enum_value_or_default()));
        if !info.display_name.is_empty() {
            out.push_str(prefix);
            out.push_str(&format!("{ADDITION}display_name {}", info.display_name));
        }
        if !info.enclosing_symbol.is_empty() {
            out.push_str(prefix);
            out.push_str(&format!(
                "{ADDITION}enclosing_symbol {}",
                symbol_name(&info.enclosing_symbol)
            ));
        }
    }
    if options.show_docs {
        for documentation in &info.documentation {
            for (index, line) in documentation.split('\n').enumerate() {
                out.push_str(prefix);
                out.push_str(if index == 0 {
                    "documentation "
                } else {
                    "            > "
                });
                out.push_str(&truncate_utf16(line));
            }
        }
    }
    let mut relationships: Vec<&Relationship> = info.relationships.iter().collect();
    relationships.sort_by(|a, b| a.symbol.cmp(&b.symbol));
    for relationship in relationships {
        out.push_str(prefix);
        out.push_str("relationship");
        if relationship.is_implementation {
            out.push_str(" implementation");
        }
        if relationship.is_reference {
            out.push_str(" reference");
        }
        if relationship.is_type_definition {
            out.push_str(" type_definition");
        }
        out.push(' ');
        out.push_str(symbol_name(&relationship.symbol));
    }
}

/// `formatSnapshot` of scip-typescript 0.6.2 (`src/SnapshotTesting.ts` of the
/// npm package), without external symbols, as `main.test.ts` calls it.
fn format_snapshot(source: &str, document: &Document) -> String {
    let lines: Vec<&str> = source.split('\n').collect();
    let options = parse_options(&lines);
    let symbol_table: HashMap<&str, &SymbolInformation> = document
        .symbols
        .iter()
        .map(|info| (info.symbol.as_str(), info))
        .collect();

    let mut symbols_with_definitions = HashSet::new();
    let mut enclosing_ranges = Vec::new();
    for occurrence in &document.occurrences {
        if is_definition(occurrence.symbol_roles) {
            symbols_with_definitions.insert(occurrence.symbol.as_str());
        }
        if options.show_ranges
            && let Some(range) = Range::from_scip(&occurrence.enclosing_range)
        {
            enclosing_ranges.push((range, occurrence.symbol.as_str()));
        }
    }
    // The range that starts first; at the same range, the one that ends last.
    enclosing_ranges.sort_by(|a, b| a.0.cmp(&b.0).then(b.0.end.0.cmp(&a.0.end.0)));
    let mut starts: Vec<Vec<(Range, &str)>> = vec![Vec::new(); lines.len()];
    let mut ends: Vec<Vec<(Range, &str)>> = vec![Vec::new(); lines.len()];
    for &(range, symbol) in &enclosing_ranges {
        starts[range.start.0 as usize].push((range, symbol));
        ends[range.end.0 as usize].insert(0, (range, symbol));
    }

    let mut out = format!("// language {}\n", document.language);
    let mut emitted_docs: HashSet<&str> = HashSet::new();
    // `pushDoc`: the information of a definition, or of a symbol that has
    // no definition in the document, once for each symbol.
    let mut push_doc_once =
        |out: &mut String, range: Range, symbol: &'_ str, definition: bool, start_of_line: bool| {
            if emitted_docs.contains(symbol)
                || (!definition && symbols_with_definitions.contains(symbol))
            {
                out.push('\n');
                return;
            }
            let info = symbol_table.get(symbol).copied();
            if let Some(info) = info {
                emitted_docs.insert(info.symbol.as_str());
            }
            let mut prefix = String::from("\n//");
            if !start_of_line {
                prefix.push_str(&spaces(range.start.1 - 2));
            }
            if let Some(info) = info {
                push_doc(out, &options, &prefix, info);
            }
            out.push('\n');
        };
    let push_enclosing_range = |out: &mut String, range: Range, symbol: &str, end: bool| {
        out.push_str("//");
        out.push_str(&spaces((range.start.1 - 2).max(1)));
        out.push(if range.start.1 < 2 {
            '<'
        } else if end {
            '^'
        } else {
            '⌄'
        });
        out.push_str(if end { " end " } else { " start " });
        out.push_str("enclosing_range ");
        out.push_str(symbol_name(symbol));
        out.push('\n');
    };

    let mut occurrences: Vec<_> = document.occurrences.iter().collect();
    occurrences.sort_by_key(|occurrence| Range::from_scip(&occurrence.range).unwrap());
    let mut next = 0;
    for (line_number, line) in lines.iter().enumerate() {
        // An occurrence at 0:0 to 0:0 (the file) goes above the first line.
        if next == 0
            && let Some(occurrence) = occurrences.first()
        {
            let range = Range::from_scip(&occurrence.range).unwrap();
            if range.start.1 == 0 && range.end.1 == 0 {
                let definition = is_definition(occurrence.symbol_roles);
                out.push_str("// < ");
                out.push_str(if definition {
                    "definition"
                } else {
                    "reference"
                });
                out.push(' ');
                out.push_str(symbol_name(&occurrence.symbol));
                push_doc_once(&mut out, range, &occurrence.symbol, definition, true);
                out.push('\n');
                next += 1;
            }
        }
        if options.show_ranges {
            for &(range, symbol) in &starts[line_number] {
                push_enclosing_range(&mut out, range, symbol, false);
            }
        }
        out.push_str(line);
        out.push('\n');
        while let Some(occurrence) = occurrences.get(next) {
            let range = Range::from_scip(&occurrence.range).unwrap();
            if range.start.0 != line_number as i32 {
                break;
            }
            next += 1;
            assert_eq!(range.start.0, range.end.0, "a multi-line occurrence");
            out.push_str("//");
            let start_of_line = range.start.1 == 0;
            if !start_of_line && range.start.1 > 2 {
                out.push_str(&spaces(range.start.1 - 2));
            }
            let carets = range.end.1 - range.start.1 - i32::from(start_of_line);
            assert!(carets >= 0, "negative length occurrence");
            out.push_str(&"^".repeat(carets as usize));
            let definition = is_definition(occurrence.symbol_roles);
            out.push_str(if definition {
                " definition "
            } else {
                " reference "
            });
            out.push_str(&symbol_name(&occurrence.symbol).replacen('\n', "|", 1));
            push_doc_once(
                &mut out,
                range,
                &occurrence.symbol,
                definition,
                start_of_line,
            );
            for diagnostic in &occurrence.diagnostics {
                let indent = spaces(range.start.1 - 2);
                out.push_str(&format!(
                    "//{indent}diagnostic {:?}:\n",
                    diagnostic.severity.enum_value_or_default()
                ));
                if !diagnostic.message.is_empty() {
                    for message_line in diagnostic.message.split('\n') {
                        out.push_str(&format!("//{indent}> {message_line}\n"));
                    }
                }
            }
        }
        if options.show_ranges {
            for &(range, symbol) in &ends[line_number] {
                push_enclosing_range(&mut out, range, symbol, true);
            }
        }
    }
    out
}
