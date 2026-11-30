//! The occurrences and symbols of one source file. This follows `FileIndexer`
//! of scip-typescript 0.6.2 (`src/FileIndexer.ts`), so that the symbol strings
//! are the same.
//!
//! Not ported yet:
//! - documentation (hover text and JSDoc), diagnostics, and relationships;
//! - prototype assignments in JavaScript (`C.prototype.m = ...`,
//!   `Object.defineProperty`);
//! - Svelte.

use std::collections::{HashMap, HashSet};

use protobuf::EnumOrUnknown;
use scip::types::symbol_information::Kind as SymbolKind;
use scip::types::{Document, Occurrence, SymbolInformation, SymbolRole};
use tsrs_ast::{self as ast, Kind, Node, NodeFlags, SourceFile, Symbol, SymbolFlags};
use tsrs_checker::{CheckMode, ContextFlags};
use tsrs_compiler::Checker;
use tsrs_core::P;
use tsrs_scanner::{
    get_ecma_line_and_utf16_character_of_position, get_text_of_node, get_token_pos_of_node,
};

use crate::packages::Packages;
use crate::symbol::{self, Suffix};

const DEFINITION: i32 = SymbolRole::Definition as i32;

/// A SCIP range: `[line, start, end]` on one line, or
/// `[start line, start, end line, end]`.
type Range = Vec<i32>;

/// The state that all files of one project share.
pub struct ProjectState {
    pub packages: Packages,
    /// The global symbols of declaration nodes, in all files.
    global_symbols: HashMap<P<Node>, String>,
    has_constructor: HashMap<P<Node>, bool>,
}

impl ProjectState {
    pub fn new(packages: Packages) -> ProjectState {
        ProjectState {
            packages,
            global_symbols: HashMap::new(),
            has_constructor: HashMap::new(),
        }
    }
}

pub struct FileIndexer<'a> {
    checker: &'a mut Checker,
    state: &'a mut ProjectState,
    file: P<SourceFile>,
    document: Document,
    local_counter: u32,
    property_counters: HashMap<String, u32>,
    local_symbols: HashMap<P<Node>, String>,
    occurrence_keys: HashSet<(Range, i32, String)>,
    defined_symbols: HashSet<String>,
}

