//! The projects of a run: the configs of the command-line projects and of the
//! workspaces, their project references, and `--infer-tsconfig`. This is the
//! logic of `src/main.ts` and `src/inferTsconfig.ts` of scip-typescript 0.6.2.

use std::collections::HashSet;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;

use anyhow::{Context as _, Result, bail};

use crate::tsrs::{Config, ParsedConfig};

/// One config to index.
pub struct ProjectConfig {
    /// The name of the project in the messages.
    pub display_name: String,
    /// The directory of the config: the root of the package symbols.
    pub root: PathBuf,
    pub config: Config,
}

/// Finds the configs of the projects of a run, in the order of 0.6.2: the
/// references of a config come before the config.
pub struct Discovery<'a> {
    cwd: &'a Path,
    infer_tsconfig: bool,
    /// The config paths that the run has seen. Each project is indexed once.
    seen: HashSet<PathBuf>,
    pub configs: Vec<ProjectConfig>,
}

impl<'a> Discovery<'a> {
    pub fn new(cwd: &'a Path, infer_tsconfig: bool) -> Discovery<'a> {
        Discovery {
            cwd,
            infer_tsconfig,
            seen: HashSet::new(),
            configs: Vec::new(),
        }
    }

    /// Adds the project `project` (a directory or a config file, relative to
    /// the working directory) and the projects that it references. A project
    /// that has no config or a config with errors writes a message and adds
    /// nothing.
    pub fn add(&mut self, project: &str, display_name: &str) -> Result<()> {
        let path = normalize(&self.cwd.join(project));
        // A directory means its tsconfig.json, as in 0.6.2, or else its
        // jsconfig.json. 0.6.2 takes a jsconfig.json only as the path of the
        // file.
        let config_path = if path.is_dir() {
            let jsconfig = path.join("jsconfig.json");
            if !path.join("tsconfig.json").is_file() && jsconfig.is_file() {
                jsconfig
            } else {
                path.join("tsconfig.json")
            }
        } else {
            path.clone()
        };
        let config_path = config_path.canonicalize().unwrap_or(config_path);
        if !self.seen.insert(config_path.clone()) {
            return Ok(());
        }
        let inferred = if config_path.is_file() {
            None
        } else if self.infer_tsconfig && path.is_dir() {
            // 0.6.2 writes this config to the project. scip-tsrs parses it in
            // memory and does not change the project.
            Some(infer_tsconfig(&path))
        } else {
            eprintln!("- {display_name} (missing tsconfig.json)");
            return Ok(());
        };
        let config = match Config::parse(&config_path, inferred, self.cwd)? {
            ParsedConfig::Loaded { config, warnings } => {
                for warning in warnings {
                    eprintln!("warning: {display_name}: {warning}");
                }
                config
            }
            ParsedConfig::Failed(diagnostics) => {
                // 0.6.2 writes the diagnostics to stdout and skips the project.
                println!("{}", diagnostics.concat());
                return Ok(());
            }
        };
        for reference in config.references() {
            self.add(&reference, &reference)?;
        }
        if !config.file_names().is_empty() {
            let root = config_path
                .parent()
                .context("the config path has no parent")?
                .to_owned();
            self.configs.push(ProjectConfig {
                display_name: display_name.to_owned(),
                root,
                config,
            });
        }
        Ok(())
    }
}

/// `path` without `.` and `..` components, as `path.resolve` of Node.
fn normalize(path: &Path) -> PathBuf {
    let mut result = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                result.pop();
            }
            other => result.push(other),
        }
    }
    result
}

/// The config of a project that has no `tsconfig.json`: with `allowJs` when
/// the directory has JavaScript files and no TypeScript files. 0.6.2 stops
/// the walk after 1,000 directory entries. This is `inferTsconfig` of
/// `src/inferTsconfig.ts` of 0.6.2.
pub fn infer_tsconfig(project: &Path) -> &'static str {
    let mut walk = InferWalk::default();
    walk.visit(project);
    if walk.has_typescript || !walk.has_javascript {
        "{}"
    } else {
        r#"{"compilerOptions":{"allowJs":true}}"#
    }
}

