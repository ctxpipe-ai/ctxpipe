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

use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;

use anyhow::{Context as _, Result};
use tsrs_checker::{CheckMode, ContextFlags, LiteralValue, TypeFormatFlags};
use tsrs_compiler::{
    CheckerHandle, Context, Program, ProgramOptions, new_cached_fs_compiler_host, new_program,
};
use tsrs_tsoptions::ParseConfigHost;
use tsrs_tsoptions::tsconfigparsing::get_parsed_command_line_of_config_file;
use tsrs_vfs::{FS, bundled, osvfs};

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

/// One tsconfig project in a tsrs program.
pub struct Project {
    program: &'static Program,
    /// The source files of the config (`fileNames`), in program order.
    files: Vec<P<SourceFile>>,
}

impl Project {
    /// Parses `tsconfig` and creates the program, with the bundled TypeScript
    /// libraries.
    pub fn load(tsconfig: &Path) -> Result<Project> {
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
        let compiler_host =
            new_cached_fs_compiler_host(directory, fs, &bundled::lib_path(), None, None, None);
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

    pub fn files(&self) -> &[P<SourceFile>] {
        &self.files
    }

    /// The one checker that answers all queries of the walk (ADR-077,
    /// decision 5).
    pub fn checker(&self) -> Checker {
        Checker {
            handle: self.program.get_type_checker(&Context::background()),
        }
    }
}

/// The checker queries of scip-typescript.
pub struct Checker {
    handle: CheckerHandle,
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
        self.handle.get_type_at_location(node)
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
    pub fn type_to_string(&mut self, ty: P<Type>) -> String {
        self.handle.type_to_string_exported(ty)
    }

    /// `checker.signatureToString(checker.getSignatureFromDeclaration(node))`.
    /// TypeScript 6 prints the signature of a constructor in the call style
    /// (`(a: string): C`); tsrs needs `WriteCallStyleSignature` for that.
    pub fn signature_of_declaration(&mut self, node: P<Node>) -> String {
        let signature = self.handle.get_signature_from_declaration_exported(node);
        self.handle.signature_to_string_ex(
            signature,
            None,
            TypeFormatFlags::WriteCallStyleSignature,
            None,
        )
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

/// True when a class has a constructor member.
pub fn has_constructor(class: P<Node>) -> bool {
    class
        .members()
        .iter()
        .any(|m| m.kind() == Kind::Constructor)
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
