//! scip-tsrs: a SCIP index of TypeScript and JavaScript projects, made with the
//! tsrs checker in the same process. The symbol strings are those of
//! scip-typescript 0.6.2, and the command line is that of
//! `scip-typescript index` that the callers use (ADR-077, decision 7):
//!
//! `scip-tsrs index [projects...] [--output <file>] [--infer-tsconfig]
//! [--yarn-workspaces | --pnpm-workspaces | --npm-workspaces] [--progress-bar]
//! [--max-file-byte-size <size>]`
//!
//! A project is a directory or the path of a config file, relative to the
//! working directory. The document paths are relative to the working
//! directory.

mod indexer;
mod packages;
mod project;
mod symbol;
mod tsrs;

use std::fs::{self, File};
use std::io::{BufWriter, IsTerminal as _, Write};
use std::panic::{self, AssertUnwindSafe};
use std::path::{Component, Path, PathBuf};
use std::process::ExitCode;
use std::time::{Duration, Instant};

use anyhow::{Context as _, Result, bail};
use protobuf::{Message, MessageField};
use scip::types::{
    Document, Index, Metadata, PositionEncoding, SymbolInformation, TextEncoding, ToolInfo,
};

use crate::indexer::{ExternalSymbols, FileIndexer, ProjectState};
use crate::packages::Packages;
use crate::project::{Discovery, ProjectConfig};
use crate::tsrs::{Project, SourceFileApi};

const USAGE: &str = "usage: scip-tsrs index [projects...] [--output <file>] [--infer-tsconfig] \
[--yarn-workspaces] [--pnpm-workspaces] [--npm-workspaces] [--progress-bar] \
[--max-file-byte-size <size>]";

/// A workspace flag. When a command line has more than one, the highest wins,
/// as in 0.6.2: Yarn, then pnpm, then npm.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Workspaces {
    Npm,
    Pnpm,
    Yarn,
}

#[derive(Debug, Default)]
struct Options {
    projects: Vec<String>,
    output: String,
    infer_tsconfig: bool,
    workspaces: Option<Workspaces>,
    progress_bar: bool,
    /// Skip a file that has more bytes. 0 skips no file.
    max_file_byte_size: f64,
}

/// The options of the arguments after the program name. As in commander,
/// `--flag value` and `--flag=value` are the same.
fn parse_args(args: impl IntoIterator<Item = String>) -> Result<Options> {
    let mut args = args.into_iter();
    if args.next().as_deref() != Some("index") {
        bail!("{USAGE}");
    }
    let mut options = Options {
        output: "index.scip".into(),
        ..Options::default()
    };
    let mut max_file_byte_size = "1mb".to_owned();
    while let Some(arg) = args.next() {
        let (flag, inline) = match arg.split_once('=') {
            Some((flag, value)) if flag.starts_with("--") => {
                (flag.to_owned(), Some(value.to_owned()))
            }
            _ => (arg.clone(), None),
        };
        let mut value = || {
            inline
                .clone()
                .or_else(|| args.next())
                .with_context(|| format!("option '{flag} <value>' argument missing"))
        };
        match flag.as_str() {
            "--output" => options.output = value()?,
            "--max-file-byte-size" => max_file_byte_size = value()?,
            "--infer-tsconfig" => options.infer_tsconfig = true,
            "--yarn-workspaces" => {
                options.workspaces = options.workspaces.max(Some(Workspaces::Yarn))
            }
            "--pnpm-workspaces" => {
                options.workspaces = options.workspaces.max(Some(Workspaces::Pnpm))
            }
            "--npm-workspaces" => {
                options.workspaces = options.workspaces.max(Some(Workspaces::Npm))
            }
            "--progress-bar" => options.progress_bar = true,
            _ if flag.starts_with('-') => bail!("unknown option '{arg}'\n{USAGE}"),
            _ => options.projects.push(arg),
        }
    }
    options.max_file_byte_size = parse_byte_size(&max_file_byte_size);
    if options.max_file_byte_size.is_nan() {
        bail!(
            "invalid byte size '{max_file_byte_size}'. To fix this problem, change the value of \
             the flag --max-file-byte-size to use a valid byte size format: 1kb, 1mb, 1gb."
        );
    }
    Ok(options)
}

