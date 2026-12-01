//! The seam to the tsrs compiler crates (ADR-077, decision 1). All calls to a
//! `tsrs_*` crate and all `unsafe` code are in this module. The other modules
//! use only the types and the functions of this module. Thus a change of the
//! crate API changes only this module.
//!
//! The AST types (`Node`, `Symbol`, `Kind` and the flags) are re-exports, so
//! that the other modules can keep a node without a copy. The other modules
//! read them only through the traits `NodeApi`, `SymbolApi`, `SourceFileApi`
//! and `TypeApi` and the functions of this module, never through a method of
//! a tsrs crate.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;

use anyhow::{Context as _, Result};
use tsrs_checker::{
    CheckMode, ContextFlags, Flags, InternalFlags, LiteralValue, NodeBuilder, TypeFlags,
    TypeFormatFlags, new_node_builder,
};
use tsrs_compiler::diagnosticwriter::{FormattingOptions, write_format_diagnostic};
use tsrs_compiler::{
    CheckerHandle, Context, Program, ProgramOptions, ProgramRegions, free_unshared_program,
    new_cached_fs_compiler_host, new_program,
};
use tsrs_core::arena::{Region, escape_scratch_one_level};
use tsrs_core::tspath::{self, ComparePathsOptions};
use tsrs_core::{CompilerOptions, Tristate};
use tsrs_printer::{
    EmitContext, EmitTextWriter, PrintHandlers, PrinterOptions, get_single_line_string_writer,
    new_printer, new_scratch_emit_context, new_text_writer,
};
use tsrs_tsoptions::ParsedCommandLine;
use tsrs_tsoptions::tsconfigparsing::{
    ParseConfigHost, get_parsed_command_line_of_config_file,
    new_tsconfig_source_file_from_file_path, parse_json_source_file_config_file_content,
};
use tsrs_vfs::{FS, bundled, osvfs};

use tsrs_ast::Diagnostic;
pub use tsrs_ast::{Kind, Node, NodeFlags, SourceFile, Symbol, SymbolFlags};
pub use tsrs_checker::Type;
pub use tsrs_core::P;

/// The node accessors that the other modules use.
pub trait NodeApi {
    fn node_kind(&self) -> Kind;
    fn parent_node(&self) -> Option<P<Node>>;
    fn name_node(&self) -> Option<P<Node>>;
    fn initializer_node(&self) -> Option<P<Node>>;
    fn node_flags(&self) -> NodeFlags;
    /// The symbol that the binder gave to a declaration.
    fn declared_symbol(&self) -> Option<P<Symbol>>;
    /// Calls `visit` for each child, in source order.
    fn visit_children(&self, visit: &mut dyn FnMut(P<Node>));
}

impl NodeApi for P<Node> {
    fn node_kind(&self) -> Kind {
        self.kind()
    }
    fn parent_node(&self) -> Option<P<Node>> {
        self.parent()
    }
    fn name_node(&self) -> Option<P<Node>> {
        self.name()
    }
    fn initializer_node(&self) -> Option<P<Node>> {
        self.initializer()
    }
    fn node_flags(&self) -> NodeFlags {
        self.flags()
    }
    fn declared_symbol(&self) -> Option<P<Symbol>> {
        self.symbol()
    }
    fn visit_children(&self, visit: &mut dyn FnMut(P<Node>)) {
        self.for_each_child_static(&mut |child| {
            visit(child);
            false
        });
    }
}

/// The symbol accessors that the other modules use.
pub trait SymbolApi {
    fn symbol_flags(&self) -> SymbolFlags;
    fn declaration_nodes(&self) -> &'static [P<Node>];
    fn value_declaration_node(&self) -> Option<P<Node>>;
}

impl SymbolApi for P<Symbol> {
    fn symbol_flags(&self) -> SymbolFlags {
        self.flags()
    }
    fn declaration_nodes(&self) -> &'static [P<Node>] {
        self.declarations()
    }
    fn value_declaration_node(&self) -> Option<P<Node>> {
        self.value_declaration()
    }
}

/// The source file accessors that the other modules use.
pub trait SourceFileApi {
    fn root_node(&self) -> P<Node>;
    fn path(&self) -> &str;
    fn source_text(&self) -> &str;
}