#[derive(Default)]
struct InferWalk {
    has_typescript: bool,
    has_javascript: bool,
    visited: usize,
}

impl InferWalk {
    /// Returns true when the walk stops.
    fn visit(&mut self, path: &Path) -> bool {
        let name = path.to_string_lossy();
        if name.ends_with(".ts") || name.ends_with(".tsx") {
            self.has_typescript = true;
            return true;
        }
        if name.ends_with(".js") || name.ends_with(".jsx") {
            self.has_javascript = true;
        }
        // `fs.statSync` follows symbolic links.
        if !path.is_dir() {
            return false;
        }
        let Ok(entries) = fs::read_dir(path) else {
            return false;
        };
        // `fs.readdirSync` gives the names in the order of the file system;
        // sort them, so that the result does not depend on it.
        let mut children: Vec<PathBuf> = entries.flatten().map(|entry| entry.path()).collect();
        children.sort();
        for child in children {
            self.visited += 1;
            if self.visited > 1_000 || self.visit(&child) {
                return true;
            }
        }
        false
    }
}

/// The directories of the workspaces of `--pnpm-workspaces`: the output of
/// `pnpm ls -r --depth -1 --long --parseable`, one `<path>:<name>@<version>`
/// line for each workspace. A line with no `:` (a package with no name) is
/// not a workspace, as in 0.6.2.
pub fn pnpm_workspaces(directory: &Path) -> Result<Vec<String>> {
    let output = command_stdout(
        directory,
        "pnpm",
        &["ls", "-r", "--depth", "-1", "--long", "--parseable"],
    )?;
    Ok(output
        .lines()
        .filter_map(|line| line.split_once(':'))
        .map(|(path, _)| path.to_owned())
        .collect())
}

/// The directories of the workspaces of `--yarn-workspaces`: first
/// `yarn --json workspaces list` (Yarn 2 and later), then
/// `yarn --silent --json workspaces info` (Yarn 1), as in 0.6.2.
pub fn yarn_workspaces(directory: &Path) -> Result<Vec<String>> {
    let locations = match command_stdout(directory, "yarn", &["--json", "workspaces", "list"])
        .and_then(|output| yarn_workspaces_list(&output))
    {
        Ok(locations) => locations,
        Err(_) => yarn_workspaces_info(&command_stdout(
            directory,
            "yarn",
            &["--silent", "--json", "workspaces", "info"],
        )?)?,
    };
    Ok(locations
        .iter()
        .map(|location| normalize(&directory.join(location)).display().to_string())
        .collect())
}

/// The locations in the JSON lines of `yarn --json workspaces list`.
fn yarn_workspaces_list(output: &str) -> Result<Vec<String>> {
    let mut locations = Vec::new();
    for line in output
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
    {
        let workspace: serde_json::Value = serde_json::from_str(line)?;
        if let Some(location) = workspace["location"].as_str() {
            locations.push(location.to_owned());
        }
    }
    Ok(locations)
}

/// The locations in the output of `yarn --silent --json workspaces info`:
/// one JSON object whose `data` is the JSON text of the workspaces.
fn yarn_workspaces_info(output: &str) -> Result<Vec<String>> {
    let output: serde_json::Value = serde_json::from_str(output)?;
    let data = output["data"]
        .as_str()
        .context("the output of `yarn workspaces info` has no `data`")?;
    let workspaces: serde_json::Value = serde_json::from_str(data)?;
    let workspaces = workspaces
        .as_object()
        .context("the workspaces of `yarn workspaces info` are not an object")?;
    Ok(workspaces
        .values()
        .filter_map(|workspace| workspace["location"].as_str())
        .map(str::to_owned)
        .collect())
}