/// A byte size as `1kb`, `1mb` or `1gb` (factors of 1,000), or a number. As
/// `parseFloat`, the number can have more text after it. This is
/// `parseHumanByteSizeIntoNumber` of 0.6.2.
fn parse_byte_size(text: &str) -> f64 {
    let text = text.to_lowercase();
    let (number, factor) = [("kb", 1e3), ("mb", 1e6), ("gb", 1e9)]
        .iter()
        .find_map(|(suffix, factor)| text.strip_suffix(suffix).map(|n| (n, *factor)))
        .unwrap_or((&text, 1.0));
    let number = number.trim_start();
    let number = (1..=number.len())
        .rev()
        .filter(|&end| number.is_char_boundary(end))
        .find_map(|end| number[..end].parse::<f64>().ok().filter(|n| n.is_finite()))
        .unwrap_or(f64::NAN);
    number * factor
}

/// True when the file is larger than `--max-file-byte-size`. Zero means no limit.
fn too_large(size: f64, options: &Options) -> bool {
    options.max_file_byte_size > 0.0 && size > options.max_file_byte_size
}

/// A byte size in the form of `formatByteSizeAsHumanReadable` of 0.6.2.
fn format_byte_size(size: f64) -> String {
    for (suffix, factor) in [("gb", 1e9), ("mb", 1e6), ("kb", 1e3)] {
        if size > factor {
            return format!("{}{suffix}", size / factor);
        }
    }
    size.to_string()
}

fn main() -> ExitCode {
    let options = match parse_args(std::env::args().skip(1)) {
        Ok(options) => options,
        Err(error) => {
            eprintln!("error: {error:#}");
            return ExitCode::FAILURE;
        }
    };
    // The checker and the tree walk recurse deeply on large files.
    let indexer = std::thread::Builder::new()
        .stack_size(1 << 30)
        .spawn(move || run(&options));
    match indexer.map(|thread| thread.join()) {
        Ok(Ok(Ok(true))) => ExitCode::SUCCESS,
        Ok(Ok(Ok(false))) => ExitCode::FAILURE,
        Ok(Ok(Err(error))) => {
            eprintln!("error: {error:#}");
            ExitCode::FAILURE
        }
        Ok(Err(_)) => ExitCode::FAILURE,
        Err(error) => {
            eprintln!("error: cannot start the indexer thread: {error}");
            ExitCode::FAILURE
        }
    }
}

/// Indexes the projects. Returns true when the run wrote at least one
/// document (ADR-077, decision 5).
fn run(options: &Options) -> Result<bool> {
    let cwd = std::env::current_dir()?.canonicalize()?;
    let mut projects = options.projects.clone();
    match options.workspaces {
        Some(Workspaces::Yarn) => projects.extend(project::yarn_workspaces(&cwd)?),
        Some(Workspaces::Pnpm) => projects.extend(project::pnpm_workspaces(&cwd)?),
        Some(Workspaces::Npm) => projects.extend(project::npm_workspaces(&cwd)?),
        None if projects.is_empty() => projects.push(cwd.display().to_string()),
        None => {}
    }

    let mut output = Output::create(&cwd.join(&options.output), &cwd)?;
    let mut external = ExternalSymbols::default();
    let mut discovery = Discovery::new(&cwd, options.infer_tsconfig);
    for project in &projects {
        let display_name = if project == "." {
            cwd.display().to_string()
        } else {
            project.clone()
        };
        discovery.add(project, &display_name)?;
    }
    for config in discovery.configs {
        let display_name = config.display_name.clone();
        // A panic of one project does not stop the other projects.
        let result = panic::catch_unwind(AssertUnwindSafe(|| {
            index_project(config, options, &cwd, &mut output, &mut external)
        }));
        match result {
            Ok(result) => result?,
            Err(_) => eprintln!("error: unexpected error indexing project '{display_name}'"),
        }
    }

    if output.documents > 0 {
        output.finish(external.into_symbols())?;
        // 0.6.2 writes the output path as the command line gives it.
        println!("done {}", options.output);
        Ok(true)
    } else {
        drop(output);
        println!(
            "error: no files got indexed. To fix this problem, make sure that the TypeScript \
             projects {} contain input files or reference other projects.",
            serde_json::to_string(&projects)?
        );
        Ok(false)
    }
}

