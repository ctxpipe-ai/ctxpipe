//! Compares the occurrences of two SCIP indexes by (document, range, role).
//!
//! Usage: `scip_diff <reference.scip> <candidate.scip> [--source-root <dir>]
//! [--characters] [--fallback-locals] [--causes typescript|python]
//! [--strip-module-prefix <prefix>] [--ignore-project-package]
//! [--differences <file>]`
//!
//! For each key, the symbols of the reference that the candidate has are
//! "same". A reference symbol with no match at a key where the candidate has
//! another unmatched symbol is "different". Other reference symbols are
//! "missing", and other candidate symbols are "extra".
//!
//! The options:
//!
//! - `--characters` changes the columns of both indexes to characters with
//!   the source text under `--source-root`. A document declares its column
//!   unit; a document that declares none has UTF-16 columns (pyright and
//!   scip-python). Without it, the columns stay as written.
//! - `--fallback-locals` counts the fallback locals of each index: a `local N`
//!   with no definition in its document. It also gives the counts of the
//!   "named" occurrences, without the fallback locals of the reference, and
//!   the sample then takes only keys where the reference names a symbol.
//! - `--strip-module-prefix <prefix>` removes the prefix from the module name
//!   of each reference symbol (`` `src.pkg.mod`/X# `` becomes
//!   `` `pkg.mod`/X# ``). scip-python names a module by its path from the
//!   project root, and pyrefly by its import name: in a `src/` layout, the
//!   prefix is `src.`.
//! - `--ignore-project-package` writes `. .` as the name and the version of the
//!   project package of each index: the package of the symbols that the
//!   index defines. The two indexers can read another project name or
//!   version (scip-python takes the Git commit when `pyproject.toml` has no
//!   version, and it reads no name from a file that its TOML parser refuses).
//!   The other packages, for example the standard library, stay.
//! - `--causes python` gives the cause classes of Python symbols. The default
//!   `typescript` gives the classes of TypeScript symbols.
//! - `--differences <file>` writes each differing key to the file as one JSON
//!   line, for a report that classifies the differences.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::rc::Rc;

use anyhow::{Context as _, Result};
use protobuf::Message;
use scip::types::{Document, Index, PositionEncoding};

/// The document path, the range and the role of an occurrence. The keys of
/// one document share one path, so the memory stays in proportion to the
/// size of the index, also when an untrusted index has a long path.
type Key = (Rc<str>, Vec<i32>, i32);

#[derive(Clone, Copy, PartialEq)]
enum Causes {
    TypeScript,
    Python,
}

struct Options {
    source_root: Option<PathBuf>,
    characters: bool,
    /// The prefixes to remove, longest first.
    strip_module_prefixes: Vec<String>,
    ignore_project_package: bool,
    fallback_locals: bool,
    causes: Causes,
    differences: Option<PathBuf>,
}

struct Loaded {
    occurrences: HashMap<Key, BTreeSet<String>>,
    documents: usize,
    total: usize,
    fallback_locals: usize,
}

/// The column unit of a document.
#[derive(Clone, Copy, PartialEq)]
enum Unit {
    Utf8,
    Utf16,
    Utf32,
}

fn unit_of(document: &Document) -> Unit {
    match document.position_encoding.enum_value_or_default() {
        PositionEncoding::UTF8CodeUnitOffsetFromLineStart => Unit::Utf8,
        PositionEncoding::UTF32CodeUnitOffsetFromLineStart => Unit::Utf32,
        _ => Unit::Utf16,
    }
}

/// Changes a column in `unit` to a character column on `line`.
fn to_chars(line: &str, unit: Unit, column: i32) -> i32 {
    if unit == Unit::Utf32 || line.is_ascii() {
        return column;
    }
    let mut seen = 0i32;
    for (chars, c) in line.chars().enumerate() {
        if seen >= column {
            return chars as i32;
        }
        seen += match unit {
            Unit::Utf8 => c.len_utf8() as i32,
            _ => c.len_utf16() as i32,
        };
    }
    line.chars().count() as i32 + (column - seen).max(0)
}

/// A `local N` that has no definition in its document. Locals with a
/// definition have the name `local@<range>` after `load`.
fn is_fallback_local(symbol: &str) -> bool {
    symbol.starts_with("local ")
}

/// Reads the lines of a source file. The document path comes from an index,
/// and an index can come from an untrusted indexer. Thus the path must be a
/// relative path to a regular file inside `root`, also after the symbolic
/// links resolve.
fn read_lines(root: &Path, path: &str) -> Result<Vec<String>> {
    let relative = Path::new(path);
    if relative
        .components()
        .any(|part| !matches!(part, Component::Normal(_) | Component::CurDir))
    {
        anyhow::bail!("{path}: not a relative path inside the source root");
    }
    let base = root
        .canonicalize()
        .with_context(|| format!("read {}", root.display()))?;
    let full = base
        .join(relative)
        .canonicalize()
        .with_context(|| format!("read the source text of {path}"))?;
    if !full.starts_with(&base) || !fs::metadata(&full)?.is_file() {
        anyhow::bail!("{path}: not a regular file inside the source root");
    }
    let text =
        fs::read_to_string(&full).with_context(|| format!("read the source text of {path}"))?;
    Ok(text.lines().map(str::to_owned).collect())
}