/// The directories of the workspaces of `--npm-workspaces`: the directories
/// that match the `workspaces` patterns of `package.json` and have a
/// `package.json`. A `!pattern` excludes its matches unless a later pattern
/// matches it, as in `@npmcli/map-workspaces`. This is `listNpmWorkspaces` of
/// `src/main.ts` of 0.6.2.
pub fn npm_workspaces(directory: &Path) -> Result<Vec<String>> {
    let manifest = directory.join("package.json");
    let text = fs::read_to_string(&manifest)
        .with_context(|| format!("cannot read {}", manifest.display()))?;
    let manifest: serde_json::Value = serde_json::from_str(&text)
        .with_context(|| format!("{} is not valid JSON", manifest.display()))?;
    let workspaces = &manifest["workspaces"];
    let patterns = workspaces
        .as_array()
        .or_else(|| workspaces["packages"].as_array())
        .map(|patterns| {
            patterns
                .iter()
                .filter_map(|p| p.as_str())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let mut include: Vec<String> = Vec::new();
    let mut exclude: Vec<String> = Vec::new();
    for raw in patterns {
        let unbanged = raw.trim_start_matches('!');
        let negated = (raw.len() - unbanged.len()) % 2 == 1;
        for pattern in expand_braces(strip_leading_dot_slashes(unbanged)) {
            if negated {
                exclude.push(pattern);
            } else {
                exclude.retain(|negated| !matches_glob(&pattern, negated));
                include.push(pattern);
            }
        }
    }
    let mut matches: Vec<String> = Vec::new();
    for pattern in &include {
        for found in glob(directory, pattern) {
            if !matches.contains(&found) {
                matches.push(found);
            }
        }
    }
    Ok(matches
        .into_iter()
        .filter(|found| !exclude.iter().any(|negated| matches_glob(found, negated)))
        .map(|found| directory.join(found))
        .filter(|path| path.join("package.json").exists())
        .map(|path| path.display().to_string())
        .collect())
}

/// `pattern` without a leading `./`, `/` or `.//` (the regular expression
/// `^\.?\/+` of 0.6.2).
fn strip_leading_dot_slashes(pattern: &str) -> &str {
    let rest = pattern.strip_prefix('.').unwrap_or(pattern);
    let stripped = rest.trim_start_matches('/');
    if stripped.len() < rest.len() {
        stripped
    } else {
        pattern
    }
}

/// The paths below `directory`, relative to it, that match `pattern`. A path
/// in a `node_modules` directory does not match, as in 0.6.2.
fn glob(directory: &Path, pattern: &str) -> Vec<String> {
    let segments: Vec<&str> = pattern.split('/').filter(|s| !s.is_empty()).collect();
    let mut found = Vec::new();
    walk_glob(directory, "", &segments, &mut found);
    found
}

fn walk_glob(directory: &Path, prefix: &str, segments: &[&str], found: &mut Vec<String>) {
    let Some((&first, rest)) = segments.split_first() else {
        if !prefix.is_empty() && !found.iter().any(|f| f == prefix) {
            found.push(prefix.to_owned());
        }
        return;
    };
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    let mut children: Vec<(String, PathBuf)> = entries
        .flatten()
        .map(|entry| {
            (
                entry.file_name().to_string_lossy().into_owned(),
                entry.path(),
            )
        })
        .filter(|(name, _)| name != "node_modules")
        .collect();
    children.sort();
    let join = |name: &str| {
        if prefix.is_empty() {
            name.to_owned()
        } else {
            format!("{prefix}/{name}")
        }
    };
    if first == "**" {
        // `**` matches no directory, or a directory and then `**` again.
        walk_glob(directory, prefix, rest, found);
        for (name, path) in &children {
            if !name.starts_with('.') && path.is_dir() {
                walk_glob(path, &join(name), segments, found);
            }
        }
        return;
    }
    for (name, path) in &children {
        if matches_segment(name, first) && (rest.is_empty() || path.is_dir()) {
            walk_glob(path, &join(name), rest, found);
        }
    }
}

/// True when the relative path `path` (a directory) matches `pattern`, as
/// `path.matchesGlob` of Node with a `/` after the path: `!a/**` then also
/// excludes `a`.
fn matches_glob(path: &str, pattern: &str) -> bool {
    let path: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    let pattern: Vec<&str> = pattern.split('/').filter(|s| !s.is_empty()).collect();
    matches_segments(&path, &pattern)
}

fn matches_segments(path: &[&str], pattern: &[&str]) -> bool {
    match pattern.split_first() {
        None => path.is_empty(),
        Some((&"**", rest)) => (0..=path.len()).any(|skip| {
            path[..skip].iter().all(|s| !s.starts_with('.'))
                && matches_segments(&path[skip..], rest)
        }),
        Some((first, rest)) => path.split_first().is_some_and(|(name, path)| {
            matches_segment(name, first) && matches_segments(path, rest)
        }),
    }
}

/// True when the file name `name` matches the glob segment `pattern`, with
/// the syntax of minimatch, which `fs.globSync` of 0.6.2 uses: `*` is any
/// text, `?` is one character, `[...]` is one character of a class (with
/// ranges, and `!` or `^` for "not"), and the extglobs `@(a|b)`, `?(a|b)`,
/// `+(a|b)`, `*(a|b)` and `!(a|b)`. A wildcard does not match a leading `.`.
fn matches_segment(name: &str, pattern: &str) -> bool {
    if name.starts_with('.') && !pattern.starts_with('.') {
        return false;
    }
    let name: Vec<char> = name.chars().collect();
    let pattern: Vec<char> = pattern.chars().collect();
    matches_chars(&name, &pattern)
}

fn matches_chars(name: &[char], pattern: &[char]) -> bool {
    let Some(&first) = pattern.first() else {
        return name.is_empty();
    };
    // An extglob: one of `?*+@!`, then a group in parentheses.
    if matches!(first, '?' | '*' | '+' | '@' | '!')
        && pattern.get(1) == Some(&'(')
        && let Some(close) = closing_parenthesis(pattern, 1)
    {
        let alternatives = split_alternatives(&pattern[2..close]);
        let rest = &pattern[close + 1..];
        let group = |prefix: &[char]| alternatives.iter().any(|a| matches_chars(prefix, a));
        // A prefix of `name` that the group matches, then the rest.
        let split = |min: usize, then: &dyn Fn(&[char]) -> bool| {
            (min..=name.len()).any(|k| group(&name[..k]) && then(&name[k..]))
        };
        let repeat = |tail: &[char]| {
            let again: Vec<char> = ['*'].iter().chain(&pattern[1..]).copied().collect();
            matches_chars(tail, &again)
        };
        return match first {
            '@' => split(0, &|tail| matches_chars(tail, rest)),
            '?' => matches_chars(name, rest) || split(0, &|tail| matches_chars(tail, rest)),
            '+' => split(1, &repeat),
            '*' => matches_chars(name, rest) || split(1, &repeat),
            _ => (0..=name.len()).any(|k| !group(&name[..k]) && matches_chars(&name[k..], rest)),
        };
    }
    match first {
        '*' => (0..=name.len()).any(|k| matches_chars(&name[k..], &pattern[1..])),
        '?' => !name.is_empty() && matches_chars(&name[1..], &pattern[1..]),
        '[' => match class(pattern) {
            Some((matches, length)) => {
                name.first().is_some_and(|&c| matches(c))
                    && matches_chars(&name[1..], &pattern[length..])
            }
            None => name.first() == Some(&'[') && matches_chars(&name[1..], &pattern[1..]),
        },
        c => name.first() == Some(&c) && matches_chars(&name[1..], &pattern[1..]),
    }
}

/// The index of the `)` that closes the `(` at `open`.
fn closing_parenthesis(pattern: &[char], open: usize) -> Option<usize> {
    let mut depth = 0;
    for (index, &c) in pattern.iter().enumerate().skip(open) {
        match c {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    return Some(index);
                }
            }
            _ => {}
        }
    }
    None
}