/// Indexes the files of one config that no earlier project indexed. This is
/// `ProjectIndexer.index` of 0.6.2. The program lives only in this call, so
/// that the run holds one program at a time (ADR-077, decision 5).
fn index_project(
    config: ProjectConfig,
    options: &Options,
    cwd: &Path,
    output: &mut Output,
    external: &mut ExternalSymbols,
) -> Result<()> {
    let start = Instant::now();
    let ProjectConfig {
        display_name,
        root,
        config,
    } = config;
    // The state holds nodes of the program, so it lives only in the closure,
    // and `Project::with` frees the program after it.
    let indexed = Project::with(config, |project| -> Result<bool> {
        let files: Vec<_> = project
            .files()
            .iter()
            .copied()
            .filter(|file| !output.has_document(file.path()))
            .collect();
        if files.is_empty() {
            if project.files().is_empty() {
                eprintln!("error: no indexable files in project '{display_name}'");
            }
            // Else an earlier project indexed each file. A document path must be
            // unique in the index.
            return Ok(false);
        }
        let mut state = ProjectState::new(
            Packages::new(root.display().to_string()),
            cwd.display().to_string(),
            external,
        );
        // The files of the loop below, so that each reference has its definition.
        let indexed_files: Vec<_> = files
            .iter()
            .copied()
            .filter(|file| !too_large(file.source_text().len() as f64, options))
            .collect();
        indexer::collect_prototype_members(project.checker(), &mut state, &indexed_files);
        let mut progress = Progress::new(&display_name, files.len(), options.progress_bar);
        for (index, file) in files.into_iter().enumerate() {
            let file_name = file.path();
            progress.tick(index, &relative_path(cwd, Path::new(file_name)));
            let size = file.source_text().len() as f64;
            if too_large(size, options) {
                println!(
                    "info: skipping file '{file_name}' because it has byte size {} that exceeds the \
                 maximum threshold {}. If you intended to index this file, use the flag \
                 --max-file-byte-size to configure the maximum file size threshold.",
                    format_byte_size(size),
                    format_byte_size(options.max_file_byte_size)
                );
                continue;
            }
            let document = Document {
                language: language(file_name).into(),
                relative_path: relative_path(cwd, Path::new(file_name)),
                position_encoding: PositionEncoding::UTF16CodeUnitOffsetFromLineStart.into(),
                ..Document::default()
            };
            let document = FileIndexer::new(project.checker(), &mut state, file, document).index();
            // 0.6.2 marks a file as indexed only when it wrote a document, so that
            // a later project can index a file with no occurrences.
            if !document.occurrences.is_empty() {
                state.define(&document);
                output.write(file_name, document)?;
            }
        }
        progress.finish();
        state.finish(project.checker());
        Ok(true)
    })?;
    if indexed {
        println!(
            "+ {display_name} ({})",
            pretty_milliseconds(start.elapsed())
        );
    }
    Ok(())
}

/// The index file. The documents go to a temporary file in the folder of the
/// output, which `finish` renames to the output path. A run that fails or
/// stops thus never leaves a partial index at the output path (ADR-077,
/// decision 9).
struct Output {
    path: PathBuf,
    temporary: PathBuf,
    writer: Option<BufWriter<File>>,
    documents: usize,
    /// The files that have a document in the index (`indexedFiles` of 0.6.2).
    indexed_files: std::collections::HashSet<String>,
}

