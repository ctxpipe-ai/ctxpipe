//! SCIP symbol strings in the scheme of scip-typescript 0.6.2
//! (`src/ScipSymbol.ts` and `src/Descriptor.ts`).

use std::collections::HashMap;
use std::hash::Hash;
use std::rc::Rc;

/// A descriptor suffix of the SCIP symbol grammar.
#[derive(Clone, Copy)]
pub enum Suffix {
    Namespace,
    Type,
    Term,
    Meta,
    Method,
    Parameter,
    TypeParameter,
}

/// Returns the descriptor text for `name` with `suffix`.
pub fn descriptor(name: &str, suffix: Suffix) -> String {
    let name = escape(name);
    match suffix {
        Suffix::Namespace => format!("{name}/"),
        Suffix::Type => format!("{name}#"),
        Suffix::Term => format!("{name}."),
        Suffix::Meta => format!("{name}:"),
        Suffix::Method => format!("{name}()."),
        Suffix::Parameter => format!("({name})"),
        Suffix::TypeParameter => format!("[{name}]"),
    }
}

/// The package prefix of a global symbol. An empty field is `.`.
pub fn package(name: &str, version: &str) -> String {
    let name = if name.is_empty() { "." } else { name };
    let version = if version.is_empty() { "." } else { version };
    format!("scip-typescript npm {name} {version} ")
}

pub fn anonymous_package() -> String {
    package(".", ".")
}

pub fn local(counter: u32) -> String {
    format!("local {counter}")
}

pub fn is_local(symbol: &str) -> bool {
    symbol.starts_with("local ")
}

/// Puts a name in backticks unless it matches `/^[\w$+-]+$/`.
fn escape(name: &str) -> String {
    if name.is_empty() {
        return String::new();
    }
    if name
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || b"_$+-".contains(&byte))
    {
        return name.to_owned();
    }
    format!("`{}`", name.replace('`', "``"))
}

/// A map from a key to a symbol string, for the many symbols of a project
/// (vscode `src`: 1.2 million declarations, about 115 bytes each). The
/// symbols of one file or namespace start with the same text, to their last
/// `/`. The map keeps that prefix once, and the rest of each symbol in one
/// buffer. An entry thus takes 12 bytes and the bytes of its rest, not a
/// string allocation of its own.
pub struct SymbolMap<K> {
    entries: HashMap<K, Entry>,
    prefixes: Vec<Rc<str>>,
    prefix_ids: HashMap<Rc<str>, u32>,
    rests: String,
}

/// A symbol of `SymbolMap`: its prefix, and the range of its rest in
/// `SymbolMap::rests`.
#[derive(Clone, Copy)]
struct Entry {
    prefix: u32,
    start: u32,
    end: u32,
}

impl<K> Default for SymbolMap<K> {
    fn default() -> Self {
        SymbolMap {
            entries: HashMap::new(),
            prefixes: Vec::new(),
            prefix_ids: HashMap::new(),
            rests: String::new(),
        }
    }
}

impl<K: Hash + Eq> SymbolMap<K> {
    pub fn get(&self, key: &K) -> Option<String> {
        let entry = self.entries.get(key)?;
        let prefix = &self.prefixes[entry.prefix as usize];
        let rest = &self.rests[entry.start as usize..entry.end as usize];
        let mut symbol = String::with_capacity(prefix.len() + rest.len());
        symbol.push_str(prefix);
        symbol.push_str(rest);
        Some(symbol)
    }

    pub fn insert(&mut self, key: K, symbol: &str) {
        let split = symbol.rfind('/').map_or(0, |slash| slash + 1);
        let (prefix, rest) = symbol.split_at(split);
        let prefix = match self.prefix_ids.get(prefix) {
            Some(&id) => id,
            None => {
                let id = u32::try_from(self.prefixes.len()).expect("fewer than 2^32 prefixes");
                let text: Rc<str> = Rc::from(prefix);
                self.prefixes.push(Rc::clone(&text));
                self.prefix_ids.insert(text, id);
                id
            }
        };
        let offset = |length: usize| u32::try_from(length).expect("less than 4 GiB of symbols");
        let start = offset(self.rests.len());
        self.rests.push_str(rest);
        let end = offset(self.rests.len());
        self.entries.insert(key, Entry { prefix, start, end });
    }
}

#[cfg(test)]
mod tests {
    use super::SymbolMap;

    #[test]
    fn a_symbol_map_gives_back_each_symbol() {
        let symbols = [
            "scip-typescript npm vscode 1.0.0 src/`a.ts`/C#m().",
            "scip-typescript npm vscode 1.0.0 src/`a.ts`/C#",
            "scip-typescript npm vscode 1.0.0 src/`a.ts`/",
            "scip-typescript npm vscode 1.0.0 src/`b.ts`/N/f().",
            "scip-typescript npm vscode 1.0.0 src/`b.ts`/`a/b`.",
            "local 3",
            "",
        ];
        let mut map = SymbolMap::default();
        for (key, symbol) in symbols.iter().enumerate() {
            map.insert(key, symbol);
        }
        for (key, symbol) in symbols.iter().enumerate() {
            assert_eq!(map.get(&key).as_deref(), Some(*symbol));
        }
        assert_eq!(map.get(&symbols.len()), None);
        // A new value replaces the symbol of a key.
        map.insert(0, "scip-typescript npm vscode 1.0.0 src/`c.ts`/D#");
        assert_eq!(
            map.get(&0).as_deref(),
            Some("scip-typescript npm vscode 1.0.0 src/`c.ts`/D#")
        );
        // The prefixes: `a.ts`, `b.ts`/N, `b.ts` to the `/` of `a/b`, the
        // empty prefix of `local 3` and of the empty symbol, and `c.ts`. The
        // three symbols of `a.ts` share one prefix.
        assert_eq!(map.prefixes.len(), 5);
    }
}