/// The alternatives of a group: the parts between the `|` that are not in
/// a nested group.
fn split_alternatives(group: &[char]) -> Vec<Vec<char>> {
    let mut alternatives = vec![Vec::new()];
    let mut depth = 0;
    for &c in group {
        match c {
            '(' => depth += 1,
            ')' => depth -= 1,
            '|' if depth == 0 => {
                alternatives.push(Vec::new());
                continue;
            }
            _ => {}
        }
        alternatives.last_mut().unwrap().push(c);
    }
    alternatives
}

/// The class at the start of `pattern` (`[...]`): a test of one character,
/// and the length of the class. `None` when there is no closing `]`.
fn class(pattern: &[char]) -> Option<(impl Fn(char) -> bool, usize)> {
    let not = matches!(pattern.get(1), Some('!' | '^'));
    let start = if not { 2 } else { 1 };
    // The first character of the class can be `]`.
    let end = start + 1 + pattern.get(start + 1..)?.iter().position(|&c| c == ']')?;
    let body = &pattern[start..end];
    let mut ranges = Vec::new();
    let mut i = 0;
    while i < body.len() {
        if i + 2 < body.len() && body[i + 1] == '-' {
            ranges.push((body[i], body[i + 2]));
            i += 3;
        } else {
            ranges.push((body[i], body[i]));
            i += 1;
        }
    }
    let test = move |c: char| ranges.iter().any(|(low, high)| (*low..=*high).contains(&c)) != not;
    Some((test, end + 1))
}