/// The range in its 3-element form when it is on one line.
fn single_line(range: Vec<i32>) -> Vec<i32> {
    if range.len() == 4 && range[0] == range[2] {
        vec![range[0], range[1], range[3]]
    } else {
        range
    }
}

/// Reads the occurrences of an index. With `characters`, the columns change
/// to characters with the source text under that root.
fn load(index: &Index, characters: Option<&Path>) -> Result<Loaded> {
    let mut occurrences: HashMap<Key, BTreeSet<String>> = HashMap::new();
    let mut total = 0;
    let mut fallback_locals = 0;
    for document in &index.documents {
        let path: Rc<str> = Rc::from(document.relative_path.as_str());
        let unit = unit_of(document);
        let text = match characters {
            Some(root) if unit != Unit::Utf32 => read_lines(root, &document.relative_path)?,
            _ => Vec::new(),
        };
        // The range with its columns in characters when `characters` is set,
        // else the range as written.
        let in_characters = |range: &[i32]| -> Vec<i32> {
            let mut range = range.to_vec();
            if characters.is_some() {
                let line = |n: i32| text.get(n as usize).map(String::as_str).unwrap_or("");
                let end_line = if range.len() == 4 { range[2] } else { range[0] };
                let last = range.len() - 1;
                range[1] = to_chars(line(range[0]), unit, range[1]);
                range[last] = to_chars(line(end_line), unit, range[last]);
            }
            range
        };
        // Local numbers depend on the visit order. Name a local by the range
        // of its definition in the document instead.
        let mut locals: HashMap<&str, String> = HashMap::new();
        // SCIP gives a range in 3 or 4 elements. The index can come from an
        // untrusted indexer, and a local takes its name from the range of
        // its definition, so a longer range stops the run.
        if let Some(occurrence) = document
            .occurrences
            .iter()
            .find(|occurrence| !matches!(occurrence.range.len(), 3 | 4))
        {
            anyhow::bail!(
                "{}: a range of {} elements; SCIP gives 3 or 4",
                document.relative_path.chars().take(200).collect::<String>(),
                occurrence.range.len()
            );
        }
        for occurrence in &document.occurrences {
            if occurrence.symbol.starts_with("local ") && occurrence.symbol_roles & 1 == 1 {
                locals
                    .entry(occurrence.symbol.as_str())
                    .or_insert_with(|| format!("local@{:?}", in_characters(&occurrence.range)));
            }
        }
        for occurrence in &document.occurrences {
            total += 1;
            let symbol = match locals.get(occurrence.symbol.as_str()) {
                Some(local) => local.clone(),
                _ => occurrence.symbol.clone(),
            };
            if is_fallback_local(&symbol) {
                fallback_locals += 1;
            }
            let range = single_line(in_characters(&occurrence.range));
            let role = occurrence.symbol_roles & 1;
            occurrences
                .entry((Rc::clone(&path), range, role))
                .or_default()
                .insert(symbol);
        }
    }
    Ok(Loaded {
        occurrences,
        documents: index.documents.len(),
        total,
        fallback_locals,
    })
}

#[derive(Default, Debug, PartialEq)]
struct Counts {
    same: usize,
    different: usize,
    missing: usize,
    extra: usize,
}

impl Counts {
    fn add(&mut self, other: &Counts) {
        self.same += other.same;
        self.different += other.different;
        self.missing += other.missing;
        self.extra += other.extra;
    }

    fn reference_total(&self) -> usize {
        self.same + self.different + self.missing
    }
}

/// One differing key: the symbols that only the reference has, the symbols
/// that only the candidate has, and the kind.
struct Difference {
    key: Key,
    only_reference: Vec<String>,
    only_candidate: Vec<String>,
    kind: &'static str,
}

struct Comparison {
    all: Counts,
    by_role: BTreeMap<i32, Counts>,
    /// The counts without the fallback locals of the reference.
    named: Counts,
    named_by_role: BTreeMap<i32, Counts>,
    differences: Vec<Difference>,
}