impl SourceFileApi for P<SourceFile> {
    fn root_node(&self) -> P<Node> {
        self.as_node()
    }
    fn path(&self) -> &str {
        self.file_name()
    }
    fn source_text(&self) -> &str {
        self.text()
    }
}

/// The type accessors that the other modules use.
pub trait TypeApi {
    fn type_symbol(&self) -> Option<P<Symbol>>;
    /// The types of an intersection, or no types for another type.
    fn intersection_types(&self) -> &'static [P<Type>];
}

impl TypeApi for P<Type> {
    fn type_symbol(&self) -> Option<P<Symbol>> {
        self.symbol()
    }
    fn intersection_types(&self) -> &'static [P<Type>] {
        if self.is_intersection() {
            self.types()
        } else {
            &[]
        }
    }
}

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

/// The file system of the configs and the programs: the disk, with the
/// TypeScript libraries that tsrs embeds.
fn file_system() -> Arc<dyn FS> {
    Arc::new(bundled::wrap_fs(osvfs::fs()))
}

/// A parsed `tsconfig.json` or `jsconfig.json`.
pub struct Config {
    parsed: Box<ParsedCommandLine>,
}

/// The result of `Config::parse`.
pub enum ParsedConfig {
    Loaded {
        config: Config,
        /// One warning for each config error that an option that TypeScript 7
        /// removed causes. The parse ignores these errors (ADR-077, decision
        /// 3, difference 6).
        warnings: Vec<String>,
    },
    /// The config has errors. Each one is a diagnostic in the format of
    /// `ts.formatDiagnostics` (`tsconfig.json(2,14): error TS6053: ...`).
    Failed(Vec<String>),
}

impl Config {
    /// Parses the config file `path`. When `text` is set, the parse uses it as
    /// the text of the file, which then does not have to exist.
    ///
    /// A `jsconfig.json` gets the compiler options of `defaultCompilerOptions`
    /// in `src/main.ts` of scip-typescript 0.6.2, which win over the options
    /// of the file. 0.6.2 adds them only when the file has `compilerOptions`,
    /// and then TypeScript 6 does not set `allowJs`. Here a `jsconfig.json`
    /// always gets them, so that its JavaScript files are indexed.
    ///
    /// As in 0.6.2, the error TS18003 (no inputs) is not an error: a project
    /// with no files is not indexed. The diagnostics have paths relative to
    /// `cwd`.
    pub fn parse(path: &Path, text: Option<&str>, cwd: &Path) -> Result<ParsedConfig> {
        let name = path.to_str().context("the config path is not UTF-8")?;
        let directory = path
            .parent()
            .and_then(Path::to_str)
            .context("the config path has no UTF-8 parent directory")?;
        let fs = file_system();
        let host = ConfigHost {
            fs: &*fs,
            current_directory: directory,
        };
        let jsconfig = path.file_name() == Some("jsconfig.json".as_ref());
        let defaults = CompilerOptions {
            allow_js: Tristate::True,
            max_node_module_js_depth: Some(2),
            allow_synthetic_default_imports: Tristate::True,
            skip_lib_check: Tristate::True,
            no_emit: Tristate::True,
            ..CompilerOptions::default()
        };
        let existing = jsconfig.then_some(&defaults);
        let (parsed, mut errors) = match text {
            Some(text) => {
                let source = new_tsconfig_source_file_from_file_path(
                    name,
                    tspath::to_path(name, directory, fs.use_case_sensitive_file_names()),
                    text,
                );
                let parsed = parse_json_source_file_config_file_content(
                    source,
                    &host,
                    directory,
                    existing,
                    None,
                    name,
                    &[],
                    None,
                );
                (Some(parsed), Vec::new())
            }
            None => get_parsed_command_line_of_config_file(name, existing, None, &host, None),
        };
        if let Some(parsed) = &parsed {
            errors.extend(parsed.errors.iter().copied());
        }
        // TS18003: "No inputs were found in config file".
        errors.retain(|error| error.code() != 18003);
        let mut warnings = Vec::new();
        errors.retain(|&error| match removed_option(error) {
            Some(warning) => {
                warnings.push(warning);
                false
            }
            None => true,
        });
        let format = FormattingOptions {
            compare_paths_options: ComparePathsOptions {
                use_case_sensitive_file_names: fs.use_case_sensitive_file_names(),
                current_directory: cwd.to_str().unwrap_or_default().to_owned(),
            },
            new_line: "\n".into(),
        };
        let formatted: Vec<String> = errors
            .iter()
            .map(|&error| {
                let mut out = Vec::new();
                write_format_diagnostic(&mut out, error, &format);
                String::from_utf8_lossy(&out).into_owned()
            })
            .collect();
        match parsed {
            Some(parsed) if errors.is_empty() => Ok(ParsedConfig::Loaded {
                config: Config {
                    parsed: Box::new(parsed),
                },
                warnings,
            }),
            _ => Ok(ParsedConfig::Failed(formatted)),
        }
    }