/// The patterns of the braces of `pattern`, as the brace expansion of
/// minimatch: `a/{b,c}` is `a/b` and `a/c`, and `a{1..3}` is `a1`, `a2` and
/// `a3` (also with letters, and with a step: `{1..9..2}`).
fn expand_braces(pattern: &str) -> Vec<String> {
    let Some(open) = pattern.find('{') else {
        return vec![pattern.to_owned()];
    };
    let mut depth = 0;
    let mut parts = Vec::new();
    let mut start = open + 1;
    for (index, c) in pattern[open..].char_indices().map(|(i, c)| (open + i, c)) {
        match c {
            '{' => depth += 1,
            ',' if depth == 1 => {
                parts.push(pattern[start..index].to_owned());
                start = index + 1;
            }
            '}' => {
                depth -= 1;
                if depth == 0 {
                    parts.push(pattern[start..index].to_owned());
                    if parts.len() == 1 {
                        match brace_range(&parts[0]) {
                            Some(range) => parts = range,
                            // `{a}` is not a brace expansion.
                            None => break,
                        }
                    }
                    let (before, after) = (&pattern[..open], &pattern[index + 1..]);
                    return parts
                        .iter()
                        .flat_map(|part| expand_braces(&format!("{before}{part}{after}")))
                        .collect();
                }
            }
            _ => {}
        }
    }
    vec![pattern.to_owned()]
}

/// The items of a range in braces (`1..3`, `a..c`, `1..9..2`).
fn brace_range(body: &str) -> Option<Vec<String>> {
    let parts: Vec<&str> = body.split("..").collect();
    let step = match parts.len() {
        2 => 1,
        3 => parts[2].parse::<i64>().ok()?.unsigned_abs().max(1),
        _ => return None,
    } as usize;
    if let (Ok(from), Ok(to)) = (parts[0].parse::<i64>(), parts[1].parse::<i64>()) {
        let items: Vec<i64> = if from <= to {
            (from..=to).step_by(step).collect()
        } else {
            (to..=from).rev().step_by(step).collect()
        };
        return Some(items.iter().map(i64::to_string).collect());
    }
    let (mut from, mut to) = (parts[0].chars(), parts[1].chars());
    let (Some(from), None, Some(to), None) = (from.next(), from.next(), to.next(), to.next())
    else {
        return None;
    };
    let items: Vec<char> = if from <= to {
        (from..=to).step_by(step).collect()
    } else {
        (to..=from).rev().step_by(step).collect()
    };
    Some(items.iter().map(char::to_string).collect())
}