fn compare(reference: &Loaded, candidate: &Loaded) -> Comparison {
    let mut comparison = Comparison {
        all: Counts::default(),
        by_role: BTreeMap::new(),
        named: Counts::default(),
        named_by_role: BTreeMap::new(),
        differences: Vec::new(),
    };
    let empty = BTreeSet::new();
    let mut keys: BTreeSet<&Key> = reference.occurrences.keys().collect();
    keys.extend(candidate.occurrences.keys());
    for key in keys {
        let a = reference.occurrences.get(key).unwrap_or(&empty);
        let b = candidate.occurrences.get(key).unwrap_or(&empty);
        let only_a: Vec<String> = a.difference(b).cloned().collect();
        let only_b: Vec<String> = b.difference(a).cloned().collect();
        let different = only_a.len().min(only_b.len());
        let all = Counts {
            same: a.intersection(b).count(),
            different,
            missing: only_a.len() - different,
            extra: only_b.len() - different,
        };
        let named_a = a.iter().filter(|s| !is_fallback_local(s)).count();
        let only_a_named = only_a.iter().filter(|s| !is_fallback_local(s)).count();
        let named_different = only_a_named.min(only_b.len());
        let named = Counts {
            same: named_a - only_a_named,
            different: named_different,
            missing: only_a_named - named_different,
            extra: only_b.len() - named_different,
        };
        comparison.all.add(&all);
        comparison.by_role.entry(key.2).or_default().add(&all);
        comparison.named.add(&named);
        comparison
            .named_by_role
            .entry(key.2)
            .or_default()
            .add(&named);
        if !only_a.is_empty() || !only_b.is_empty() {
            let kind = if all.different > 0 {
                "different"
            } else if all.missing > 0 {
                "missing"
            } else {
                "extra"
            };
            comparison.differences.push(Difference {
                key: key.clone(),
                only_reference: only_a,
                only_candidate: only_b,
                kind,
            });
        }
    }
    comparison
}

fn parse_options(flags: &[String]) -> Result<Options> {
    let mut options = Options {
        source_root: None,
        characters: false,
        fallback_locals: false,
        causes: Causes::TypeScript,
        differences: None,
        strip_module_prefixes: Vec::new(),
        ignore_project_package: false,
    };
    let mut rest = flags.iter();
    while let Some(flag) = rest.next() {
        match flag.as_str() {
            "--characters" => options.characters = true,
            "--fallback-locals" => options.fallback_locals = true,
            "--differences" => {
                let value = rest.next().context("--differences needs a value")?;
                options.differences = Some(PathBuf::from(value));
            }
            "--source-root" => {
                let value = rest.next().context("--source-root needs a value")?;
                options.source_root = Some(PathBuf::from(value));
            }
            "--ignore-project-package" => options.ignore_project_package = true,
            "--strip-module-prefix" => {
                let value = rest.next().context("--strip-module-prefix needs a value")?;
                options.strip_module_prefixes.push(value.clone());
            }
            "--causes" => {
                options.causes = match rest.next().map(String::as_str) {
                    Some("typescript") => Causes::TypeScript,
                    Some("python") => Causes::Python,
                    other => anyhow::bail!("--causes needs typescript or python, not {other:?}"),
                }
            }
            _ => anyhow::bail!("unknown flag {flag}"),
        }
    }
    // The longest prefix first, so that `a.b.` wins over `a.`.
    options
        .strip_module_prefixes
        .sort_by_key(|prefix| std::cmp::Reverse(prefix.len()));
    if options.characters && options.source_root.is_none() {
        anyhow::bail!("--characters needs --source-root");
    }
    Ok(options)
}

fn read_index(path: &str) -> Result<Index> {
    let bytes = fs::read(path).with_context(|| format!("read {path}"))?;
    Ok(Index::parse_from_bytes(&bytes)?)
}