    /// The source files of the config (`fileNames`).
    pub fn file_names(&self) -> &[String] {
        self.parsed.file_names()
    }

    /// The paths of the project references, as the config resolves them: a
    /// directory or a config file.
    pub fn references(&self) -> Vec<String> {
        self.parsed
            .project_references()
            .iter()
            .map(|reference| reference.path.clone())
            .collect()
    }
}

/// The warning for a config error that only an option that TypeScript 7
/// removed causes. TypeScript 6 (and thus scip-typescript 0.6.2) accepts
/// these options and these values. tsrs does not set an option that has such
/// an error, which is the same as a config without the option.
fn removed_option(error: P<Diagnostic>) -> Option<String> {
    // The options of TypeScript 6.0.3 that tsrs does not know.
    const REMOVED_OPTIONS: [&str; 9] = [
        "charset",
        "importsNotUsedAsValues",
        "keyofStringsOnly",
        "noImplicitUseStrict",
        "noStrictGenericChecks",
        "out",
        "preserveValueImports",
        "suppressExcessPropertyErrors",
        "suppressImplicitAnyIndexErrors",
    ];
    // The values of TypeScript 6.0.3 that tsrs does not accept.
    const REMOVED_VALUES: [(&str, &str); 2] = [("--target", "es3"), ("--module", "none")];
    // TS5023: "Unknown compiler option '{0}'."
    const UNKNOWN_COMPILER_OPTION: i32 = 5023;
    // TS6046: "Argument for '{0}' option must be: {1}."
    const INVALID_OPTION_VALUE: i32 = 6046;
    let option = error.message_args().first()?;
    match error.code() {
        UNKNOWN_COMPILER_OPTION if REMOVED_OPTIONS.contains(&option.as_str()) => Some(format!(
            "TypeScript 7 removed the option '{option}'. The indexer ignores it."
        )),
        INVALID_OPTION_VALUE => {
            let text = error.file()?.text();
            let value = text.get(error.pos()? as usize..error.end()? as usize)?;
            let value = value.trim().trim_matches('"').to_ascii_lowercase();
            REMOVED_VALUES
                .contains(&(option.as_str(), value.as_str()))
                .then(|| {
                    format!(
                        "TypeScript 7 removed the value '{value}' of the option '{}'. The indexer \
                     ignores the option.",
                        option.trim_start_matches('-')
                    )
                })
        }
        _ => None,
    }
}

/// The program of one config (`Project::with`). Dropping it frees the program
/// and all that the program, its checker and its file loader allocated
/// (ADR-077, decision 5).
pub struct Project {
    program: &'static Program,
    /// The source files of the config (`fileNames`), in program order.
    files: Vec<P<SourceFile>>,
    /// The one checker that answers all queries of the walk (ADR-077,
    /// decision 5). `None` only in `drop`.
    checker: Option<Checker>,
}

impl Project {
    /// Creates the program of `config`, with the bundled TypeScript
    /// libraries, and gives it to `index`. The program is freed when `index`
    /// returns, so `index` must not keep a node, a symbol or a type of it.
    pub fn with<R>(config: Config, index: impl FnOnce(&mut Project) -> R) -> R {
        index(&mut Project::load(config))
    }