impl Output {
    fn create(path: &Path, cwd: &Path) -> Result<Output> {
        let name = path
            .file_name()
            .with_context(|| format!("the output path {} has no file name", path.display()))?;
        let temporary = path.with_file_name(format!(
            ".{}.{}.tmp",
            name.to_string_lossy(),
            std::process::id()
        ));
        let file = File::create(&temporary)
            .with_context(|| format!("cannot create {}", temporary.display()))?;
        let mut output = Output {
            path: path.to_owned(),
            temporary,
            writer: Some(BufWriter::new(file)),
            documents: 0,
            indexed_files: Default::default(),
        };
        // Index messages that follow each other merge: each one adds documents.
        output.write_index(Index {
            metadata: MessageField::some(Metadata {
                tool_info: MessageField::some(ToolInfo {
                    name: env!("CARGO_PKG_NAME").into(),
                    version: env!("CARGO_PKG_VERSION").into(),
                    ..ToolInfo::default()
                }),
                project_root: format!("file://{}/", cwd.display()),
                text_document_encoding: TextEncoding::UTF8.into(),
                ..Metadata::default()
            }),
            ..Index::default()
        })?;
        Ok(output)
    }

    /// True when the index has a document of the file `file_name`.
    fn has_document(&self, file_name: &str) -> bool {
        self.indexed_files.contains(file_name)
    }

    fn write(&mut self, file_name: &str, document: Document) -> Result<()> {
        self.documents += 1;
        self.indexed_files.insert(file_name.to_owned());
        self.write_index(Index {
            documents: vec![document],
            ..Index::default()
        })
    }

    fn write_index(&mut self, index: Index) -> Result<()> {
        let writer = self.writer.as_mut().context("the output is closed")?;
        index.write_to_writer(writer)?;
        Ok(())
    }

    /// Writes the rest of the index (the external symbols, ADR-077 decision
    /// 9) and renames it to the output path.
    fn finish(mut self, external_symbols: Vec<SymbolInformation>) -> Result<()> {
        // With no external symbols, the message is empty: zero bytes.
        self.write_index(Index {
            external_symbols,
            ..Index::default()
        })?;
        let writer = self.writer.take().context("the output is closed")?;
        writer.into_inner()?.sync_all()?;
        fs::rename(&self.temporary, &self.path)
            .with_context(|| format!("cannot write {}", self.path.display()))?;
        Ok(())
    }
}

impl Drop for Output {
    fn drop(&mut self) {
        // The temporary file is gone after `finish`.
        let _ = fs::remove_file(&self.temporary);
    }
}

/// The progress of one project. With `--progress-bar` and a terminal, a bar
/// on stderr. Else a `.` on stdout at most once a second, after the third
/// file. This is the progress of `ProjectIndexer.index` of 0.6.2.
struct Progress<'a> {
    display_name: &'a str,
    total: usize,
    bar: bool,
    last: Instant,
    wrote_dots: bool,
}

