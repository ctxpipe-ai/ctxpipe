//! SCIP symbol strings in the scheme of scip-typescript 0.6.2
//! (`src/ScipSymbol.ts` and `src/Descriptor.ts`).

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