fn role_name(role: i32) -> &'static str {
    if role == 1 { "definition" } else { "reference" }
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.len() < 2 {
        anyhow::bail!(
            "usage: scip_diff <reference.scip> <candidate.scip> [--source-root <dir>] [--characters] [--fallback-locals] [--causes typescript|python] [--strip-module-prefix <prefix>] [--ignore-project-package] [--differences <file>]"
        );
    }
    let options = parse_options(&args[2..])?;
    let characters = options
        .source_root
        .as_deref()
        .filter(|_| options.characters);
    let mut reference = load(&read_index(&args[0])?, characters)?;
    if !options.strip_module_prefixes.is_empty() {
        for symbols in reference.occurrences.values_mut() {
            *symbols = symbols
                .iter()
                .map(|symbol| {
                    options
                        .strip_module_prefixes
                        .iter()
                        .map(|prefix| strip_module_prefix(symbol, prefix))
                        .find(|stripped| stripped != symbol)
                        .unwrap_or_else(|| symbol.clone())
                })
                .collect();
        }
    }
    let mut candidate = load(&read_index(&args[1])?, characters)?;
    let project_packages = options.ignore_project_package.then(|| {
        (
            ignore_project_package(&mut reference),
            ignore_project_package(&mut candidate),
        )
    });
    let Comparison {
        all: counts,
        by_role,
        named,
        named_by_role,
        mut differences,
    } = compare(&reference, &candidate);

    let percent = |n: usize, total: usize| 100.0 * n as f64 / total.max(1) as f64;
    let reference_total = counts.reference_total();
    println!(
        "reference: {} documents, {} occurrences; candidate: {} documents, {} occurrences",
        reference.documents, reference.total, candidate.documents, candidate.total
    );
    println!(
        "same {} ({:.2}%), different {} ({:.2}%), missing {} ({:.2}%), extra {}",
        counts.same,
        percent(counts.same, reference_total),
        counts.different,
        percent(counts.different, reference_total),
        counts.missing,
        percent(counts.missing, reference_total),
        counts.extra
    );
    if let Some((a, b)) = &project_packages {
        let list = |packages: &BTreeSet<String>| {
            packages
                .iter()
                .map(|p| p.trim_end())
                .collect::<Vec<_>>()
                .join("; ")
        };
        println!(
            "project packages: reference {}, candidate {}",
            list(a),
            list(b)
        );
    }
    for (role, c) in &by_role {
        println!(
            "  {}: same {}, different {}, missing {}, extra {}",
            role_name(*role),
            c.same,
            c.different,
            c.missing,
            c.extra
        );
    }
    if options.fallback_locals {
        let named_total = named.reference_total();
        println!(
            "fallback locals: reference {}, candidate {}",
            reference.fallback_locals, candidate.fallback_locals
        );
        println!(
            "named ({} reference occurrences): same {} ({:.2}%), different {} ({:.2}%), missing {} ({:.2}%), extra {}",
            named_total,
            named.same,
            percent(named.same, named_total),
            named.different,
            percent(named.different, named_total),
            named.missing,
            percent(named.missing, named_total),
            named.extra
        );
        for (role, c) in &named_by_role {
            println!(
                "  named {}: same {}, different {}, missing {}, extra {}",
                role_name(*role),
                c.same,
                c.different,
                c.missing,
                c.extra
            );
        }
    }

    // Rough causes of the differences, by the shape of the symbols and the
    // language of the document.
    let mut causes: BTreeMap<(&str, &str, &str), usize> = BTreeMap::new();
    for difference in &differences {
        let language = language_of(options.causes, &difference.key.0);
        let (only_a, only_b) = (&difference.only_reference, &difference.only_candidate);
        let pairs = only_a.len().min(only_b.len());
        for i in 0..pairs {
            *causes
                .entry((
                    "different",
                    language,
                    cause(options.causes, &only_a[i], &only_b[i]),
                ))
                .or_default() += 1;
        }
        for symbol in &only_a[pairs..] {
            *causes
                .entry(("missing", language, kind_of(options.causes, symbol)))
                .or_default() += 1;
        }
        for symbol in &only_b[pairs..] {
            *causes
                .entry(("extra", language, kind_of(options.causes, symbol)))
                .or_default() += 1;
        }
    }
    println!("causes (outcome, document language, symbol shape): count");
    for ((outcome, language, cause), count) in &causes {
        match options.causes {
            Causes::TypeScript => println!("  {outcome:9} {language} {cause:22} {count}"),
            Causes::Python => println!("  {outcome:9} {language:4} {cause:28} {count}"),
        }
    }

    if let Some(path) = &options.differences {
        let mut out = String::new();
        for difference in &differences {
            out.push_str(&difference_line(difference));
            out.push('\n');
        }
        fs::write(path, out).with_context(|| format!("write {}", path.display()))?;
    }

    if options.fallback_locals {
        differences.retain(|d| d.only_reference.iter().any(|s| !is_fallback_local(s)));
    }
    // A fixed-seed sample of 20 differing keys.
    let mut state: u64 = 1827;
    let mut next = || {
        state = state
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (state >> 33) as usize
    };
    let mut lines: HashMap<Rc<str>, Vec<String>> = HashMap::new();
    for _ in 0..20.min(differences.len()) {
        let index = next() % differences.len();
        let Difference {
            key: (path, range, role),
            only_reference,
            only_candidate,
            kind,
        } = differences.swap_remove(index);
        println!("\n[{kind}] {path} {range:?} role={role}");
        if let Some(root) = &options.source_root {
            let text = lines
                .entry(path.clone())
                .or_insert_with(|| read_lines(root, &path).unwrap_or_default());
            if let Some(line) = text.get(range[0] as usize) {
                println!("  | {}", line.trim());
            }
        }
        for symbol in only_reference {
            println!("  - {symbol}");
        }
        for symbol in only_candidate {
            println!("  + {symbol}");
        }
    }
    Ok(())
}