impl<'a> FileIndexer<'a> {
    pub fn new(
        checker: &'a mut Checker,
        state: &'a mut ProjectState,
        file: P<SourceFile>,
        document: Document,
    ) -> FileIndexer<'a> {
        FileIndexer {
            checker,
            state,
            file,
            document,
            local_counter: 0,
            property_counters: HashMap::new(),
            local_symbols: HashMap::new(),
            occurrence_keys: HashSet::new(),
            defined_symbols: HashSet::new(),
        }
    }

    pub fn index(mut self) -> Document {
        let root = self.file.as_node();
        let symbol = self.scip_symbol(root);
        if !symbol.is_empty() {
            let enclosing = self.node_range(root);
            self.push_occurrence(vec![0, 0, 0], Some(enclosing), symbol.clone(), DEFINITION);
            let display_name = file_basename(self.file.file_name()).to_owned();
            self.push_symbol_information(symbol, SymbolKind::File, display_name);
        }
        self.visit(root);
        self.document
    }

    fn visit(&mut self, node: P<Node>) {
        // TypeScript 7 re-parses JSDoc types of JavaScript files into the
        // tree. TypeScript 6 does not, so scip-typescript does not see them.
        if node.flags().contains(NodeFlags::Reparsed) {
            return;
        }
        let kind = node.kind();
        if matches!(
            kind,
            Kind::Constructor | Kind::Identifier | Kind::PrivateIdentifier
        ) || ast::is_string_literal_like(node)
        {
            if let Some(symbol) = self.ts_symbol_at_location(node) {
                self.visit_symbol_occurrence(node, symbol);
            }
        }
        node.for_each_child_static(&mut |child| {
            self.visit(child);
            false
        });
    }

    /// The checker symbol at a name. An alias at its import declaration
    /// resolves to the imported symbol (as go-to-definition does).
    fn ts_symbol_at_location(&mut self, node: P<Node>) -> Option<P<Symbol>> {
        if node.kind() == Kind::Constructor {
            // scip-typescript asks for the symbol of the first token. Only the
            // `constructor` keyword has one: the symbol of the class.
            self.constructor_keyword_start(node)?;
            return node.parent()?.symbol();
        }
        let symbol = self.checker.get_symbol_at_location_exported(node)?;
        if symbol.flags().contains(SymbolFlags::Alias)
            && node.kind() == Kind::Identifier
            && let Some(&first) = symbol.declarations().first()
            && (node.parent() == Some(first) || should_skip_alias(first))
        {
            let aliased = self.checker.get_aliased_symbol(symbol);
            // The unknown symbol has no declarations: keep the alias then.
            if !aliased.declarations().is_empty() {
                return Some(aliased);
            }
        }
        Some(symbol)
    }

    fn visit_symbol_occurrence(&mut self, node: P<Node>, symbol: P<Symbol>) {
        let is_constructor = node.kind() == Kind::Constructor;
        let range = if is_constructor {
            let start = self.constructor_keyword_start(node).unwrap();
            self.range(start, start + "constructor".len() as u32)
        } else {
            self.node_range(node)
        };
        let parent = node.parent().unwrap();
        let mut declarations = self.declarations_for_property_assignment(node);
        let is_definition_node = declarations.is_empty() && is_definition(node);
        let role = if is_definition_node { DEFINITION } else { 0 };
        if declarations.is_empty() {
            declarations = if is_constructor {
                vec![node]
            } else if is_definition_node {
                // Only one definition at a definition site, also when a name
                // has a value and a type declaration.
                vec![parent]
            } else {
                symbol.declarations().to_vec()
            };
        }
        for declaration in declarations {
            let mut scip_symbol = self.scip_symbol(declaration);
            let enclosing_range =
                if is_definition_node && !scip_symbol.is_empty() && !symbol::is_local(&scip_symbol)
                {
                    self.enclosing_range(declaration)
                } else {
                    None
                };
            if is_new_target(node)
                && declaration.kind() == Kind::ClassDeclaration
                && self.has_constructor(declaration)
            {
                scip_symbol += &symbol::descriptor("<constructor>", Suffix::Method);
            }
            if scip_symbol.is_empty() {
                continue;
            }
            self.push_occurrence(range.clone(), enclosing_range, scip_symbol.clone(), role);
            if is_definition_node {
                let kind = symbol_kind(declaration, symbol);
                let display_name = if is_constructor {
                    "constructor".to_owned()
                } else {
                    node.text().to_owned()
                };
                self.push_symbol_information(scip_symbol, kind, display_name);
                self.handle_object_binding_pattern(node, &range);
                break;
            }
        }
        self.handle_shorthand_property_value(parent, &range);
    }

    /// The properties of the contextual type that an object literal member or
    /// a JSX attribute names.
    fn declarations_for_property_assignment(&mut self, node: P<Node>) -> Vec<P<Node>> {
        let Some(element) = containing_object_literal_element(node) else {
            return Vec::new();
        };
        let object = element.parent().unwrap();
        let Some(contextual) = self
            .checker
            .get_contextual_type_exported(object, ContextFlags::None)
        else {
            return Vec::new();
        };
        let owner = self.checker.get_non_nullable_type(contextual);
        let Some(name) = element.name().and_then(ast::try_get_text_of_property_name) else {
            return Vec::new();
        };
        let Some(property) = self.checker.get_property_of_type_exported(owner, &name) else {
            return Vec::new();
        };
        let declarations = property.declarations();
        // An inferred object type can resolve a property back to itself. That
        // is a definition, not a reference.
        if declarations.contains(&element) {
            return Vec::new();
        }
        declarations.to_vec()
    }

    /// A destructured property is also a reference to the property of the
    /// type: in `({property}) => property`, `property` is both.
    fn handle_object_binding_pattern(&mut self, node: P<Node>, range: &Range) {
        let parent = node.parent().unwrap();
        if node.kind() != Kind::Identifier
            || parent.kind() != Kind::BindingElement
            || parent.parent().map(|p| p.kind()) != Some(Kind::ObjectBindingPattern)
        {
            return;
        }
        let pattern = parent.parent().unwrap();
        let ty = self.checker.get_type_at_location(pattern);
        let name = get_text_of_node(node);
        let Some(property) = self.checker.get_property_of_type_exported(ty, &name) else {
            return;
        };
        for &declaration in property.declarations() {
            let symbol = self.scip_symbol(declaration);
            if !symbol.is_empty() {
                self.push_occurrence(range.clone(), None, symbol, 0);
            }
        }
    }

    /// A shorthand property `{a}` is a property and a reference to the value `a`.
    fn handle_shorthand_property_value(&mut self, declaration: P<Node>, range: &Range) {
        if declaration.kind() != Kind::ShorthandPropertyAssignment {
            return;
        }
        let Some(mut value) = self
            .checker
            .get_shorthand_assignment_value_symbol(Some(declaration))
        else {
            return;
        };
        if value.flags().contains(SymbolFlags::Alias) {
            value = self.checker.get_aliased_symbol(value);
        }
        for &declaration in value.declarations() {
            let symbol = self.scip_symbol(declaration);
            if !symbol.is_empty() {
                self.push_occurrence(range.clone(), None, symbol, 0);
            }
        }
    }

    fn push_occurrence(
        &mut self,
        range: Range,
        enclosing_range: Option<Range>,
        symbol: String,
        role: i32,
    ) {
        if !self
            .occurrence_keys
            .insert((range.clone(), role, symbol.clone()))
        {
            return;
        }
        self.document.occurrences.push(Occurrence {
            range,
            enclosing_range: enclosing_range.unwrap_or_default(),
            symbol,
            symbol_roles: role,
            ..Occurrence::default()
        });
    }

    fn push_symbol_information(&mut self, symbol: String, kind: SymbolKind, display_name: String) {
        // Overloads share one symbol. Keep the first entry.
        if !self.defined_symbols.insert(symbol.clone()) {
            return;
        }
        self.document.symbols.push(SymbolInformation {
            symbol,
            kind: EnumOrUnknown::new(kind),
            display_name,
            ..SymbolInformation::default()
        });
    }

    /// The SCIP symbol of a declaration node, cached per node.
    fn scip_symbol(&mut self, node: P<Node>) -> String {
        if let Some(cached) = self
            .state
            .global_symbols
            .get(&node)
            .or_else(|| self.local_symbols.get(&node))
        {
            return cached.clone();
        }
        match node.kind() {
            Kind::Block => return String::new(),
            Kind::SourceFile => {
                let symbol = self
                    .state
                    .packages
                    .file_symbol(node.as_source_file().file_name());
                return self.cached(node, symbol);
            }
            Kind::PropertyAssignment | Kind::ShorthandPropertyAssignment => {
                // Object literal properties get a counter per name and file.
                let name = get_text_of_node(node.name().unwrap());
                let counter = self.property_counters.entry(name.clone()).or_default();
                let descriptor = symbol::descriptor(&format!("{name}{counter}"), Suffix::Meta);
                *counter += 1;
                let file = ast::get_source_file_of_node(node).unwrap();
                let owner = self.scip_symbol(file.as_node());
                return self.cached(node, owner + &descriptor);
            }
            Kind::JsxAttribute => {
                if let Some(declaration) = self.jsx_attribute_declaration(node) {
                    return self.scip_symbol(declaration);
                }
            }
            _ => {}
        }

        let Some(parent) = node.parent() else {
            return self.new_local_symbol(node);
        };
        let owner = self.scip_symbol(parent);
        if owner.is_empty() || symbol::is_local(&owner) {
            return self.new_local_symbol(node);
        }
        if is_anonymous_container_of_symbols(node) {
            return self.cached(node, owner);
        }
        if matches!(
            node.kind(),
            Kind::ImportSpecifier | Kind::ImportClause | Kind::NamespaceImport
        ) {
            let ty = self.checker.get_type_at_location(node);
            if let Some(&declaration) = ty.symbol().and_then(|s| s.declarations().first())
                && declaration != node
            {
                return self.scip_symbol(declaration);
            }
        }
        if let Some(descriptor) = self.descriptor(node) {
            return self.cached(node, owner + &descriptor);
        }
        // A local symbol is the normal case for a node with no descriptor,
        // for example a block in a top-level function.
        self.new_local_symbol(node)
    }

    /// The declaration of a JSX attribute, through the props parameter of the
    /// resolved signature of the element.
    fn jsx_attribute_declaration(&mut self, node: P<Node>) -> Option<P<Node>> {
        let element = node.parent()?.parent()?;
        let signature = self
            .checker
            .get_resolved_signature(element, None, CheckMode::Normal);
        let props = *signature.parameters().first()?;
        let ty = self
            .checker
            .get_type_of_symbol_at_location(props, Some(node))?;
        let name = ast::try_get_text_of_property_name(node.name()?)?;
        let property = self.checker.get_property_of_type_exported(ty, &name)?;
        property.declarations().first().copied()
    }

    fn new_local_symbol(&mut self, node: P<Node>) -> String {
        let symbol = symbol::local(self.next_local());
        self.local_symbols.insert(node, symbol.clone());
        symbol
    }

    fn next_local(&mut self) -> u32 {
        let value = self.local_counter;
        self.local_counter += 1;
        value
    }

    fn cached(&mut self, node: P<Node>, symbol: String) -> String {
        self.state.global_symbols.insert(node, symbol.clone());
        symbol
    }

    fn descriptor(&mut self, node: P<Node>) -> Option<String> {
        let name = || node.name().map(get_text_of_node);
        Some(match node.kind() {
            Kind::InterfaceDeclaration | Kind::EnumDeclaration | Kind::TypeAliasDeclaration => {
                symbol::descriptor(&name()?, Suffix::Type)
            }
            Kind::ClassDeclaration | Kind::ClassExpression => {
                let name = name().filter(|n| !n.is_empty())?;
                symbol::descriptor(&name, Suffix::Type)
            }
            Kind::FunctionDeclaration | Kind::MethodSignature | Kind::MethodDeclaration => {
                let name = name().filter(|n| !n.is_empty())?;
                symbol::descriptor(&name, Suffix::Method)
            }
            Kind::Constructor => symbol::descriptor("<constructor>", Suffix::Method),
            Kind::PropertyDeclaration
            | Kind::PropertySignature
            | Kind::EnumMember
            | Kind::VariableDeclaration => symbol::descriptor(&name()?, Suffix::Term),
            Kind::GetAccessor => symbol::descriptor(&format!("<get>{}", name()?), Suffix::Method),
            Kind::SetAccessor => symbol::descriptor(&format!("<set>{}", name()?), Suffix::Method),
            Kind::ModuleDeclaration => symbol::descriptor(&name()?, Suffix::Namespace),
            Kind::Parameter => symbol::descriptor(&name()?, Suffix::Parameter),
            Kind::TypeParameter => symbol::descriptor(&name()?, Suffix::TypeParameter),
            Kind::TypeReference => symbol::descriptor(
                &get_text_of_node(node.as_type_reference_node().type_name()),
                Suffix::Meta,
            ),
            Kind::TypeLiteral => {
                let ordinal = self.next_local();
                symbol::descriptor(&format!("typeLiteral{ordinal}"), Suffix::Meta)
            }
            _ => return None,
        })
    }

    fn has_constructor(&mut self, class: P<Node>) -> bool {
        *self.state.has_constructor.entry(class).or_insert_with(|| {
            class
                .members()
                .iter()
                .any(|m| m.kind() == Kind::Constructor)
        })
    }

    /// The range that a definition encloses, as in scip-typescript.
    fn enclosing_range(&self, declaration: P<Node>) -> Option<Range> {
        match declaration.kind() {
            Kind::VariableDeclaration => {
                let initializer = declaration.initializer()?;
                if !ast::is_function_like(initializer) {
                    return None;
                }
                // The whole `const name = ...` statement when it has one declaration.
                let statement = declaration.parent().and_then(|list| list.parent());
                let target = match statement {
                    Some(statement)
                        if statement.kind() == Kind::VariableStatement
                            && declaration
                                .parent()
                                .unwrap()
                                .as_variable_declaration_list()
                                .declarations
                                .nodes()
                                .len()
                                == 1 =>
                    {
                        statement
                    }
                    _ => declaration,
                };
                Some(self.node_range(target))
            }
            Kind::FunctionDeclaration
            | Kind::EnumDeclaration
            | Kind::TypeAliasDeclaration
            | Kind::ClassDeclaration
            | Kind::MethodDeclaration
            | Kind::InterfaceDeclaration
            | Kind::Constructor => Some(self.node_range(declaration)),
            _ => None,
        }
    }

    /// The position of the `constructor` keyword when it is the first token of
    /// the declaration (no modifiers and no decorators before it).
    fn constructor_keyword_start(&self, node: P<Node>) -> Option<u32> {
        let start = get_token_pos_of_node(node, self.file, false);
        self.file.text()[start as usize..]
            .starts_with("constructor")
            .then_some(start)
    }

    fn node_range(&self, node: P<Node>) -> Range {
        let start = get_token_pos_of_node(node, self.file, false);
        let end = node.end().expect_source("a parsed node has an end");
        self.range(start, end)
    }

    fn range(&self, start: u32, end: u32) -> Range {
        let (start_line, start_character) =
            get_ecma_line_and_utf16_character_of_position(&*self.file, start);
        let (end_line, end_character) =
            get_ecma_line_and_utf16_character_of_position(&*self.file, end);
        if start_line == end_line {
            vec![
                start_line as i32,
                start_character as i32,
                end_character as i32,
            ]
        } else {
            vec![
                start_line as i32,
                start_character as i32,
                end_line as i32,
                end_character as i32,
            ]
        }
    }
}

