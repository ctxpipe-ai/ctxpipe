//! The cases that the fixtures of scip-typescript 0.6.2 do not show: the
//! additions of ADR-077, decision 9 (the documentation of a base member, and
//! the relationships to the bases that only the checker resolves), and a
//! JavaScript prototype member that a read uses before its write, and the
//! external symbols of a run with two projects. The test indexes small
//! projects with the scip-tsrs binary and reads the index.

use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::OnceLock;

use protobuf::Message;
use scip::types::{Index, SymbolInformation};

const SOURCE: &str = r#"export class Base {
  /** The documentation of the base. */
  run(): void {}
  /** The documentation of the base stop. */
  stop(): void {}
}

export class Child extends Base {
  run(): void {}
  /** The own documentation wins. */
  stop(): void {}
}

export interface Contract {
  /** The documentation of the interface. */
  run(): void
}

export class Implementation implements Contract {
  run(): void {}
}

type BaseAlias = Base

export interface Viewer extends BaseAlias {
  run(): void
}

function mixin<T extends new (...args: any[]) => object>(base: T) {
  return class extends base {}
}

export class Mixed extends mixin(Base) {
  run(): void {}
}
"#;

/// A read of a prototype member before the write that declares it.
const PROTOTYPE_SOURCE: &str = r#"export function Connection() {}

export function read() {
  return Connection.prototype.version
}

Connection.prototype.version = 1
"#;

/// The index of the project, made once for all tests.
fn index() -> &'static Index {
    static INDEX: OnceLock<Index> = OnceLock::new();
    INDEX.get_or_init(make_index)
}

fn make_index() -> Index {
    let project = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("additions-project");
    fs::create_dir_all(&project).unwrap();
    fs::write(project.join("index.ts"), SOURCE).unwrap();
    fs::write(project.join("prototype.js"), PROTOTYPE_SOURCE).unwrap();
    fs::write(
        project.join("package.json"),
        r#"{"name": "additions", "version": "1.0.0"}"#,
    )
    .unwrap();
    fs::write(
        project.join("tsconfig.json"),
        r#"{"compilerOptions": {"strict": true, "allowJs": true}, "files": ["index.ts", "prototype.js"]}"#,
    )
    .unwrap();
    let output = project.join("index.scip");
    let run = Command::new(env!("CARGO_BIN_EXE_scip-tsrs"))
        .args(["index", "--output"])
        .arg(&output)
        .current_dir(&project)
        .output()
        .unwrap();
    assert!(
        run.status.success(),
        "scip-tsrs failed: {}",
        String::from_utf8_lossy(&run.stderr)
    );
    Index::parse_from_bytes(&fs::read(&output).unwrap()).unwrap()
}

fn info<'a>(index: &'a Index, descriptors: &str) -> &'a SymbolInformation {
    let symbol = format!("scip-typescript npm additions 1.0.0 `index.ts`/{descriptors}");
    index
        .documents
        .iter()
        .flat_map(|document| &document.symbols)
        .find(|info| info.symbol == symbol)
        .unwrap_or_else(|| panic!("no symbol information for {symbol}"))
}

/// The JSDoc comment: the entries of `documentation` after the hover text.
fn comment(info: &SymbolInformation) -> &[String] {
    &info.documentation[1..]
}

fn relationships(info: &SymbolInformation) -> Vec<String> {
    let mut relationships: Vec<String> = info
        .relationships
        .iter()
        .map(|relationship| {
            let descriptors = relationship.symbol.rsplit('/').next().unwrap();
            format!(
                "{descriptors} implementation={} reference={}",
                relationship.is_implementation, relationship.is_reference
            )
        })
        .collect();
    relationships.sort();
    relationships
}

#[test]
fn a_member_without_jsdoc_gets_the_documentation_of_the_base_member() {
    let index = index();
    assert_eq!(
        comment(info(index, "Child#run().")),
        ["The documentation of the base."]
    );
    assert_eq!(
        comment(info(index, "Child#stop().")),
        ["The own documentation wins."]
    );
    assert_eq!(
        comment(info(index, "Implementation#run().")),
        ["The documentation of the interface."]
    );
}

#[test]
fn the_checker_resolves_bases_that_the_heritage_clause_does_not_name() {
    let index = index();
    // `extends BaseAlias`: the heritage clause names a type alias.
    assert_eq!(
        relationships(info(index, "Viewer#run().")),
        ["Base#run(). implementation=true reference=true"]
    );
    // `extends mixin(Base)`: the heritage clause is a call.
    assert_eq!(
        relationships(info(index, "Mixed#")),
        ["Base# implementation=true reference=false"]
    );
    assert_eq!(
        relationships(info(index, "Mixed#run().")),
        ["Base#run(). implementation=true reference=true"]
    );
}

