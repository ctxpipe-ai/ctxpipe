//! The tests of the command line: the messages and the exit codes that
//! codesearch reads, the atomic output, and the runs with more than one
//! project (ADR-077, decisions 5, 7 and 9). Each test writes its projects to
//! a folder of its own and runs the scip-tsrs binary in it.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use protobuf::Message;
use scip::types::{Index, PositionEncoding};

/// A new empty folder for the test `name`, with the files `files`.
fn project(name: &str, files: &[(&str, &str)]) -> PathBuf {
    let root = Path::new(env!("CARGO_TARGET_TMPDIR"))
        .join("cli")
        .join(name);
    if root.exists() {
        fs::remove_dir_all(&root).unwrap();
    }
    for (path, text) in files {
        let path = root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }
    fs::create_dir_all(&root).unwrap();
    root.canonicalize().unwrap()
}

fn scip_tsrs(cwd: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_scip-tsrs"))
        .args(args)
        .current_dir(cwd)
        .output()
        .unwrap()
}

fn stdout(output: &Output) -> String {
    String::from_utf8_lossy(&output.stdout).into_owned()
}

fn stderr(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

fn read_index(path: &Path) -> Index {
    Index::parse_from_bytes(&fs::read(path).unwrap()).unwrap()
}

fn document_paths(index: &Index) -> Vec<&str> {
    index
        .documents
        .iter()
        .map(|document| document.relative_path.as_str())
        .collect()
}

#[test]
fn a_tsconfig_with_no_inputs_writes_no_index_and_no_diagnostic() {
    let root = project(
        "no-inputs",
        &[
            ("tsconfig.json", r#"{"include": ["src"]}"#),
            ("index.scip", "an earlier index"),
        ],
    );
    let run = scip_tsrs(&root, &["index", "--output", "index.scip", "tsconfig.json"]);
    assert_eq!(run.status.code(), Some(1));
    assert!(stdout(&run).contains(
        r#"error: no files got indexed. To fix this problem, make sure that the TypeScript projects ["tsconfig.json"] contain input files or reference other projects."#
    ));
    // codesearch reads `error TS<code>` as a config that failed to load.
    assert!(!stdout(&run).contains("error TS") && !stderr(&run).contains("error TS"));
    // A failed run does not change the output path and leaves no file.
    assert_eq!(
        fs::read_to_string(root.join("index.scip")).unwrap(),
        "an earlier index"
    );
    assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
}

#[test]
fn a_directory_with_only_a_jsconfig_uses_it() {
    let root = project(
        "jsconfig-directory",
        &[
            ("app/jsconfig.json", "{}"),
            ("app/a.js", "export function a() {}\n"),
        ],
    );
    let run = scip_tsrs(&root, &["index", "app"]);
    assert_eq!(run.status.code(), Some(0), "{}", stdout(&run));
    assert_eq!(
        document_paths(&read_index(&root.join("index.scip"))),
        ["app/a.js"]
    );
}

#[test]
fn a_directory_with_no_tsconfig_is_a_missing_project() {
    let root = project("no-tsconfig", &[("a.ts", "export const a = 1\n")]);
    let run = scip_tsrs(&root, &["index"]);
    assert_eq!(run.status.code(), Some(1));
    assert!(stderr(&run).contains(&format!("- {} (missing tsconfig.json)", root.display())));
    assert!(!root.join("index.scip").exists());
}

#[test]
fn a_config_error_is_a_typescript_diagnostic_and_the_other_projects_continue() {
    let root = project(
        "config-error",
        &[
            ("bad/tsconfig.json", r#"{"compilerOptions": {"outt": "x"}}"#),
            ("bad/bad.ts", "export const bad = 1\n"),
            ("good/tsconfig.json", "{}"),
            ("good/good.ts", "export const good = 1\n"),
        ],
    );
    let run = scip_tsrs(&root, &["index", "bad", "good"]);
    assert_eq!(run.status.code(), Some(0), "{}", stderr(&run));
    assert!(
        stdout(&run)
            .contains("bad/tsconfig.json(1,22): error TS5023: Unknown compiler option 'outt'."),
        "{}",
        stdout(&run)
    );
    assert!(stdout(&run).contains("+ good ("));
    assert!(stdout(&run).contains("done index.scip\n"));
    let index = read_index(&root.join("index.scip"));
    assert_eq!(document_paths(&index), ["good/good.ts"]);
}

#[test]
fn an_option_that_typescript_7_removed_is_a_warning() {
    let root = project(
        "removed-option",
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions": {"target": "es3", "out": "x.js", "keyofStringsOnly": true}}"#,
            ),
            ("a.ts", "export const a = 1\n"),
        ],
    );
    let run = scip_tsrs(&root, &["index"]);
    assert_eq!(
        run.status.code(),
        Some(0),
        "{}{}",
        stdout(&run),
        stderr(&run)
    );
    let warnings = stderr(&run);
    for option in [
        "value 'es3' of the option 'target'",
        "option 'out'",
        "option 'keyofStringsOnly'",
    ] {
        assert!(
            warnings.contains(&format!("TypeScript 7 removed the {option}")),
            "{warnings}"
        );
    }
    assert_eq!(
        document_paths(&read_index(&root.join("index.scip"))),
        ["a.ts"]
    );
}

#[test]
fn a_jsconfig_indexes_the_javascript_files() {
    let root = project(
        "jsconfig",
        &[
            // The defaults of a jsconfig.json win over its own options, as in
            // 0.6.2.
            (
                "jsconfig.json",
                r#"{"compilerOptions": {"allowJs": false}}"#,
            ),
            ("a.js", "export function a() {}\n"),
        ],
    );
    let run = scip_tsrs(&root, &["index", "jsconfig.json"]);
    assert_eq!(run.status.code(), Some(0), "{}", stdout(&run));
    assert_eq!(
        document_paths(&read_index(&root.join("index.scip"))),
        ["a.js"]
    );
}

#[test]
fn a_file_above_the_size_limit_is_skipped() {
    let root = project(
        "max-file-byte-size",
        &[
            ("tsconfig.json", "{}"),
            ("small.ts", "export const s = 1\n"),
            (
                "large.ts",
                &format!("export const l = '{}'\n", "x".repeat(2_000)),
            ),
        ],
    );
    let run = scip_tsrs(&root, &["index", "--max-file-byte-size", "1kb"]);
    assert_eq!(run.status.code(), Some(0));
    assert!(stdout(&run).contains(&format!(
        "info: skipping file '{}' because it has byte size 2.02kb that exceeds the maximum threshold 1000.",
        root.join("large.ts").display()
    )));
    assert_eq!(
        document_paths(&read_index(&root.join("index.scip"))),
        ["small.ts"]
    );
}

#[test]
fn a_bad_command_line_fails_with_no_index() {
    let root = project("bad-command-line", &[("tsconfig.json", "{}"), ("a.ts", "")]);
    for args in [
        &["index", "--max-file-byte-size", "big"][..],
        &["index", "--tsconfig", "tsconfig.json"],
        &["inspect"],
    ] {
        let run = scip_tsrs(&root, args);
        assert_eq!(run.status.code(), Some(1), "{args:?}");
        assert!(!root.join("index.scip").exists(), "{args:?}");
    }
}

/// The checks of `main.test.ts` of 0.6.2 on each index: one document for each
/// path, UTF-16 positions and a language. The fixtures have projects that
/// overlap and project references.
#[test]
fn the_documents_of_a_run_with_references_are_unique() {
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/snapshots/input");
    for (fixture, documents) in [("overlapping-projects", 1), ("package-boundary", 3)] {
        let output = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("cli-{fixture}.scip"));
        let run = scip_tsrs(
            &fixtures.join(fixture),
            &["index", "--output", output.to_str().unwrap()],
        );
        assert_eq!(run.status.code(), Some(0), "{fixture}: {}", stderr(&run));
        let index = read_index(&output);
        let paths: HashSet<&str> = document_paths(&index).into_iter().collect();
        assert_eq!(
            paths.len(),
            index.documents.len(),
            "{fixture}: a path twice"
        );
        assert_eq!(index.documents.len(), documents, "{fixture}");
        for document in &index.documents {
            assert_eq!(
                document.position_encoding.enum_value(),
                Ok(PositionEncoding::UTF16CodeUnitOffsetFromLineStart)
            );
            assert!(!document.language.is_empty());
        }
    }
}