    fn load(config: Config) -> Project {
        let roots: HashSet<String> = config.file_names().iter().cloned().collect();
        let directory = tspath::get_directory_path(config.parsed.config_name());
        let compiler_host = new_cached_fs_compiler_host(
            &directory,
            file_system(),
            &bundled::lib_path(),
            None,
            None,
            None,
        );
        // scip-typescript 0.6.2 gives the program no project references. An
        // import of a referenced project then resolves to its source files
        // through the module resolution, not to its declaration outputs.
        let mut parsed = *config.parsed;
        parsed.parsed_config.project_references.clear();
        parsed.parsed_config.project_references_is_nil = true;
        let mut options = ProgramOptions::new(P::new(parsed), compiler_host);
        // The checker and the file loader allocate in regions of their own,
        // which `free_unshared_program` gives back. Without them, tsrs leaks
        // each program. These are the options of `Project::load_config` in
        // `src/project.rs` of daikonic-org/scip-tsrs, commit 22d6543.
        options.checker_regions = true;
        options.checker_diagnostic_regions = true;
        options.regions = Some(Arc::new(ProgramRegions::default()));
        // The lazy member tables of tsrs (`--lazyMembers` of the tsrs command
        // line, `tsrs_core/src/lazymembers.rs`): the checker makes the member
        // symbol of an instantiated class, interface, tuple or mapped type
        // only when a query needs it. The index stays the same, and the peak
        // memory on vscode `src` is about 280 MB smaller (CTX-1881). A
        // checker reads the setting when the program makes it.
        tsrs_core::lazymembers::set_from_cli(true);
        let program = new_program(options);
        let files = program
            .source_files()
            .iter()
            .copied()
            .filter(|file| roots.contains(file.file_name()))
            .collect();
        let checker = Checker {
            handle: program.get_type_checker(&Context::background()),
            no_error_truncation: program.options().no_error_truncation == Tristate::True,
            printer: None,
            type_texts: HashMap::new(),
            node_types: HashMap::new(),
        };
        Project {
            program,
            files,
            checker: Some(checker),
        }
    }

    pub fn files(&self) -> &[P<SourceFile>] {
        &self.files
    }

    pub fn checker(&mut self) -> &mut Checker {
        self.checker.as_mut().expect("the checker lives until drop")
    }
}

/// `to_node_builder_flags` of tsrs (`tsrs_checker/src/printer.rs`).
fn node_builder_flags(flags: TypeFormatFlags) -> Flags {
    Flags::from_bits_retain((flags & TypeFormatFlags::NodeBuilderFlagsMask).bits())
}

impl Drop for Project {
    fn drop(&mut self) {
        // The hover text nodes go first, then the checker handle, which holds
        // the lock of a checker of the program.
        if let Some(checker) = &mut self.checker {
            checker.end_file();
        }
        self.checker = None;
        // SAFETY: `new_program` made the program, and no other program shares
        // its data. The checker is gone, and the contract of `Project::with`
        // makes the caller drop each node, symbol and type of the program.
        // After this, nothing reads the program. As `Drop for Project` in
        // `src/project.rs` of daikonic-org/scip-tsrs, commit 22d6543.
        unsafe { free_unshared_program(self.program) };
    }
}

/// The checker queries of scip-typescript.
pub struct Checker {
    handle: CheckerHandle,
    /// `compilerOptions.noErrorTruncation`, for `type_to_string`.
    no_error_truncation: bool,
    /// The node builder of the hover text of the current file
    /// (`type_to_string`, `signature_of_declaration`). `end_file` frees it.
    printer: Option<ScratchPrinter>,
    /// The text of each type that `type_to_string` printed. The text of a
    /// type does not change, but each print of it allocates in the checker
    /// region again (vscode `src`: 1.4 million prints of types already
    /// printed, about 90 MB of the checker region).
    type_texts: HashMap<P<Type>, String>,
    /// The type of each node that `type_at_location` gave. Each query of a
    /// node allocates in the checker region again (vscode `src`: 164,000
    /// queries of nodes already queried, about 50 MB of the checker region).
    node_types: HashMap<P<Node>, P<Type>>,
}