impl<'a> Progress<'a> {
    fn new(display_name: &'a str, total: usize, progress_bar: bool) -> Progress<'a> {
        Progress {
            display_name,
            total,
            // The `progress` package of 0.6.2 draws only on a terminal.
            bar: progress_bar && std::io::stderr().is_terminal(),
            last: Instant::now(),
            wrote_dots: false,
        }
    }

    fn tick(&mut self, index: usize, title: &str) {
        let now = Instant::now();
        if self.bar {
            if now - self.last >= Duration::from_millis(100) || index + 1 == self.total {
                self.last = now;
                let done = (index + 1) * 20 / self.total;
                eprint!(
                    "\r\x1b[2K  {} [{}{}] {}/{} {title}",
                    self.display_name,
                    "#".repeat(done),
                    "_".repeat(20 - done),
                    index + 1,
                    self.total
                );
            }
        } else if now - self.last > Duration::from_secs(1) && index > 2 {
            self.last = now;
            self.wrote_dots = true;
            print!(".");
            let _ = std::io::stdout().flush();
        }
    }

    fn finish(&self) {
        if self.bar {
            eprint!("\r\x1b[2K");
        } else if self.wrote_dots {
            println!();
        }
    }
}

/// A duration as `prettyMilliseconds` of 0.6.2: `1m 2s 3ms`.
fn pretty_milliseconds(duration: Duration) -> String {
    let mut ms = duration.as_millis();
    let mut result = String::new();
    if ms >= 60_000 {
        result += &format!("{}m ", ms / 60_000);
        ms %= 60_000;
    }
    if !result.is_empty() || ms >= 1000 {
        result += &format!("{}s ", ms / 1000);
        ms %= 1000;
    }
    result + &format!("{ms}ms")
}

/// The path of `file` relative to `directory`, with `..` when it is not in
/// it, as `path.relative` of Node.
fn relative_path(directory: &Path, file: &Path) -> String {
    let base: Vec<Component> = directory.components().collect();
    let target: Vec<Component> = file.components().collect();
    let common = base.iter().zip(&target).take_while(|(a, b)| a == b).count();
    let mut relative = PathBuf::new();
    for _ in common..base.len() {
        relative.push("..");
    }
    for component in &target[common..] {
        relative.push(component);
    }
    relative.to_string_lossy().into_owned()
}

/// The SCIP `Language` name of a file, as scip-typescript writes it.
fn language(file_name: &str) -> &'static str {
    let extension = file_name
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    match extension.as_str() {
        "tsx" => "TypeScriptReact",
        "ts" | "mts" | "cts" => "TypeScript",
        "jsx" => "JavaScriptReact",
        "js" | "mjs" | "cjs" => "JavaScript",
        "json" => "JSON",
        _ => "",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(text: &str) -> Vec<String> {
        text.split_whitespace().map(str::to_owned).collect()
    }

    #[test]
    fn the_defaults_are_those_of_scip_typescript() {
        let options = parse_args(args("index")).unwrap();
        assert_eq!(options.output, "index.scip");
        assert_eq!(options.max_file_byte_size, 1e6);
        assert!(options.projects.is_empty());
        assert!(!options.progress_bar && !options.infer_tsconfig);
    }

    #[test]
    fn the_flags_and_the_projects_parse() {
        let options = parse_args(args(
            "index a --output=out.scip b/tsconfig.json --infer-tsconfig --pnpm-workspaces \
             --max-file-byte-size 2kb --progress-bar",
        ))
        .unwrap();
        assert_eq!(options.projects, ["a", "b/tsconfig.json"]);
        assert_eq!(options.output, "out.scip");
        assert_eq!(options.max_file_byte_size, 2000.0);
        assert!(options.infer_tsconfig && options.progress_bar);
        assert_eq!(options.workspaces, Some(Workspaces::Pnpm));
        let options = parse_args(args(
            "index --npm-workspaces --yarn-workspaces --pnpm-workspaces",
        ));
        assert_eq!(options.unwrap().workspaces, Some(Workspaces::Yarn));
    }

    #[test]
    fn a_bad_command_line_is_an_error() {
        assert!(parse_args(args("")).is_err());
        assert!(parse_args(args("index --tsconfig x")).is_err());
        assert!(parse_args(args("index --output")).is_err());
        let error = parse_args(args("index --max-file-byte-size big")).unwrap_err();
        assert!(error.to_string().starts_with("invalid byte size 'big'"));
    }

    #[test]
    fn byte_sizes_parse_and_format_as_in_scip_typescript() {
        assert_eq!(parse_byte_size("1MB"), 1e6);
        assert_eq!(parse_byte_size("1.5kb"), 1500.0);
        assert_eq!(parse_byte_size("12abc"), 12.0);
        assert_eq!(parse_byte_size("0"), 0.0);
        assert!(parse_byte_size("kb").is_nan());
        assert_eq!(format_byte_size(1_500_000.0), "1.5mb");
        assert_eq!(format_byte_size(1e6), "1000kb");
        assert_eq!(format_byte_size(999.0), "999");
    }

    #[test]
    fn durations_and_paths_format_as_in_node() {
        assert_eq!(pretty_milliseconds(Duration::from_millis(12)), "12ms");
        assert_eq!(
            pretty_milliseconds(Duration::from_millis(61_005)),
            "1m 1s 5ms"
        );
        assert_eq!(
            relative_path(Path::new("/a/b"), Path::new("/a/b/c.ts")),
            "c.ts"
        );
        assert_eq!(
            relative_path(Path::new("/a/b"), Path::new("/a/d/c.ts")),
            "../d/c.ts"
        );
    }
}
