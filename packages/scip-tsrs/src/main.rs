//! scip-tsrs: a SCIP index of one TypeScript project, made with the tsrs
//! checker in the same process. The symbol strings are those of
//! scip-typescript 0.6.2.
//!
//! Usage: `scip-tsrs index --tsconfig <path> --output <file> [--cwd <dir>]
//! [--lib <dir>] [--lib-package <name>@<version>] [--max-file-byte-size <n>]`

mod indexer;
mod packages;
mod project;
mod symbol;

use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};

use anyhow::{Context as _, Result, bail};
use protobuf::{Message, MessageField};
use scip::types::{Document, Index, Metadata, PositionEncoding, TextEncoding, ToolInfo};

use crate::indexer::{FileIndexer, ProjectState};
use crate::packages::Packages;

struct Options {
    tsconfig: PathBuf,
    output: PathBuf,
    cwd: PathBuf,
    lib: Option<String>,
    lib_package: (String, String),
    max_file_byte_size: usize,
}

fn parse_args() -> Result<Options> {
    let mut args = std::env::args().skip(1);
    if args.next().as_deref() != Some("index") {
        bail!(
            "usage: scip-tsrs index --tsconfig <path> --output <file> [--cwd <dir>] [--lib <dir>] [--lib-package <name>@<version>] [--max-file-byte-size <bytes>]"
        );
    }
    let mut tsconfig = None;
    let mut output = PathBuf::from("index.scip");
    let mut cwd = std::env::current_dir()?;
    let mut lib = None;
    // scip-typescript 0.6.2 reads the libraries of `typescript` 6.0.3.
    let mut lib_package = ("typescript".to_owned(), "6.0.3".to_owned());
    // scip-typescript skips a file above 1mb (1,000,000 bytes) by default.
    let mut max_file_byte_size = 1_000_000;
    while let Some(flag) = args.next() {
        let value = args
            .next()
            .with_context(|| format!("{flag} needs a value"))?;
        match flag.as_str() {
            "--tsconfig" => tsconfig = Some(PathBuf::from(value)),
            "--output" => output = PathBuf::from(value),
            "--cwd" => cwd = PathBuf::from(value),
            "--lib" => lib = Some(value),
            "--lib-package" => {
                let (name, version) = value
                    .rsplit_once('@')
                    .context("--lib-package needs <name>@<version>")?;
                lib_package = (name.to_owned(), version.to_owned());
            }
            "--max-file-byte-size" => max_file_byte_size = value.parse()?,
            _ => bail!("unknown flag {flag}"),
        }
    }
    let cwd = cwd.canonicalize()?;
    let tsconfig = cwd
        .join(tsconfig.context("--tsconfig is necessary")?)
        .canonicalize()?;
    let lib = lib
        .map(|lib| -> Result<String> {
            Ok(Path::new(&lib).canonicalize()?.to_str().unwrap().to_owned())
        })
        .transpose()?;
    Ok(Options {
        tsconfig,
        output,
        cwd,
        lib,
        lib_package,
        max_file_byte_size,
    })
}

fn main() -> Result<()> {
    let options = parse_args()?;
    // The checker and the tree walk recurse deeply on large files.
    std::thread::Builder::new()
        .stack_size(1 << 30)
        .spawn(move || run(&options))?
        .join()
        .map_err(|_| anyhow::anyhow!("the indexer thread panicked"))?
}

fn run(options: &Options) -> Result<()> {
    let project = project::load(&options.tsconfig, options.lib.as_deref())?;
    let ctx = tsrs_compiler::Context::background();
    let mut checker = project.program.get_type_checker(&ctx);
    let project_root = options
        .tsconfig
        .parent()
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned();
    let mut state = ProjectState::new(Packages::new(project_root, options.lib_package.clone()));

    let mut output = BufWriter::new(File::create(&options.output)?);
    let project_root_url = format!("file://{}/", options.cwd.display());
    // Index messages that follow each other merge: each one adds documents.
    Index {
        metadata: MessageField::some(Metadata {
            tool_info: MessageField::some(ToolInfo {
                name: env!("CARGO_PKG_NAME").into(),
                version: env!("CARGO_PKG_VERSION").into(),
                ..ToolInfo::default()
            }),
            project_root: project_root_url,
            text_document_encoding: TextEncoding::UTF8.into(),
            ..Metadata::default()
        }),
        ..Index::default()
    }
    .write_to_writer(&mut output)?;

    let mut documents = 0;
    let mut occurrences = 0;
    for &file in &project.files {
        let file_name = file.file_name();
        if file.text().len() > options.max_file_byte_size {
            eprintln!(
                "skip {file_name}: larger than {} bytes",
                options.max_file_byte_size
            );
            continue;
        }
        let relative_path = Path::new(file_name)
            .strip_prefix(&options.cwd)
            .map_or_else(|_| file_name.to_owned(), |p| p.to_str().unwrap().to_owned());
        let document = Document {
            language: language(file_name).into(),
            relative_path,
            position_encoding: PositionEncoding::UTF16CodeUnitOffsetFromLineStart.into(),
            ..Document::default()
        };
        let document = FileIndexer::new(&mut checker, &mut state, file, document).index();
        if document.occurrences.is_empty() {
            continue;
        }
        documents += 1;
        occurrences += document.occurrences.len();
        Index {
            documents: vec![document],
            ..Index::default()
        }
        .write_to_writer(&mut output)?;
    }
    output.flush()?;
    eprintln!("wrote {documents} documents, {occurrences} occurrences");
    Ok(())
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