/// A JSON string.
fn json_string(text: &str) -> String {
    let mut out = String::from("\"");
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// One differing key as a JSON line: `path`, `range`, `role` (1 for a
/// definition, else 0), `kind`, and the symbols that only the `reference` or
/// only the `candidate` has. A local symbol has its `local@<range>` name.
fn difference_line(difference: &Difference) -> String {
    let symbols = |list: &[String]| -> String {
        let items: Vec<String> = list.iter().map(|s| json_string(s)).collect();
        format!("[{}]", items.join(","))
    };
    let (path, range, role) = &difference.key;
    let range: Vec<String> = range.iter().map(i32::to_string).collect();
    format!(
        "{{\"path\":{},\"range\":[{}],\"role\":{},\"kind\":{},\"reference\":{},\"candidate\":{}}}",
        json_string(path),
        range.join(","),
        role,
        json_string(difference.kind),
        symbols(&difference.only_reference),
        symbols(&difference.only_candidate)
    )
}

/// Removes `prefix` from the start of the module name of a symbol, the
/// first backticked descriptor. A module name that is then one plain
/// identifier loses its backticks, as SCIP writes it (`` `src.pkg`/X# ``
/// becomes `pkg/X#`).
fn strip_module_prefix(symbol: &str, prefix: &str) -> String {
    let needle = format!("`{prefix}");
    let Some(start) = symbol.find(&needle) else {
        return symbol.to_owned();
    };
    let rest = &symbol[start + needle.len()..];
    let Some(end) = rest.find('`') else {
        return symbol.to_owned();
    };
    let module = &rest[..end];
    let plain = !module.is_empty()
        && module
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_+-$".contains(c));
    let quote = if plain { "" } else { "`" };
    format!(
        "{}{quote}{module}{quote}{}",
        &symbol[..start],
        &rest[end + 1..]
    )
}

/// Writes `. .` as the name and the version of the project package: the
/// package of each global symbol that the index defines. Returns those
/// packages.
fn ignore_project_package(loaded: &mut Loaded) -> BTreeSet<String> {
    let package = |symbol: &str| -> Option<String> {
        let parts: Vec<&str> = symbol.splitn(5, ' ').collect();
        (parts.len() == 5 && !symbol.starts_with("local"))
            .then(|| format!("{} {} {} {} ", parts[0], parts[1], parts[2], parts[3]))
    };
    let projects: BTreeSet<String> = loaded
        .occurrences
        .iter()
        .filter(|(key, _)| key.2 == 1)
        .flat_map(|(_, symbols)| symbols.iter().filter_map(|s| package(s)))
        .collect();
    for symbols in loaded.occurrences.values_mut() {
        *symbols = symbols
            .iter()
            .map(|symbol| match package(symbol) {
                Some(prefix) if projects.contains(&prefix) => {
                    let parts: Vec<&str> = symbol.splitn(3, ' ').collect();
                    format!("{} {} . . {}", parts[0], parts[1], &symbol[prefix.len()..])
                }
                _ => symbol.clone(),
            })
            .collect();
    }
    projects
}

/// The language class of a document.
fn language_of(causes: Causes, path: &str) -> &'static str {
    match causes {
        Causes::TypeScript => {
            if [".js", ".cjs", ".mjs", ".jsx"]
                .iter()
                .any(|e| path.ends_with(e))
            {
                "js"
            } else {
                "ts"
            }
        }
        Causes::Python => {
            if path.ends_with(".pyi") {
                "pyi"
            } else if path.contains("/tests/") || path.contains("/test_") {
                "test"
            } else {
                "py"
            }
        }
    }
}

/// The shape of one symbol. TypeScript: local, library, or global. Python:
/// local, fallback-local, stdlib, or global.
fn kind_of(causes: Causes, symbol: &str) -> &'static str {
    match causes {
        Causes::TypeScript => {
            if symbol.starts_with("local") {
                "local"
            } else if symbol.contains(" lib/`lib.") {
                "library"
            } else {
                "global"
            }
        }
        Causes::Python => {
            if is_fallback_local(symbol) {
                // scip-python writes one when pyright names no declaration.
                "fallback-local"
            } else if symbol.starts_with("local") {
                "local"
            } else if symbol.starts_with("scip-python python python-stdlib ") {
                "stdlib"
            } else {
                "global"
            }
        }
    }
}

/// A guess at why two symbols at one key differ.
fn cause(causes: Causes, a: &str, b: &str) -> &'static str {
    match causes {
        Causes::TypeScript => typescript_cause(a, b),
        Causes::Python => python_cause(a, b),
    }
}

fn typescript_cause(a: &str, b: &str) -> &'static str {
    let without_ordinals = |s: &str| -> String {
        s.split("typeLiteral")
            .map(|part| part.trim_start_matches(|c: char| c.is_ascii_digit()))
            .collect::<Vec<_>>()
            .join("typeLiteral")
    };
    let without_lib_file = |s: &str| -> String {
        match (s.find("lib/`lib."), s.find(".d.ts`/")) {
            (Some(start), Some(end)) if end > start => format!("{}{}", &s[..start], &s[end..]),
            _ => s.to_owned(),
        }
    };
    let kind = |s| kind_of(Causes::TypeScript, s);
    match (kind(a), kind(b)) {
        ("local", "local") => "local/local",
        ("local", _) | (_, "local") => "local/global",
        _ if without_ordinals(a) == without_ordinals(b) => "typeLiteral ordinal",
        ("library", "library") if without_lib_file(a) == without_lib_file(b) => "library file",
        _ => "other",
    }
}