#[test]
fn every_definition_has_a_display_name() {
    let index = index();
    assert_eq!(info(index, "Mixed#run().").display_name, "run");
    assert_eq!(info(index, "").display_name, "index.ts");
}

#[test]
fn a_read_before_the_prototype_write_references_the_member() {
    let index = index();
    let document = index
        .documents
        .iter()
        .find(|document| document.relative_path == "prototype.js")
        .unwrap();
    let member = "scip-typescript npm additions 1.0.0 `prototype.js`/Connection().version.";
    let roles: Vec<(i32, i32)> = document
        .occurrences
        .iter()
        .filter(|occurrence| occurrence.symbol == member)
        .map(|occurrence| (occurrence.range[0], occurrence.symbol_roles))
        .collect();
    // The read on line 3 and the definition on line 6 (0-based).
    assert_eq!(roles, [(3, 0), (6, 1)]);
}

/// Indexes the projects `app` and `lib` in the order of `projects`. `app`
/// imports `lib/lib.ts`, which only `lib` indexes, and `extra.ts`, which no
/// project indexes. Each project has its own `package.json`, so that a file
/// has the same symbols in each project (`Packages.ts` of 0.6.2).
fn index_two_projects(name: &str, projects: [&str; 2]) -> Index {
    let root = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(name);
    for (file, text) in [
        ("package.json", r#"{"name": "two", "version": "1.0.0"}"#),
        ("app/package.json", r#"{"name": "app", "version": "1.0.0"}"#),
        ("lib/package.json", r#"{"name": "lib", "version": "1.0.0"}"#),
        (
            "app/app.ts",
            "import { helper } from '../lib/lib'\nimport { extra } from '../extra'\n\
             export const list: number[] = []\nlist.push(helper(extra))\n",
        ),
        ("app/tsconfig.json", r#"{"files": ["app.ts"]}"#),
        (
            "lib/lib.ts",
            "/** Doubles a number. */\nexport function helper(value: number): number {\n  return value * 2\n}\n",
        ),
        ("lib/tsconfig.json", r#"{"files": ["lib.ts"]}"#),
        (
            "extra.ts",
            "/** A value that no project indexes. */\nexport const extra = 1\n",
        ),
    ] {
        let path = root.join(file);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }
    let output = root.join("index.scip");
    let run = Command::new(env!("CARGO_BIN_EXE_scip-tsrs"))
        .args(["index", projects[0], projects[1], "--output"])
        .arg(&output)
        .current_dir(&root)
        .output()
        .unwrap();
    assert!(
        run.status.success(),
        "scip-tsrs failed: {}",
        String::from_utf8_lossy(&run.stderr)
    );
    Index::parse_from_bytes(&fs::read(&output).unwrap()).unwrap()
}

#[test]
fn the_external_symbols_are_the_references_that_no_document_defines() {
    let index = index_two_projects("external-app-first", ["app", "lib"]);
    let external: Vec<&str> = index
        .external_symbols
        .iter()
        .map(|info| info.symbol.as_str())
        .collect();
    // `lib` defines `helper` after `app` refers to it, so it is not external.
    assert!(!external.iter().any(|symbol| symbol.contains("helper")));
    let extra = index
        .external_symbols
        .iter()
        .find(|info| info.symbol == "scip-typescript npm two 1.0.0 `extra.ts`/extra.")
        .expect("the symbol of a file that no project indexes is external");
    assert_eq!(extra.display_name, "extra");
    assert_eq!(
        extra.documentation,
        [
            "```ts\nvar extra: 1\n```",
            "A value that no project indexes."
        ]
    );
    let push = index
        .external_symbols
        .iter()
        .find(|info| info.symbol.ends_with("/Array#push()."))
        .expect("a symbol of a library file is external");
    assert_eq!(push.display_name, "push");
    assert_eq!(
        push.documentation[0],
        "```ts\n(method) push(...items: T[]): number\n```"
    );
    // The symbols are in symbol order, so the order of the projects does not
    // change them.
    let mut sorted = external.clone();
    sorted.sort();
    assert_eq!(external, sorted);
    let lib_first = index_two_projects("external-lib-first", ["lib", "app"]);
    assert_eq!(index.external_symbols, lib_first.external_symbols);
}