/// A node builder whose nodes live in a scratch region of their own. The
/// node builder of `Checker::type_to_string_exported` keeps each node that it
/// makes in the region of the checker until the program is freed, because
/// tsrs has no garbage collector. On vscode `src`, that is more than 1 GB of
/// hover text nodes. Declaration emit of tsrs has the same problem and frees
/// its nodes with a scratch region for each file (`emit_each_file` in
/// `tsrs_compiler/src/program_emit.rs`, notes/mem-emit-regions.md of tsrs).
/// This is that pattern: the emit context and each node that the node builder
/// makes go to the scratch region (`new_scratch_emit_context`, `P::new_scratch`),
/// and the checker escapes to its own region (`escape_scratch_one_level`, as
/// `CheckerSlot::with`), so that its types, symbols and caches outlive the
/// scratch region.
struct ScratchPrinter {
    region: Region,
    emit_context: P<EmitContext>,
    node_builder: P<NodeBuilder>,
}

impl ScratchPrinter {
    fn new(checker: &CheckerHandle) -> ScratchPrinter {
        // 1 MiB: the first chunk of a file emit region of tsrs is of the same order.
        let region = Region::new_scratch(1 << 20);
        let (emit_context, node_builder) = {
            let _scratch = region.enter_scratch();
            let emit_context = new_scratch_emit_context();
            (emit_context, new_node_builder(checker, emit_context))
        };
        ScratchPrinter {
            region,
            emit_context,
            node_builder,
        }
    }
}

impl Checker {
    pub fn symbol_at_location(&mut self, node: P<Node>) -> Option<P<Symbol>> {
        self.handle.get_symbol_at_location_exported(node)
    }

    pub fn aliased_symbol(&mut self, symbol: P<Symbol>) -> P<Symbol> {
        self.handle.get_aliased_symbol(symbol)
    }

    pub fn contextual_type(&mut self, node: P<Node>) -> Option<P<Type>> {
        self.handle
            .get_contextual_type_exported(node, ContextFlags::None)
    }

    pub fn non_nullable_type(&mut self, ty: P<Type>) -> P<Type> {
        self.handle.get_non_nullable_type(ty)
    }

    pub fn property_of_type(&mut self, ty: P<Type>, name: &str) -> Option<P<Symbol>> {
        self.handle.get_property_of_type_exported(ty, name)
    }

    pub fn type_at_location(&mut self, node: P<Node>) -> P<Type> {
        *self
            .node_types
            .entry(node)
            .or_insert_with(|| self.handle.get_type_at_location(node))
    }

    pub fn shorthand_assignment_value_symbol(&mut self, node: P<Node>) -> Option<P<Symbol>> {
        self.handle
            .get_shorthand_assignment_value_symbol(Some(node))
    }

    /// The first parameter of the resolved signature of a call-like node.
    pub fn first_parameter_of_resolved_signature(&mut self, node: P<Node>) -> Option<P<Symbol>> {
        let signature = self
            .handle
            .get_resolved_signature(node, None, CheckMode::Normal);
        signature.parameters().first().copied()
    }

    pub fn type_of_symbol_at_location(
        &mut self,
        symbol: P<Symbol>,
        node: P<Node>,
    ) -> Option<P<Type>> {
        self.handle
            .get_type_of_symbol_at_location(symbol, Some(node))
    }

    /// `checker.typeToString(type)`, with the default flags of TypeScript.
    /// This is `Checker::type_to_string_ex_with` of tsrs
    /// (`tsrs_checker/src/printer.rs`) with no enclosing declaration and no
    /// verbosity context, on the scratch node builder of the file
    /// (`ScratchPrinter`). The text is the same. The serialization level of
    /// the checker is private: it limits only the nested calls of
    /// diagnostics, whose text the indexer does not read.
    pub fn type_to_string(&mut self, ty: P<Type>) -> String {
        if let Some(text) = self.type_texts.get(&ty) {
            return text.clone();
        }
        let text = self.print_type(ty);
        self.type_texts.insert(ty, text.clone());
        text
    }