fn file_basename(file_name: &str) -> &str {
    file_name.rsplit('/').next().unwrap_or(file_name)
}

/// `shouldSkipAlias` of scip-typescript (from the TypeScript services).
fn should_skip_alias(node: P<Node>) -> bool {
    match node.kind() {
        Kind::ImportClause | Kind::ImportEqualsDeclaration => true,
        Kind::ImportSpecifier => node.parent().map(|p| p.kind()) == Some(Kind::NamedImports),
        Kind::BindingElement | Kind::VariableDeclaration => {
            ast::is_in_js_file(node)
                && ast::is_variable_declaration_initialized_to_bare_or_accessed_require(node)
        }
        _ => false,
    }
}

/// `ts.isObjectLiteralElement`, which includes JSX attributes.
fn is_object_literal_element(node: P<Node>) -> bool {
    matches!(
        node.kind(),
        Kind::JsxAttribute
            | Kind::JsxSpreadAttribute
            | Kind::PropertyAssignment
            | Kind::ShorthandPropertyAssignment
            | Kind::SpreadAssignment
            | Kind::MethodDeclaration
            | Kind::GetAccessor
            | Kind::SetAccessor
    )
}

/// `getContainingObjectLiteralElement` of the TypeScript services.
fn containing_object_literal_element(node: P<Node>) -> Option<P<Node>> {
    let parent = node.parent()?;
    let element = match node.kind() {
        Kind::StringLiteral | Kind::NoSubstitutionTemplateLiteral | Kind::NumericLiteral
            if parent.kind() == Kind::ComputedPropertyName =>
        {
            let element = parent.parent()?;
            is_object_literal_element(element).then_some(element)?
        }
        Kind::StringLiteral
        | Kind::NoSubstitutionTemplateLiteral
        | Kind::NumericLiteral
        | Kind::Identifier => {
            let grandparent = parent.parent()?;
            (is_object_literal_element(parent)
                && matches!(
                    grandparent.kind(),
                    Kind::ObjectLiteralExpression | Kind::JsxAttributes
                )
                && parent.name() == Some(node))
            .then_some(parent)?
        }
        _ => return None,
    };
    matches!(
        element.parent()?.kind(),
        Kind::ObjectLiteralExpression | Kind::JsxAttributes
    )
    .then_some(element)
}

