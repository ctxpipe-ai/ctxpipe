//! The cases that the fixtures of scip-typescript 0.6.2 do not show: the
//! additions of ADR-077, decision 9 (the documentation of a base member, and
//! the relationships to the bases that only the checker resolves), and a
//! JavaScript prototype member that a read uses before its write. The test
//! indexes a small project with the scip-tsrs binary and reads the index.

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
        .args(["index", "--tsconfig", "tsconfig.json", "--output"])
        .arg(&output)
        .arg("--cwd")
        .arg(&project)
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
