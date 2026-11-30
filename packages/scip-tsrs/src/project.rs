//! Loads one tsconfig project into a tsrs program.

use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;

use anyhow::{Context as _, Result};
use tsrs_ast::SourceFile;
use tsrs_compiler::{Program, ProgramOptions, new_cached_fs_compiler_host, new_program};
use tsrs_core::P;
use tsrs_tsoptions::ParseConfigHost;
use tsrs_tsoptions::tsconfigparsing::get_parsed_command_line_of_config_file;
use tsrs_vfs::{FS, bundled, osvfs};

struct ConfigHost<'a> {
    fs: &'a dyn FS,
    current_directory: &'a str,
}

impl ParseConfigHost for ConfigHost<'_> {
    fn fs(&self) -> &dyn FS {
        self.fs
    }
    fn get_current_directory(&self) -> &str {
        self.current_directory
    }
}

pub struct Project {
    pub program: &'static Program,
    /// The source files of the config (`fileNames`), in program order.
    pub files: Vec<P<SourceFile>>,
}

/// Parses `tsconfig` and creates the program. `lib` replaces the bundled
/// TypeScript library directory.
pub fn load(tsconfig: &Path, lib: Option<&str>) -> Result<Project> {
    let directory = tsconfig
        .parent()
        .and_then(Path::to_str)
        .context("the tsconfig path has no UTF-8 parent directory")?;
    let config_name = tsconfig
        .to_str()
        .context("the tsconfig path is not UTF-8")?;
    let fs: Arc<dyn FS> = Arc::new(bundled::wrap_fs(osvfs::fs()));
    let host = ConfigHost {
        fs: &*fs,
        current_directory: directory,
    };
    let (parsed, errors) =
        get_parsed_command_line_of_config_file(config_name, None, None, &host, None);
    let parsed = parsed.context("tsrs could not read the tsconfig")?;
    // scip-typescript also continues when the config has errors.
    let error_count = errors.len() + parsed.errors.len();
    if error_count > 0 {
        eprintln!("tsconfig: {error_count} diagnostics (ignored)");
    }
    let roots: HashSet<String> = parsed.file_names().iter().cloned().collect();
    let library = lib.map_or_else(bundled::lib_path, str::to_owned);
    let compiler_host = new_cached_fs_compiler_host(directory, fs, &library, None, None, None);
    let program = new_program(ProgramOptions::new(P::new(parsed), compiler_host));
    let files: Vec<_> = program
        .source_files()
        .iter()
        .copied()
        .filter(|file| roots.contains(file.file_name()))
        .collect();
    eprintln!(
        "loaded {} of {} config files, {} program files",
        files.len(),
        roots.len(),
        program.source_files().len()
    );
    Ok(Project { program, files })
}