    /// Prints the text of a type, without the `type_texts` cache.
    fn print_type(&mut self, ty: P<Type>) -> String {
        // `DEFAULT_MAXIMUM_TRUNCATION_LENGTH` and
        // `NO_TRUNCATION_MAXIMUM_TRUNCATION_LENGTH` of tsrs.
        const DEFAULT_MAXIMUM_TRUNCATION_LENGTH: usize = 160;
        const NO_TRUNCATION_MAXIMUM_TRUNCATION_LENGTH: usize = 1_000_000;
        let flags = TypeFormatFlags::AllowUniqueESSymbolType
            | TypeFormatFlags::UseAliasDefinedOutsideCurrentScope;
        let mut node_builder_flags = node_builder_flags(flags) | Flags::IgnoreErrors;
        if self.no_error_truncation {
            node_builder_flags |= Flags::NoTruncation;
        }
        // The unresolved type keeps its synthesized comment (`any /* unresolved */`).
        let remove_comments = !(ty.flags().intersects(TypeFlags::Any)
            && ty.as_intrinsic_type().intrinsic_name() == "unresolved");
        let options = PrinterOptions {
            remove_comments,
            ..PrinterOptions::default()
        };
        let result = self.print_scratch(options, new_text_writer("", 0), |node_builder, handle| {
            node_builder
                .type_to_type_node(
                    handle,
                    ty,
                    None,
                    node_builder_flags,
                    InternalFlags::None,
                    None,
                )
                .expect("should always get typenode")
        });
        let max_length = if self.no_error_truncation {
            NO_TRUNCATION_MAXIMUM_TRUNCATION_LENGTH * 2
        } else {
            DEFAULT_MAXIMUM_TRUNCATION_LENGTH * 2
        };
        if !result.is_empty() && result.len() >= max_length {
            // As tsrs: a cut inside a UTF-8 character gives U+FFFD.
            let cut = &result.as_bytes()[..max_length - "...".len()];
            return String::from_utf8_lossy(cut).into_owned() + "...";
        }
        result
    }

    /// `checker.signatureToString(checker.getSignatureFromDeclaration(node))`.
    /// TypeScript 6 prints the signature of a constructor in the call style
    /// (`(a: string): C`); tsrs needs `WriteCallStyleSignature` for that. This
    /// is `Checker::signature_to_string_ex` of tsrs
    /// (`tsrs_checker/src/printer.rs`) with these flags, no enclosing
    /// declaration and no verbosity context, on the scratch node builder of
    /// the file (`ScratchPrinter`).
    pub fn signature_of_declaration(&mut self, node: P<Node>) -> String {
        let signature = self.handle.get_signature_from_declaration_exported(node);
        let flags = node_builder_flags(TypeFormatFlags::WriteCallStyleSignature)
            | Flags::IgnoreErrors
            | Flags::WriteTypeParametersInQualifiedName;
        let options = PrinterOptions {
            remove_comments: true,
            omit_trailing_semicolon: true,
            never_ascii_escape: true,
            ..PrinterOptions::default()
        };
        let (writer, _) = get_single_line_string_writer();
        self.print_scratch(options, writer, |node_builder, handle| {
            // With `WriteCallStyleSignature`, a construct signature is a call signature too.
            node_builder
                .signature_to_signature_declaration(
                    handle,
                    signature,
                    Kind::CallSignature,
                    None,
                    flags,
                    InternalFlags::None,
                    None,
                )
                .expect("a signature declaration")
        })
    }

    /// Prints the node that `build` makes with the scratch node builder of the
    /// file (`ScratchPrinter`). While `build` runs, the scratch region is the
    /// scratch region of the thread, and the checker allocates in its own
    /// region (`escape_scratch_one_level`).
    fn print_scratch(
        &mut self,
        options: PrinterOptions,
        mut writer: Box<dyn EmitTextWriter>,
        build: impl FnOnce(P<NodeBuilder>, &mut CheckerHandle) -> P<Node>,
    ) -> String {
        let printer = self
            .printer
            .get_or_insert_with(|| ScratchPrinter::new(&self.handle));
        let (node_builder, emit_context) = (printer.node_builder, printer.emit_context);
        let _scratch = printer.region.enter_scratch();
        let _checker = escape_scratch_one_level();
        let node = build(node_builder, &mut self.handle);
        new_printer(options, PrintHandlers::default(), Some(emit_context)).write(
            node,
            None,
            &mut *writer,
            None,
        );
        writer.string()
    }