/// `--yarn-workspaces` with Yarn 1: `yarn workspaces list` fails, and the
/// workspaces come from `yarn workspaces info`. The `yarn` of the test writes
/// what Yarn 1 writes.
#[test]
fn yarn_workspaces_fall_back_to_yarn_1() {
    let info = r#"{"type":"log","data":"{\"a\":{\"location\":\"packages/a\"},\"b\":{\"location\":\"packages/b\"}}"}"#;
    let root = project(
        "yarn-1",
        &[
            (
                "bin/yarn",
                &format!(
                    "#!/bin/sh\ncase \"$*\" in\n\"--silent --json workspaces info\") echo '{info}' ;;\n\
                     *) echo 'error Command \"list\" not found.' >&2; exit 1 ;;\nesac\n"
                ),
            ),
            ("packages/a/tsconfig.json", "{}"),
            ("packages/a/a.ts", "export const a = 1\n"),
            ("packages/b/tsconfig.json", "{}"),
            ("packages/b/b.ts", "export const b = 1\n"),
        ],
    );
    let yarn = root.join("bin/yarn");
    let mut permissions = fs::metadata(&yarn).unwrap().permissions();
    std::os::unix::fs::PermissionsExt::set_mode(&mut permissions, 0o755);
    fs::set_permissions(&yarn, permissions).unwrap();
    let path = std::env::join_paths(
        std::iter::once(root.join("bin"))
            .chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
    )
    .unwrap();
    let run = Command::new(env!("CARGO_BIN_EXE_scip-tsrs"))
        .args(["index", "--yarn-workspaces"])
        .current_dir(&root)
        .env("PATH", path)
        .output()
        .unwrap();
    assert_eq!(run.status.code(), Some(0), "{}", stderr(&run));
    assert_eq!(
        document_paths(&read_index(&root.join("index.scip"))),
        ["packages/a/a.ts", "packages/b/b.ts"]
    );
}

