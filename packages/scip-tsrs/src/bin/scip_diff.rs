//! Compares the occurrences of two SCIP indexes by (document, range, role).
//!
//! Usage: `scip-diff <reference.scip> <candidate.scip> [--source-root <dir>]
//! [--samples <n>] [--seed <n>] [--normalize-locals true|false]
//! [--document <relative path>]`
//!
//! For each key, the symbols of the reference that the candidate has are
//! "same". A reference symbol with no match at a key where the candidate has
//! another unmatched symbol is "different". Other reference symbols are
//! "missing", and other candidate symbols are "extra".

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::path::PathBuf;

use anyhow::{Context as _, Result};
use protobuf::Message;
use scip::types::Index;

type Key = (String, Vec<i32>, i32);

struct Loaded {
    occurrences: HashMap<Key, BTreeSet<String>>,
    documents: usize,
    total: usize,
}

fn load(path: &str, normalize_locals: bool) -> Result<Loaded> {
    let bytes = fs::read(path).with_context(|| format!("read {path}"))?;
    let index = Index::parse_from_bytes(&bytes)?;
    let mut occurrences: HashMap<Key, BTreeSet<String>> = HashMap::new();
    let mut total = 0;
    for document in &index.documents {
        // Local numbers depend on the visit order. Name a local by the range
        // of its definition in the document instead.
        let mut locals: HashMap<&str, String> = HashMap::new();
        for occurrence in &document.occurrences {
            if occurrence.symbol.starts_with("local ") && occurrence.symbol_roles & 1 == 1 {
                locals
                    .entry(occurrence.symbol.as_str())
                    .or_insert_with(|| format!("local@{:?}", occurrence.range));
            }
        }
        for occurrence in &document.occurrences {
            total += 1;
            let mut range = occurrence.range.clone();
            if range.len() == 4 && range[0] == range[2] {
                range = vec![range[0], range[1], range[3]];
            }
            let role = occurrence.symbol_roles & 1;
            occurrences
                .entry((document.relative_path.clone(), range, role))
                .or_default()
                .insert(match locals.get(occurrence.symbol.as_str()) {
                    Some(local) if normalize_locals => local.clone(),
                    _ => occurrence.symbol.clone(),
                });
        }
    }
    Ok(Loaded {
        occurrences,
        documents: index.documents.len(),
        total,
    })
}

#[derive(Default)]
struct Counts {
    same: usize,
    different: usize,
    missing: usize,
    extra: usize,
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut source_root = None;
    let mut normalize_locals = true;
    let mut samples = 20;
    let mut seed: u64 = 1827;
    let mut document = None;
    let mut rest = args[2..].iter();
    while let Some(flag) = rest.next() {
        let value = rest.next().context("flag needs a value")?;
        match flag.as_str() {
            "--source-root" => source_root = Some(PathBuf::from(value)),
            "--samples" => samples = value.parse()?,
            "--seed" => seed = value.parse()?,
            "--normalize-locals" => normalize_locals = value.parse()?,
            "--document" => document = Some(value.clone()),
            _ => anyhow::bail!("unknown flag {flag}"),
        }
    }

    let reference = load(&args[0], normalize_locals)?;
    let candidate = load(&args[1], normalize_locals)?;
    if let Some(document) = document {
        // Print all keys of one document, with the symbols of both sides.
        let mut keys: BTreeSet<&Key> = reference.occurrences.keys().collect();
        keys.extend(candidate.occurrences.keys());
        let empty = BTreeSet::new();
        for key in keys.into_iter().filter(|key| key.0 == document) {
            let a = reference.occurrences.get(key).unwrap_or(&empty);
            let b = candidate.occurrences.get(key).unwrap_or(&empty);
            let mark = if a == b { ' ' } else { '*' };
            println!("{mark} {:?} role={} ref={a:?} cand={b:?}", key.1, key.2);
        }
        return Ok(());
    }
    let mut counts = Counts::default();
    let mut by_role: BTreeMap<i32, Counts> = BTreeMap::new();
    // Each difference: (key, reference symbols, candidate symbols, kind).
    let mut differences: Vec<(Key, Vec<String>, Vec<String>, &str)> = Vec::new();
    let empty = BTreeSet::new();
    let mut keys: BTreeSet<&Key> = reference.occurrences.keys().collect();
    keys.extend(candidate.occurrences.keys());
    for key in keys {
        let a = reference.occurrences.get(key).unwrap_or(&empty);
        let b = candidate.occurrences.get(key).unwrap_or(&empty);
        let only_a: Vec<String> = a.difference(b).cloned().collect();
        let only_b: Vec<String> = b.difference(a).cloned().collect();
        let same = a.intersection(b).count();
        let different = only_a.len().min(only_b.len());
        let missing = only_a.len() - different;
        let extra = only_b.len() - different;
        for c in [&mut counts, by_role.entry(key.2).or_default()] {
            c.same += same;
            c.different += different;
            c.missing += missing;
            c.extra += extra;
        }
        if !only_a.is_empty() || !only_b.is_empty() {
            let kind = if different > 0 {
                "different"
            } else if missing > 0 {
                "missing"
            } else {
                "extra"
            };
            differences.push((key.clone(), only_a, only_b, kind));
        }
    }