    /// Frees the hover text nodes of the file (`ScratchPrinter`). As
    /// `emit_each_file` of tsrs, the checker first forgets its cache entries
    /// whose keys are in the scratch region.
    pub fn end_file(&mut self) {
        if let Some(printer) = self.printer.take() {
            self.handle.forget_scratch_keyed_caches();
            drop(printer);
        }
    }

    /// The constant value of an enum member as JavaScript writes it. As in
    /// scip-typescript, a value that is falsy in JavaScript (`0`, `''`) gives
    /// `None`.
    pub fn constant_value(&mut self, node: P<Node>) -> Option<String> {
        match self.handle.get_constant_value(node)? {
            LiteralValue::String(text) if !text.is_empty() => Some(text.to_owned()),
            LiteralValue::Number(number) => {
                let text = number.to_string();
                (text != "0" && text != "NaN").then_some(text)
            }
            _ => None,
        }
    }

    pub fn declared_type_of_symbol(&mut self, symbol: P<Symbol>) -> P<Type> {
        self.handle.get_declared_type_of_symbol_exported(symbol)
    }

    /// The base types of a class or an interface type.
    pub fn base_types(&mut self, ty: P<Type>) -> &'static [P<Type>] {
        self.handle.get_base_types_exported(ty)
    }

    /// The global value `Object`: `checker.resolveName('Object', undefined,
    /// SymbolFlags.Value, false)`.
    pub fn global_object(&mut self) -> Option<P<Symbol>> {
        self.handle
            .resolve_name_exported("Object", None::<P<Node>>, SymbolFlags::Value, false)
    }

    /// The JSDoc comment of a symbol as plain text. When a declaration has no
    /// comment of its own, the documentation helper of `tsrs_ls` takes the
    /// comment of the base member or the `@param` tag (ADR-077, decision 9).
    pub fn documentation_comment(&mut self, symbol: P<Symbol>) -> String {
        tsrs_ls::get_symbol_documentation_comment(&mut self.handle, Some(symbol))
    }

    /// The text of the first `@deprecated` tag of a symbol.
    pub fn deprecated_message(&mut self, symbol: P<Symbol>) -> Option<String> {
        tsrs_ls::get_symbol_jsdoc_tags(Some(symbol))
            .into_iter()
            .find(|tag| tag.name == "deprecated")
            .map(|tag| tag.text)
    }
}

/// The source text of a node, without its leading trivia.
pub fn text_of_node(node: P<Node>) -> String {
    tsrs_scanner::get_text_of_node(node)
}

/// The start of the first token of a node, without JSDoc.
pub fn token_start(node: P<Node>, file: P<SourceFile>) -> u32 {
    tsrs_scanner::get_token_pos_of_node(node, file, false)
}

/// The line and the UTF-16 character of a position.
pub fn line_and_utf16_character(file: P<SourceFile>, position: u32) -> (u32, u32) {
    let (line, character) =
        tsrs_scanner::get_ecma_line_and_utf16_character_of_position(&*file, position);
    (line as u32, character)
}

pub fn source_file_of_node(node: P<Node>) -> Option<P<SourceFile>> {
    tsrs_ast::get_source_file_of_node(node)
}

pub fn is_string_literal_like(node: P<Node>) -> bool {
    tsrs_ast::is_string_literal_like(node)
}

/// The text of an identifier or of a literal: for a string literal, its value.
pub fn identifier_or_literal_value(node: P<Node>) -> String {
    utf8(node.text().as_bytes())
}

/// The file name of a `SourceFile` node.
pub fn source_file_name(node: P<Node>) -> String {
    node.as_source_file().file_name().to_owned()
}

/// The end position of a parsed node.
pub fn node_end(node: P<Node>) -> u32 {
    node.end().expect_source("a parsed node has an end")
}

/// The type name of a `TypeReference` node.
pub fn type_reference_name(node: P<Node>) -> P<Node> {
    node.as_type_reference_node().type_name()
}

/// The number of declarations in a `VariableDeclarationList` node.
pub fn declaration_count(list: P<Node>) -> usize {
    list.as_variable_declaration_list()
        .declarations
        .nodes()
        .len()
}

/// The members of a class, an interface or a type literal.
pub fn members(node: P<Node>) -> &'static [P<Node>] {
    node.members()
}