/// True when `node` is the name of its parent declaration, or a constructor.
fn is_definition(node: P<Node>) -> bool {
    if node.kind() == Kind::Constructor {
        return true;
    }
    let Some(parent) = node.parent() else {
        return false;
    };
    matches!(
        parent.kind(),
        Kind::BindingElement
            | Kind::EnumDeclaration
            | Kind::EnumMember
            | Kind::VariableDeclaration
            | Kind::PropertyDeclaration
            | Kind::GetAccessor
            | Kind::SetAccessor
            | Kind::MethodSignature
            | Kind::MethodDeclaration
            | Kind::PropertySignature
            | Kind::FunctionDeclaration
            | Kind::ModuleDeclaration
            | Kind::PropertyAssignment
            | Kind::ShorthandPropertyAssignment
            | Kind::Parameter
            | Kind::TypeParameter
            | Kind::TypeAliasDeclaration
            | Kind::InterfaceDeclaration
            | Kind::ClassDeclaration
    ) && parent.name() == Some(node)
}

fn is_anonymous_container_of_symbols(node: P<Node>) -> bool {
    match node.kind() {
        Kind::ModuleBlock
        | Kind::ImportDeclaration
        | Kind::NamedImports
        | Kind::VariableStatement
        | Kind::VariableDeclarationList => true,
        Kind::ImportClause => node.name().is_none(),
        _ => false,
    }
}