    let reference_total = counts.same + counts.different + counts.missing;
    let percent = |n: usize| 100.0 * n as f64 / reference_total.max(1) as f64;
    println!(
        "reference: {} documents, {} occurrences; candidate: {} documents, {} occurrences",
        reference.documents, reference.total, candidate.documents, candidate.total
    );
    println!(
        "same {} ({:.2}%), different {} ({:.2}%), missing {} ({:.2}%), extra {}",
        counts.same,
        percent(counts.same),
        counts.different,
        percent(counts.different),
        counts.missing,
        percent(counts.missing),
        counts.extra
    );
    for (role, c) in &by_role {
        let name = if *role == 1 {
            "definition"
        } else {
            "reference"
        };
        println!(
            "  {name}: same {}, different {}, missing {}, extra {}",
            c.same, c.different, c.missing, c.extra
        );
    }

    // Rough causes of the differences, by the shape of the symbols and the
    // language of the document.
    let mut causes: BTreeMap<(&str, &str, &str), usize> = BTreeMap::new();
    for ((path, _, _), only_a, only_b, _) in &differences {
        let language = if [".js", ".cjs", ".mjs", ".jsx"]
            .iter()
            .any(|e| path.ends_with(e))
        {
            "js"
        } else {
            "ts"
        };
        let pairs = only_a.len().min(only_b.len());
        for i in 0..pairs {
            *causes
                .entry(("different", language, cause(&only_a[i], &only_b[i])))
                .or_default() += 1;
        }
        for symbol in &only_a[pairs..] {
            *causes
                .entry(("missing", language, kind_of(symbol)))
                .or_default() += 1;
        }
        for symbol in &only_b[pairs..] {
            *causes
                .entry(("extra", language, kind_of(symbol)))
                .or_default() += 1;
        }
    }
    println!("causes (outcome, document language, symbol shape): count");
    for ((outcome, language, cause), count) in &causes {
        println!("  {outcome:9} {language} {cause:22} {count}");
    }

    // A fixed-seed sample of differing keys.
    let mut state = seed;
    let mut next = || {
        state = state
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (state >> 33) as usize
    };
    let mut lines: HashMap<String, Vec<String>> = HashMap::new();
    for _ in 0..samples.min(differences.len()) {
        let index = next() % differences.len();
        let ((path, range, role), only_a, only_b, kind) = differences.swap_remove(index);
        println!("\n[{kind}] {path} {range:?} role={role}");
        if let Some(root) = &source_root {
            let text = lines.entry(path.clone()).or_insert_with(|| {
                fs::read_to_string(root.join(&path))
                    .unwrap_or_default()
                    .lines()
                    .map(str::to_owned)
                    .collect()
            });
            if let Some(line) = text.get(range[0] as usize) {
                println!("  | {}", line.trim());
            }
        }
        for symbol in only_a {
            println!("  - {symbol}");
        }
        for symbol in only_b {
            println!("  + {symbol}");
        }
    }
    Ok(())
}

/// The shape of one symbol: local, library, or project.
fn kind_of(symbol: &str) -> &'static str {
    if symbol.starts_with("local") {
        "local"
    } else if symbol.contains(" lib/`lib.") {
        "library"
    } else {
        "global"
    }
}

/// A guess at why two symbols at one key differ.
fn cause(a: &str, b: &str) -> &'static str {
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
    match (kind_of(a), kind_of(b)) {
        ("local", "local") => "local/local",
        ("local", _) | (_, "local") => "local/global",
        _ if without_ordinals(a) == without_ordinals(b) => "typeLiteral ordinal",
        ("library", "library") if without_lib_file(a) == without_lib_file(b) => "library file",
        _ => "other",
    }
}