/// A workspace flag whose package manager fails stops the run with no index,
/// as in 0.6.2.
#[test]
fn a_failed_workspace_listing_writes_no_index() {
    let root = project("npm-no-manifest", &[]);
    let run = scip_tsrs(&root, &["index", "--npm-workspaces"]);
    assert_eq!(run.status.code(), Some(1));
    assert!(stderr(&run).contains("package.json"), "{}", stderr(&run));
    assert!(!root.join("index.scip").exists());
}

/// The `workspaces` of npm as an object, with braces, a class, and a pattern
/// that a later pattern includes again (`listNpmWorkspaces` of 0.6.2).
/// The projects come in the order of the patterns.
#[test]
fn npm_workspaces_follow_the_patterns_of_npm() {
    let mut files = vec![(
        "package.json".to_owned(),
        r#"{"workspaces": {"packages": ["packages/{a,b}", "!packages/b", "libs/[x]", "packages/b", "!!packages/c"]}}"#
            .to_owned(),
    )];
    for package in ["packages/a", "packages/b", "packages/c", "libs/x", "libs/y"] {
        let name = package.rsplit('/').next().unwrap();
        files.push((
            format!("{package}/package.json"),
            format!(r#"{{"name": "{name}"}}"#),
        ));
        files.push((format!("{package}/tsconfig.json"), "{}".to_owned()));
        files.push((
            format!("{package}/{name}.ts"),
            format!("export const {name} = 1\n"),
        ));
    }
    let files: Vec<(&str, &str)> = files
        .iter()
        .map(|(p, t)| (p.as_str(), t.as_str()))
        .collect();
    let root = project("npm-patterns", &files);
    let run = scip_tsrs(&root, &["index", "--npm-workspaces"]);
    assert_eq!(run.status.code(), Some(0), "{}", stderr(&run));
    assert_eq!(
        document_paths(&read_index(&root.join("index.scip"))),
        [
            "packages/a/a.ts",
            "packages/b/b.ts",
            "libs/x/x.ts",
            "packages/c/c.ts"
        ]
    );
}

/// The last pattern that matches a workspace decides, as in
/// `@npmcli/map-workspaces`. A later pattern includes again only the paths
/// that it matches.
#[test]
fn the_last_npm_pattern_that_matches_decides() {
    for (name, patterns, expected) in [
        (
            "npm-reinclude",
            r#"["packages/*", "!packages/b", "packages/*"]"#,
            &[
                "packages/a/a.ts",
                "packages/b/b.ts",
                "packages/b1/b1.ts",
                "packages/b2/b2.ts",
            ][..],
        ),
        (
            "npm-partial-reinclude",
            r#"["packages/*", "!packages/b*", "packages/b1"]"#,
            &["packages/a/a.ts", "packages/b1/b1.ts"][..],
        ),
    ] {
        let mut files = vec![(
            "package.json".to_owned(),
            format!(r#"{{"workspaces": {patterns}}}"#),
        )];
        for package in ["a", "b", "b1", "b2"] {
            files.push((
                format!("packages/{package}/package.json"),
                format!(r#"{{"name": "{package}"}}"#),
            ));
            files.push((format!("packages/{package}/tsconfig.json"), "{}".to_owned()));
            files.push((
                format!("packages/{package}/{package}.ts"),
                format!("export const {package} = 1\n"),
            ));
        }
        let files: Vec<(&str, &str)> = files
            .iter()
            .map(|(p, t)| (p.as_str(), t.as_str()))
            .collect();
        let root = project(name, &files);
        let run = scip_tsrs(&root, &["index", "--npm-workspaces"]);
        assert_eq!(run.status.code(), Some(0), "{}", stderr(&run));
        assert_eq!(
            document_paths(&read_index(&root.join("index.scip"))),
            expected,
            "{patterns}"
        );
    }
}