/// `new C()` and `new ns.C()` reference the constructor of `C`. As in
/// scip-typescript, this also matches an identifier argument of `new`.
fn is_new_target(node: P<Node>) -> bool {
    let Some(parent) = node.parent() else {
        return false;
    };
    (node.kind() == Kind::Identifier && parent.kind() == Kind::NewExpression)
        || (parent.kind() == Kind::PropertyAccessExpression
            && parent.parent().map(|p| p.kind()) == Some(Kind::NewExpression))
}

fn has_static_modifier(node: P<Node>) -> bool {
    ast::has_static_modifier(node)
}

/// `symbolKind` of scip-typescript.
fn symbol_kind(declaration: P<Node>, symbol: P<Symbol>) -> SymbolKind {
    match declaration.kind() {
        Kind::ClassDeclaration | Kind::ClassExpression => return SymbolKind::Class,
        Kind::InterfaceDeclaration => return SymbolKind::Interface,
        Kind::TypeAliasDeclaration => return SymbolKind::TypeAlias,
        Kind::EnumDeclaration => return SymbolKind::Enum,
        Kind::EnumMember => return SymbolKind::EnumMember,
        Kind::Constructor => return SymbolKind::Constructor,
        Kind::GetAccessor => return SymbolKind::Getter,
        Kind::SetAccessor => return SymbolKind::Setter,
        Kind::MethodDeclaration | Kind::MethodSignature => {
            return if has_static_modifier(declaration) {
                SymbolKind::StaticMethod
            } else {
                SymbolKind::Method
            };
        }
        Kind::FunctionDeclaration => return SymbolKind::Function,
        Kind::PropertyDeclaration
        | Kind::PropertySignature
        | Kind::PropertyAssignment
        | Kind::ShorthandPropertyAssignment => {
            return if has_static_modifier(declaration) {
                SymbolKind::StaticProperty
            } else {
                SymbolKind::Property
            };
        }
        Kind::Parameter => {
            let is_this = declaration
                .name()
                .is_some_and(|n| get_text_of_node(n) == "this");
            return if is_this {
                SymbolKind::ThisParameter
            } else {
                SymbolKind::Parameter
            };
        }
        Kind::TypeParameter => return SymbolKind::TypeParameter,
        Kind::ModuleDeclaration => {
            let is_string = declaration.name().map(|n| n.kind()) == Some(Kind::StringLiteral);
            return if is_string {
                SymbolKind::Module
            } else {
                SymbolKind::Namespace
            };
        }
        Kind::VariableDeclaration => return variable_kind(declaration),
        Kind::BindingElement => {
            let mut owner = declaration.parent();
            while let Some(node) = owner
                && matches!(
                    node.kind(),
                    Kind::BindingElement | Kind::ArrayBindingPattern | Kind::ObjectBindingPattern
                )
            {
                owner = node.parent();
            }
            return match owner.map(|n| n.kind()) {
                Some(Kind::Parameter) => SymbolKind::Parameter,
                Some(Kind::VariableDeclaration) => variable_kind(owner.unwrap()),
                _ => SymbolKind::Variable,
            };
        }
        _ => {}
    }
    let flags = symbol.flags();
    let table = [
        (SymbolFlags::TypeAlias, SymbolKind::TypeAlias),
        (SymbolFlags::Class, SymbolKind::Class),
        (SymbolFlags::Interface, SymbolKind::Interface),
        (SymbolFlags::Enum, SymbolKind::Enum),
        (SymbolFlags::EnumMember, SymbolKind::EnumMember),
        (SymbolFlags::Constructor, SymbolKind::Constructor),
        (SymbolFlags::GetAccessor, SymbolKind::Getter),
        (SymbolFlags::SetAccessor, SymbolKind::Setter),
        (SymbolFlags::Method, SymbolKind::Method),
        (SymbolFlags::Function, SymbolKind::Function),
        (SymbolFlags::TypeParameter, SymbolKind::TypeParameter),
        (SymbolFlags::NamespaceModule, SymbolKind::Namespace),
        (SymbolFlags::Property, SymbolKind::Property),
        (SymbolFlags::Variable, SymbolKind::Variable),
    ];
    table
        .into_iter()
        .find(|(flag, _)| flags.intersects(*flag))
        .map_or(SymbolKind::UnspecifiedKind, |(_, kind)| kind)
}

fn variable_kind(declaration: P<Node>) -> SymbolKind {
    let list = declaration.parent();
    if list.is_some_and(|list| {
        list.kind() == Kind::VariableDeclarationList
            && list.flags().intersects(NodeFlags::Const | NodeFlags::Using)
    }) {
        SymbolKind::Constant
    } else {
        SymbolKind::Variable
    }
}