/// The package part (`scip-python python <name> <version> `) and the
/// descriptors of a Python symbol.
fn split_package(symbol: &str) -> (&str, &str) {
    let descriptors = symbol.splitn(5, ' ').nth(4).unwrap_or("");
    (&symbol[..symbol.len() - descriptors.len()], descriptors)
}

/// `X#outer().inner().` against `X#inner().`: scip-python leaves out an
/// enclosing function of a function or a class.
fn drops_function(long: &str, short: &str) -> bool {
    let mut start = 0;
    while let Some(i) = long[start..].find("().") {
        let end = start + i + 3;
        let begin = long[..start + i]
            .rfind(['/', '#', '.', ')'])
            .map_or(0, |b| b + 1);
        if format!("{}{}", &long[..begin], &long[end..]) == short {
            return true;
        }
        start = end;
    }
    false
}

/// `x.x.` against `x.`: scip-python repeats the name of some module-level
/// variables.
fn doubled(long: &str, short: &str) -> bool {
    short.ends_with('.')
        && long.len() > short.len()
        && long.starts_with(&short[..short.len() - 1])
        && long[short.len() - 1..].len() == short.rsplit(['/', '#']).next().unwrap_or("").len() + 1
}

fn python_cause(a: &str, b: &str) -> &'static str {
    let kind = |s| kind_of(Causes::Python, s);
    match (kind(a), kind(b)) {
        ("fallback-local", _) => "fallback-local -> symbol",
        (_, "fallback-local") => "symbol -> fallback-local",
        ("local", "local") => "local/local",
        ("local", _) => "local -> global",
        (_, "local") => "global -> local",
        _ => {
            let (pa, da) = split_package(a);
            let (pb, db) = split_package(b);
            let module = |d: &str| d.split('/').next().unwrap_or("").to_owned();
            fn name(d: &str) -> Option<&str> {
                d.rsplit(['/', '#', '.']).find(|x| !x.is_empty())
            }
            if da == db {
                "same descriptors, package"
            } else if pa == pb && (drops_function(db, da) || drops_function(da, db)) {
                "nested function in descriptor"
            } else if pa == pb && (doubled(da, db) || doubled(db, da)) {
                "doubled name"
            } else if pa == pb && module(da) == module(db) {
                "same module, descriptor"
            } else if name(da) == name(db) {
                "same name, other module"
            } else {
                "other"
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use scip::types::Occurrence;

    fn occurrence(range: &[i32], symbol: &str, roles: i32) -> Occurrence {
        Occurrence {
            range: range.to_vec(),
            symbol: symbol.to_owned(),
            symbol_roles: roles,
            ..Default::default()
        }
    }

    fn index(path: &str, encoding: PositionEncoding, occurrences: Vec<Occurrence>) -> Index {
        Index {
            documents: vec![Document {
                relative_path: path.to_owned(),
                position_encoding: encoding.into(),
                occurrences,
                ..Default::default()
            }],
            ..Default::default()
        }
    }

    const UNSPECIFIED: PositionEncoding = PositionEncoding::UnspecifiedPositionEncoding;
    const UTF32: PositionEncoding = PositionEncoding::UTF32CodeUnitOffsetFromLineStart;

    #[test]
    fn a_column_changes_to_characters() {
        // `é` is 1 UTF-16 unit and 2 UTF-8 units; `😀` is 2 and 4.
        let line = "é😀x = 1";
        assert_eq!(to_chars(line, Unit::Utf16, 3), 2);
        assert_eq!(to_chars(line, Unit::Utf8, 6), 2);
        assert_eq!(to_chars(line, Unit::Utf32, 2), 2);
        assert_eq!(to_chars("x = 1", Unit::Utf16, 4), 4);
    }

    #[test]
    fn locals_match_by_their_definition_and_fallback_locals_count_apart() {
        let reference = load(
            &index(
                "a.py",
                UNSPECIFIED,
                vec![
                    occurrence(&[0, 0, 1], "local 1", 1),
                    occurrence(&[1, 0, 1], "local 1", 0),
                    // A fallback local that the candidate names.
                    occurrence(&[2, 0, 3], "local 7", 0),
                    // A fallback local that the candidate does not have.
                    occurrence(&[3, 0, 3], "local 8", 0),
                    occurrence(&[4, 0, 3], "scip-python python p 1 `a`/f().", 0),
                    occurrence(&[5, 0, 3], "scip-python python p 1 `a`/g().", 0),
                ],
            ),
            None,
        )
        .unwrap();
        let candidate = load(
            &index(
                "a.py",
                UTF32,
                vec![
                    occurrence(&[0, 0, 1], "local 4", 1),
                    occurrence(&[1, 0, 1], "local 4", 0),
                    occurrence(&[2, 0, 3], "scip-python python p 1 `a`/h().", 0),
                    // A one-line range in its 4-element form.
                    occurrence(&[4, 0, 4, 3], "scip-python python p 1 `a`/f().", 0),
                    occurrence(&[6, 0, 3], "scip-python python p 1 `a`/k().", 0),
                ],
            ),
            None,
        )
        .unwrap();
        assert_eq!(reference.fallback_locals, 2);
        assert_eq!(candidate.fallback_locals, 0);
        let comparison = compare(&reference, &candidate);
        let counts = |same, different, missing, extra| Counts {
            same,
            different,
            missing,
            extra,
        };
        assert_eq!(comparison.all, counts(3, 1, 2, 1));
        assert_eq!(comparison.named, counts(3, 0, 1, 2));
        assert_eq!(comparison.by_role[&1], counts(1, 0, 0, 0));
        assert_eq!(comparison.named_by_role[&0], counts(2, 0, 1, 2));
        assert_eq!(comparison.differences.len(), 4);
    }

    #[test]
    fn columns_of_two_units_match_as_characters() {
        let root = std::env::temp_dir().join(format!("scip-diff-test-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("a.py"), "s = '😀'; x = s\n").unwrap();
        let symbol = "scip-python python p 1 `a`/x.";
        // `x` is at UTF-16 column 10 and character column 9.
        let utf16 = index(
            "a.py",
            UNSPECIFIED,
            vec![occurrence(&[0, 10, 11], symbol, 1)],
        );
        let utf32 = index("a.py", UTF32, vec![occurrence(&[0, 9, 10], symbol, 1)]);
        let as_written = compare(&load(&utf16, None).unwrap(), &load(&utf32, None).unwrap());
        let as_characters = compare(
            &load(&utf16, Some(root.as_path())).unwrap(),
            &load(&utf32, Some(root.as_path())).unwrap(),
        );
        // A document with no source text is an error, not a silent mismatch.
        let missing = index("b.py", UNSPECIFIED, vec![occurrence(&[0, 0, 1], symbol, 1)]);
        let error = load(&missing, Some(root.as_path())).err().unwrap();
        fs::remove_dir_all(&root).unwrap();
        assert_eq!(as_written.all.same, 0);
        assert_eq!(as_characters.all.same, 1);
        assert!(error.to_string().contains("b.py"));
    }

    #[test]
    fn a_source_path_stays_inside_the_source_root() {
        let base = std::env::temp_dir().join(format!("scip-diff-root-{}", std::process::id()));
        let root = base.join("checkout");
        fs::create_dir_all(root.join("pkg")).unwrap();
        fs::write(root.join("pkg/a.py"), "x = 1\n").unwrap();
        fs::write(base.join("secret"), "token\n").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(base.join("secret"), root.join("link.py")).unwrap();
        assert_eq!(read_lines(&root, "pkg/a.py").unwrap(), ["x = 1"]);
        for path in ["../secret", "/etc/hosts", "/dev/zero", "pkg"] {
            assert!(read_lines(&root, path).is_err(), "{path}");
        }
        #[cfg(unix)]
        assert!(read_lines(&root, "link.py").is_err());
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn python_causes_name_the_known_classes() {
        let p = "scip-python python p 1 ";
        let cause = |a: &str, b: &str| python_cause(&format!("{p}{a}"), &format!("{p}{b}"));
        assert_eq!(
            cause("`admin`/Site#inner().", "`admin`/Site#view().inner()."),
            "nested function in descriptor"
        );
        assert_eq!(
            cause("`errno`/ENOENT.ENOENT.", "`errno`/ENOENT."),
            "doubled name"
        );
        assert_eq!(cause("`a`/X#f().", "`a`/X#g()."), "same module, descriptor");
        assert_eq!(
            cause("`io`/StringIO#", "`_io`/StringIO#"),
            "same name, other module"
        );
        assert_eq!(
            python_cause("local 3", &format!("{p}`a`/f().")),
            "fallback-local -> symbol"
        );
    }

    #[test]
    fn a_difference_is_one_json_line() {
        let reference = load(
            &index(
                "a\"b.ts",
                UNSPECIFIED,
                vec![
                    occurrence(&[0, 0, 1], "local 1", 1),
                    occurrence(&[1, 0, 3], "scip-typescript npm p 1 `a`/f().", 0),
                ],
            ),
            None,
        )
        .unwrap();
        let candidate = load(
            &index(
                "a\"b.ts",
                UNSPECIFIED,
                vec![
                    occurrence(&[0, 0, 1], "local 3", 1),
                    occurrence(&[1, 0, 3], "scip-typescript npm p 1 `a\\`/g().", 0),
                ],
            ),
            None,
        )
        .unwrap();
        let lines: Vec<String> = compare(&reference, &candidate)
            .differences
            .iter()
            .map(difference_line)
            .collect();
        // The locals match by their definition, so only the global differs.
        assert_eq!(
            lines,
            [concat!(
                r#"{"path":"a\"b.ts","range":[1,0,3],"role":0,"kind":"different","#,
                r#""reference":["scip-typescript npm p 1 `a`/f()."],"#,
                r#""candidate":["scip-typescript npm p 1 `a\\`/g()."]}"#
            )]
        );
        assert_eq!(json_string("x\ny"), r#""x\u000ay""#);
    }

    #[test]
    fn a_module_prefix_goes_away() {
        let p = "scip-python python p 1 ";
        let strip = |s: &str| strip_module_prefix(&format!("{p}{s}"), "src.");
        assert_eq!(strip("`src.pkg.mod`/X#"), format!("{p}`pkg.mod`/X#"));
        assert_eq!(strip("`src.pkg`/X#f()."), format!("{p}pkg/X#f()."));
        assert_eq!(strip("`pkg.mod`/X#"), format!("{p}`pkg.mod`/X#"));
        assert_eq!(strip("src/__init__:"), format!("{p}src/__init__:"));
        assert_eq!(strip_module_prefix("local 3", "src."), "local 3");
    }

    #[test]
    fn the_project_package_is_dot_dot_on_both_sides() {
        let stdlib = "scip-python python python-stdlib 3.11 builtins/str#";
        let reference = index(
            "a.py",
            UNSPECIFIED,
            vec![
                occurrence(&[0, 0, 1], "scip-python python . . `a`/f().", 1),
                occurrence(&[1, 0, 1], "scip-python python . . `a`/f().", 0),
                occurrence(&[2, 0, 3], stdlib, 0),
            ],
        );
        let candidate = index(
            "a.py",
            UTF32,
            vec![
                occurrence(&[0, 0, 1], "scip-python python app 1.0 `a`/f().", 1),
                occurrence(&[1, 0, 1], "scip-python python app 1.0 `a`/f().", 0),
                occurrence(&[2, 0, 3], stdlib.replace("3.11", "3.13").as_str(), 0),
            ],
        );
        let mut a = load(&reference, None).unwrap();
        let mut b = load(&candidate, None).unwrap();
        assert_eq!(compare(&a, &b).all.same, 0);
        assert_eq!(
            ignore_project_package(&mut a)
                .into_iter()
                .collect::<Vec<_>>(),
            ["scip-python python . . "]
        );
        ignore_project_package(&mut b);
        let comparison = compare(&a, &b);
        // The project symbols match; the standard library keeps its version.
        assert_eq!(comparison.all.same, 2);
        assert_eq!(comparison.all.different, 1);
    }

    #[test]
    fn the_keys_of_a_document_share_one_path() {
        // An untrusted index can give a long path and many occurrences. A
        // copy of the path in each key would multiply the memory.
        let path = "a/".repeat(1 << 16) + "b.py";
        let occurrences = (0..1000)
            .map(|line| occurrence(&[line, 0, 1], "local 1", 0))
            .collect();
        let loaded = load(&index(&path, UTF32, occurrences), None).unwrap();
        assert_eq!(loaded.occurrences.len(), 1000);
        // `load` keeps no other copy, so 1000 counts show that each key
        // holds the same path.
        let key = loaded.occurrences.keys().next().unwrap();
        assert_eq!(Rc::strong_count(&key.0), 1000);
    }

    #[test]
    fn a_range_of_another_length_stops_the_run() {
        for range in [&[0, 1][..], &[0; 5][..]] {
            let error = load(
                &index("a.py", UTF32, vec![occurrence(range, "local 1", 1)]),
                None,
            )
            .err()
            .unwrap();
            assert!(error.to_string().contains("SCIP gives 3 or 4"));
        }
    }

    #[test]
    fn options_are_opt_in() {
        let flags = |s: &str| s.split(' ').map(str::to_owned).collect::<Vec<_>>();
        let defaults = parse_options(&flags("--source-root /tmp")).unwrap();
        assert!(!defaults.characters && !defaults.fallback_locals);
        assert!(defaults.differences.is_none());
        assert!(defaults.causes == Causes::TypeScript);
        let python = parse_options(&flags(
            "--source-root /tmp --characters --fallback-locals --causes python",
        ))
        .unwrap();
        assert!(python.characters && python.fallback_locals);
        assert!(python.causes == Causes::Python);
        assert!(python.strip_module_prefixes.is_empty() && !python.ignore_project_package);
        assert!(
            parse_options(&flags("--ignore-project-package"))
                .unwrap()
                .ignore_project_package
        );
        let strip = parse_options(&flags("--strip-module-prefix src.")).unwrap();
        assert_eq!(strip.strip_module_prefixes, ["src."]);
        let two = parse_options(&flags(
            "--strip-module-prefix zulip. --strip-module-prefix zulip_bots.",
        ))
        .unwrap();
        assert_eq!(two.strip_module_prefixes, ["zulip_bots.", "zulip."]);
        assert!(parse_options(&flags("--characters")).is_err());
        assert!(parse_options(&flags("--causes go")).is_err());
        assert!(parse_options(&flags("--differences")).is_err());
        let differences = parse_options(&flags("--differences out.jsonl")).unwrap();
        assert_eq!(differences.differences, Some(PathBuf::from("out.jsonl")));
    }
}