/// The standard output of `program args` in `directory`.
fn command_stdout(directory: &Path, program: &str, args: &[&str]) -> Result<String> {
    let output = Command::new(program)
        .args(args)
        .current_dir(directory)
        .output()
        .with_context(|| format!("cannot run `{program} {}`", args.join(" ")))?;
    if !output.status.success() {
        bail!(
            "`{program} {}` failed ({}): {}",
            args.join(" "),
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_glob_segment_matches_as_in_node() {
        assert!(matches_segment("a", "*"));
        assert!(matches_segment("legacy", "leg*"));
        assert!(matches_segment("ab", "a?"));
        assert!(!matches_segment(".hidden", "*"));
        assert!(!matches_segment("abc", "a?"));
        assert!(matches_glob("packages/legacy", "packages/legacy"));
        assert!(matches_glob("packages/a", "packages/**"));
        // A directory matches `dir/**`, as `dir/` matches it in Node.
        assert!(matches_glob("packages", "packages/**"));
        assert!(!matches_glob("packages/a", "packages/b"));
        assert!(matches_segment("b", "[ab]"));
        assert!(matches_segment("pkg-c", "pkg-[a-c]"));
        assert!(!matches_segment("pkg-d", "pkg-[a-c]"));
        assert!(matches_segment("d", "[!abc]"));
        assert!(!matches_segment("a", "[^abc]"));
        assert!(matches_segment("x[", "x["));
    }

    #[test]
    fn braces_expand_as_in_node() {
        assert_eq!(
            expand_braces("packages/{a,b}"),
            ["packages/a", "packages/b"]
        );
        assert_eq!(
            expand_braces("{apps,libs}/{x,y}"),
            ["apps/x", "apps/y", "libs/x", "libs/y"]
        );
        assert_eq!(expand_braces("a/{b,{c,d}}"), ["a/b", "a/c", "a/d"]);
        assert_eq!(expand_braces("a/{b}"), ["a/{b}"]);
        assert_eq!(expand_braces("p{1..3}"), ["p1", "p2", "p3"]);
        assert_eq!(expand_braces("p{a..c}"), ["pa", "pb", "pc"]);
        assert_eq!(expand_braces("p{1..5..2}"), ["p1", "p3", "p5"]);
    }

    #[test]
    fn extglobs_match_as_in_minimatch() {
        assert!(matches_segment("a", "@(a|b)"));
        assert!(!matches_segment("c", "@(a|b)"));
        assert!(matches_segment("pkg", "pkg?(-x)"));
        assert!(matches_segment("pkg-x", "pkg?(-x)"));
        assert!(matches_segment("aab", "+(a)b"));
        assert!(!matches_segment("b", "+(a)b"));
        assert!(matches_segment("b", "*(a)b"));
        assert!(matches_segment("legacy-x", "!(new)*"));
        assert!(!matches_segment("new", "!(new)"));
        assert!(matches_segment("old", "!(new)"));
    }

    #[test]
    fn the_leading_dot_slashes_of_a_pattern_go() {
        assert_eq!(strip_leading_dot_slashes("./packages/*"), "packages/*");
        assert_eq!(strip_leading_dot_slashes("/packages/*"), "packages/*");
        assert_eq!(strip_leading_dot_slashes(".hidden/*"), ".hidden/*");
    }

    /// The cases of `src/inferTsconfig.test.ts` of 0.6.2.
    #[test]
    fn an_inferred_config_allows_javascript_only_with_no_typescript() {
        let root = std::env::temp_dir().join(format!("scip-tsrs-infer-{}", std::process::id()));
        for (project, files) in [
            ("js-project", &["hello.js"][..]),
            ("ts-project", &["hello.js", "hello.ts"]),
        ] {
            for file in files {
                let path = root.join(project).join(file);
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                fs::write(path, "").unwrap();
            }
        }
        assert_eq!(
            infer_tsconfig(&root.join("js-project")),
            r#"{"compilerOptions":{"allowJs":true}}"#
        );
        assert_eq!(infer_tsconfig(&root.join("ts-project")), "{}");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn yarn_outputs_give_the_workspace_locations() {
        let list = "{\"location\":\".\",\"name\":\"root\"}\n{\"location\":\"packages/a\",\"name\":\"@example/a\"}\n";
        assert_eq!(yarn_workspaces_list(list).unwrap(), [".", "packages/a"]);
        let info = r#"{"type":"log","data":"{\"@example/a\":{\"location\":\"packages/a\"},\"@example/b\":{\"location\":\"packages/b\"}}"}"#;
        assert_eq!(
            yarn_workspaces_info(info).unwrap(),
            ["packages/a", "packages/b"]
        );
    }
}