/// The names of the `extends` and the `implements` clauses of a class or an
/// interface, in source order. tsrs gives the clause element of an interface
/// as a `TypeReference`; its name is the expression of TypeScript 6.
pub fn heritage_expressions(node: P<Node>) -> Vec<P<Node>> {
    [Kind::ExtendsKeyword, Kind::ImplementsKeyword]
        .into_iter()
        .flat_map(|kind| tsrs_ast::get_heritage_elements(node, kind))
        .map(|&element| tsrs_ast::get_heritage_clause_element_name(element))
        .collect()
}

/// The left side, the operator and the right side of a binary expression.
pub fn binary_expression(node: P<Node>) -> Option<(P<Node>, Kind, P<Node>)> {
    (node.kind() == Kind::BinaryExpression).then(|| {
        let binary = node.as_binary_expression();
        (binary.left, binary.operator_token.kind(), binary.right())
    })
}

/// The object and the name of `a.b`, or the object and the argument of
/// `a[b]`.
pub fn access_expression(node: P<Node>) -> Option<(P<Node>, P<Node>)> {
    match node.kind() {
        Kind::PropertyAccessExpression => {
            let access = node.as_property_access_expression();
            Some((access.expression, access.name))
        }
        Kind::ElementAccessExpression => {
            let access = node.as_element_access_expression();
            Some((access.expression, access.argument_expression))
        }
        _ => None,
    }
}

/// The callee and the arguments of a call expression.
pub fn call_expression(node: P<Node>) -> Option<(P<Node>, &'static [P<Node>])> {
    (node.kind() == Kind::CallExpression).then(|| (node.expression().unwrap(), node.arguments()))
}

/// The expression of a computed property name `[expression]`.
pub fn computed_property_expression(node: P<Node>) -> Option<P<Node>> {
    (node.kind() == Kind::ComputedPropertyName)
        .then(|| node.expression())
        .flatten()
}

/// The first constructor member of a class.
pub fn constructor_member(class: P<Node>) -> Option<P<Node>> {
    class
        .members()
        .iter()
        .copied()
        .find(|m| m.kind() == Kind::Constructor)
}

pub fn try_get_text_of_property_name(node: P<Node>) -> Option<String> {
    tsrs_ast::try_get_text_of_property_name(node).map(|text| utf8(text.as_bytes()))
}

/// tsrs keeps the value of a string literal as WTF-8: a lone UTF-16 surrogate
/// is the three bytes `ED A0..=BF 80..=BF`, which are not UTF-8. A protobuf
/// string must be UTF-8. As the UTF-8 encoder of scip-typescript, this writes
/// one U+FFFD for each lone surrogate.
fn utf8(bytes: &[u8]) -> String {
    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.to_owned();
    }
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == 0xED
            && matches!(bytes.get(index + 1), Some(0xA0..=0xBF))
            && matches!(bytes.get(index + 2), Some(0x80..=0xBF))
        {
            out.extend_from_slice("\u{FFFD}".as_bytes());
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn is_class_like(node: P<Node>) -> bool {
    tsrs_ast::is_class_like(node)
}

pub fn is_function_like(node: P<Node>) -> bool {
    tsrs_ast::is_function_like(node)
}

pub fn is_in_js_file(node: P<Node>) -> bool {
    tsrs_ast::is_in_js_file(node)
}

pub fn is_variable_declaration_initialized_to_bare_or_accessed_require(node: P<Node>) -> bool {
    tsrs_ast::is_variable_declaration_initialized_to_bare_or_accessed_require(node)
}

pub fn has_static_modifier(node: P<Node>) -> bool {
    tsrs_ast::has_static_modifier(node)
}

#[cfg(test)]
mod tests {
    use super::utf8;

    #[test]
    fn utf8_writes_one_replacement_character_for_each_lone_surrogate() {
        // `'\ud800' + 'a' + '😀' + '\udfff'` in WTF-8.
        let wtf8 = b"\xED\xA0\x80a\xF0\x9F\x98\x80\xED\xBF\xBF";
        assert_eq!(utf8(wtf8), "\u{FFFD}a😀\u{FFFD}");
        assert_eq!(utf8("café".as_bytes()), "café");
    }
}
