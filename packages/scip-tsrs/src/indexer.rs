//! The occurrences and symbols of one source file. This follows `FileIndexer`
//! of scip-typescript 0.6.2 (`src/FileIndexer.ts` of the npm package), so that
//! the symbol strings, the symbol information and the diagnostics are the
//! same.
//!
//! These are additions (ADR-077, known difference 8 of decision 3). They
//! change no symbol, range or role:
//! - `display_name` of each definition (decision 9);
//! - `enclosing_symbol` of each local symbol. Decision 3 names this field,
//!   and scip-typescript 0.6.2 does not write it;
//! - the documentation of the base member when a declaration has no JSDoc of
//!   its own (`Checker::documentation_comment`, decision 9);
//! - the relationships to the bases that only the checker resolves, for
//!   example `class C extends mixin(Base)` (decision 9);
//! - `Index.external_symbols`: the information of each global symbol that a
//!   document refers to and that no document defines (`ExternalSymbols`,
//!   decision 9).
//!
//! Not ported: Svelte (ADR-077, decision 6).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::hash::{DefaultHasher, Hash as _, Hasher as _};

use protobuf::EnumOrUnknown;
use scip::types::symbol_information::Kind as SymbolKind;
use scip::types::{
    Diagnostic, DiagnosticTag, Document, Occurrence, Relationship, Severity, SymbolInformation,
    SymbolRole,
};

use crate::packages::Packages;
use crate::symbol::{self, Suffix, SymbolMap};
use crate::tsrs::{
    self, Checker, Kind, Node, NodeApi, NodeFlags, P, SourceFile, SourceFileApi, Symbol, SymbolApi,
    SymbolFlags, TypeApi, text_of_node,
};

const DEFINITION: i32 = SymbolRole::Definition as i32;

/// A SCIP range: `[line, start, end]` on one line, or
/// `[start line, start, end line, end]`.
type Range = Vec<i32>;

/// The external symbols of a run (ADR-077, decision 9): the information of
/// each global symbol that a document refers to and that no document
/// defines, for example a symbol of a dependency or of a `lib.*.d.ts` file.
/// The information comes from the checker, so the indexer collects it while
/// the program of the project is in memory (`ProjectState::finish`). It keeps
/// the information of each candidate until the last project ends, because a
/// later project can define the symbol.
#[derive(Default)]
pub struct ExternalSymbols {
    /// A 128-bit hash of each global symbol that a document of the run
    /// defines. A hash takes 16 bytes, and a symbol string about 100 bytes on
    /// vscode `src` (1.2 million definitions). Two symbols with the same hash
    /// have a probability of about 10^-26 in such a run.
    defined: HashSet<u128>,
    /// The candidates: the information of each global symbol that a document
    /// refers to and that no document defined at the end of the project of
    /// the reference. In symbol order, so that the output does not depend on
    /// the order of the references.
    candidates: BTreeMap<String, SymbolInformation>,
}

impl ExternalSymbols {
    fn define(&mut self, symbol: &str) {
        if self.defined.insert(symbol_key(symbol)) {
            self.candidates.remove(symbol);
        }
    }

    fn add_candidate(&mut self, info: SymbolInformation) {
        self.candidates.insert(info.symbol.clone(), info);
    }

    /// True when a document defines `symbol`, or when it is a candidate.
    fn is_known(&self, symbol: &str) -> bool {
        self.defined.contains(&symbol_key(symbol)) || self.candidates.contains_key(symbol)
    }

    /// The information of the global symbols that the documents refer to and
    /// do not define, in symbol order.
    pub fn into_symbols(self) -> Vec<SymbolInformation> {
        self.candidates.into_values().collect()
    }
}

/// A 128-bit hash of a symbol: two SipHash values, the second of the symbol
/// after one more byte.
fn symbol_key(symbol: &str) -> u128 {
    let mut first = DefaultHasher::new();
    symbol.hash(&mut first);
    let mut second = DefaultHasher::new();
    1u8.hash(&mut second);
    symbol.hash(&mut second);
    (u128::from(first.finish()) << 64) | u128::from(second.finish())
}

/// The state that all files of one project share.
pub struct ProjectState<'r> {
    pub packages: Packages,
    /// The working directory. scip-typescript removes it from the hover text,
    /// so that the text does not depend on the machine.
    cwd: String,
    /// The global symbols of declaration nodes, in all files.
    global_symbols: SymbolMap<P<Node>>,
    /// The referenced symbols whose `@deprecated` message the checker gave.
    /// Few symbols have a message, so only these have an entry in
    /// `deprecations` (vscode `src`: 188 of 1.6 million).
    checked_deprecations: HashSet<P<Symbol>>,
    /// The `@deprecated` message of each referenced symbol that has one.
    deprecations: HashMap<P<Symbol>, String>,
    /// The global symbols of the JavaScript prototype members that only the
    /// syntax declares (`visit_undeclared_prototype_member`).
    prototype_members: HashSet<String>,
    external: &'r mut ExternalSymbols,
    /// The global symbols that a document of the project refers to and that
    /// no document defined at the time of the reference, with a declaration
    /// of each. A later file of the project can still define them.
    references: HashMap<String, P<Node>>,
}

impl<'r> ProjectState<'r> {
    pub fn new(packages: Packages, cwd: String, external: &'r mut ExternalSymbols) -> Self {
        ProjectState {
            packages,
            cwd,
            global_symbols: SymbolMap::default(),
            checked_deprecations: HashSet::new(),
            deprecations: HashMap::new(),
            prototype_members: HashSet::new(),
            external,
            references: HashMap::new(),
        }
    }

    /// Records the global definitions of a document that the output gets. A
    /// file whose walk panics thus defines no symbol. Its project then also
    /// does not call `finish`, so the global symbols that the written
    /// documents of that project refer to can stay without information.
    pub fn define(&mut self, document: &Document) {
        for occurrence in &document.occurrences {
            if occurrence.symbol_roles & DEFINITION != 0 && !symbol::is_local(&occurrence.symbol) {
                self.external.define(&occurrence.symbol);
                self.references.remove(&occurrence.symbol);
            }
        }
    }

    /// Adds the information of each symbol that the documents of the project
    /// refer to and that no document defines to the candidates of the
    /// external symbols. Call this after the last file of the project, while
    /// the program is in memory.
    pub fn finish(self, checker: &mut Checker) {
        for (symbol, declaration) in self.references {
            if self.external.is_known(&symbol) {
                continue;
            }
            if let Some(info) = external_information(checker, &self.cwd, declaration, symbol) {
                self.external.add_candidate(info);
            }
        }
        checker.end_file();
    }
}

/// A member that a JavaScript prototype assignment declares, or an object
/// literal that it assigns to a prototype (`member_name` is `None` then).
struct PrototypeAssignment {
    /// The declaration of the constructor.
    declaration: P<Node>,
    member_name: Option<String>,
}

pub struct FileIndexer<'a, 'r> {
    checker: &'a mut Checker,
    state: &'a mut ProjectState<'r>,
    file: P<SourceFile>,
    document: Document,
    local_counter: u32,
    property_counters: HashMap<String, u32>,
    local_symbols: HashMap<P<Node>, String>,
    occurrence_keys: HashSet<(Range, i32, String)>,
    /// The index in `document.symbols` of each symbol.
    symbol_indexes: HashMap<String, usize>,
}

impl<'a, 'r> FileIndexer<'a, 'r> {
    pub fn new(
        checker: &'a mut Checker,
        state: &'a mut ProjectState<'r>,
        file: P<SourceFile>,
        document: Document,
    ) -> FileIndexer<'a, 'r> {
        FileIndexer {
            checker,
            state,
            file,
            document,
            local_counter: 0,
            property_counters: HashMap::new(),
            local_symbols: HashMap::new(),
            occurrence_keys: HashSet::new(),
            symbol_indexes: HashMap::new(),
        }
    }

    /// Adds the prototype members that the prototype writes of this file
    /// declare to `ProjectState`, so that a read before its write also gets
    /// its reference (`visit_undeclared_prototype_member`).
    fn collect_prototype_members(&mut self, node: P<Node>) {
        if node.node_flags().contains(NodeFlags::Reparsed) {
            return;
        }
        let target = match tsrs::binary_expression(node) {
            Some((left, Kind::EqualsToken, _)) => Some(left),
            _ => tsrs::call_expression(node).map(|_| node),
        };
        if let Some(target) = target
            && let Some(assignment) = self.prototype_assignment(target)
            && let Some(name) = assignment.member_name
            && let Some(owner) = self.counter_free_symbol(assignment.declaration)
        {
            let symbol = owner + &symbol::descriptor(&name, Suffix::Term);
            self.state.prototype_members.insert(symbol);
        }
        node.visit_children(&mut |child| self.collect_prototype_members(child));
    }

    pub fn index(mut self) -> Document {
        let root = self.file.root_node();
        let symbol = self.scip_symbol(root);
        if !symbol.is_empty() {
            let enclosing = self.node_range(root);
            self.push_occurrence(
                vec![0, 0, 0],
                Some(enclosing),
                symbol.clone(),
                DEFINITION,
                Vec::new(),
            );
            self.push_symbol_information(file_information(self.file.path(), symbol));
        }
        self.visit(root);
        // The hover text nodes of the file are not needed after the walk.
        self.checker.end_file();
        self.document
    }

    fn visit(&mut self, node: P<Node>) {
        // TypeScript 7 re-parses JSDoc types of JavaScript files into the
        // tree. TypeScript 6 does not, so scip-typescript does not see them.
        if node.node_flags().contains(NodeFlags::Reparsed) {
            return;
        }
        let kind = node.node_kind();
        if matches!(
            kind,
            Kind::Constructor | Kind::Identifier | Kind::PrivateIdentifier
        ) || tsrs::is_string_literal_like(node)
        {
            match self.ts_symbol_at_location(node) {
                Some(symbol) => self.visit_symbol_occurrence(node, symbol),
                None => self.visit_undeclared_prototype_member(node),
            }
        }
        node.visit_children(&mut |child| self.visit(child));
    }

    /// The checker symbol at a name. An alias at its import declaration
    /// resolves to the imported symbol (as go-to-definition does).
    fn ts_symbol_at_location(&mut self, node: P<Node>) -> Option<P<Symbol>> {
        if node.node_kind() == Kind::Constructor {
            // scip-typescript asks for the symbol of the first token. Only the
            // `constructor` keyword has one: the symbol of the class.
            self.constructor_keyword_start(node)?;
            return node.parent_node()?.declared_symbol();
        }
        let symbol = match self.checker.symbol_at_location(node) {
            Some(symbol) => symbol,
            None => self.prototype_element_symbol(node)?,
        };
        if symbol.symbol_flags().contains(SymbolFlags::Alias)
            && node.node_kind() == Kind::Identifier
            && let Some(&first) = symbol.declaration_nodes().first()
            && (node.parent_node() == Some(first) || should_skip_alias(first))
        {
            let aliased = self.checker.aliased_symbol(symbol);
            // The unknown symbol has no declarations: keep the alias then.
            if !aliased.declaration_nodes().is_empty() {
                return Some(aliased);
            }
        }
        Some(symbol)
    }

    fn visit_symbol_occurrence(&mut self, node: P<Node>, symbol: P<Symbol>) {
        let is_constructor = node.node_kind() == Kind::Constructor;
        let range = if is_constructor {
            let start = self.constructor_keyword_start(node).unwrap();
            self.range(start, start + "constructor".len() as u32)
        } else {
            self.node_range(node)
        };
        let parent = node.parent_node().unwrap();
        let mut declarations = self.declarations_for_property_assignment(node);
        // TypeScript 6 binds a prototype write in a JavaScript file as a
        // declaration of the member. TypeScript 7 does not, so the indexer
        // decides from the syntax in a JavaScript file.
        let is_prototype_member_definition = (access_name(parent).is_some()
            || tsrs::call_expression(parent)
                .is_some_and(|(_, arguments)| arguments.get(1) == Some(&node)))
            && (symbol.declaration_nodes().contains(&parent) || tsrs::is_in_js_file(node))
            && self
                .prototype_assignment(parent)
                .is_some_and(|assignment| assignment.member_name.is_some());
        let is_definition_node =
            declarations.is_empty() && (is_definition(node) || is_prototype_member_definition);
        let role = if is_definition_node { DEFINITION } else { 0 };
        let diagnostics = if is_definition_node {
            Vec::new()
        } else {
            self.diagnostics_for(symbol)
        };
        if declarations.is_empty() {
            declarations = if is_constructor {
                vec![node]
            } else if is_definition_node {
                // Only one definition at a definition site, also when a name
                // has a value and a type declaration.
                vec![parent]
            } else {
                symbol.declaration_nodes().to_vec()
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
            // The declaration of `scip_symbol`, for its external information.
            let mut target = declaration;
            if is_new_target(node)
                && declaration.node_kind() == Kind::ClassDeclaration
                && let Some(constructor) = tsrs::constructor_member(declaration)
            {
                scip_symbol += &symbol::descriptor("<constructor>", Suffix::Method);
                target = constructor;
            }
            if scip_symbol.is_empty() {
                continue;
            }
            if !is_definition_node {
                self.note_reference(target, &scip_symbol);
            }
            self.push_occurrence(
                range.clone(),
                enclosing_range,
                scip_symbol.clone(),
                role,
                diagnostics.clone(),
            );
            if is_definition_node {
                self.add_symbol_information(node, symbol, declaration, scip_symbol);
                self.handle_object_binding_pattern(node, &range);
                break;
            }
        }
        self.handle_shorthand_property_value(parent, &range);
    }

    /// A member name of a JavaScript prototype write or read that has no
    /// checker symbol. TypeScript 6 declares the member at the write
    /// (`C.prototype.m = ...`, `Object.defineProperty(C.prototype, 'm', ...)`),
    /// and scip-typescript writes a definition there and a reference at each
    /// read. TypeScript 7 declares no member, so the indexer writes the same
    /// occurrences from the syntax. A read in another file needs the type of
    /// the instance, which TypeScript 7 does not have (known difference 4).
    fn visit_undeclared_prototype_member(&mut self, node: P<Node>) {
        let Some(parent) = node.parent_node() else {
            return;
        };
        let is_member_name = tsrs::access_expression(parent).is_some_and(|(_, name)| name == node)
            || tsrs::call_expression(parent)
                .is_some_and(|(_, arguments)| arguments.get(1) == Some(&node));
        if !is_member_name || !tsrs::is_in_js_file(node) {
            return;
        }
        let range = self.node_range(node);
        if self
            .prototype_assignment(parent)
            .is_some_and(|assignment| assignment.member_name.is_some())
        {
            let symbol = self.scip_symbol(parent);
            if symbol.is_empty() {
                return;
            }
            let enclosing_symbol = if symbol::is_local(&symbol) {
                self.enclosing_symbol(parent)
            } else {
                self.state.prototype_members.insert(symbol.clone());
                String::new()
            };
            self.push_occurrence(range, None, symbol.clone(), DEFINITION, Vec::new());
            let hover = format!(
                "(property) {}: {}",
                text_of_node(node),
                type_text(self.checker, node)
            );
            self.push_symbol_information(SymbolInformation {
                symbol,
                kind: EnumOrUnknown::new(SymbolKind::Property),
                documentation: vec![hover_documentation(&hover)],
                display_name: tsrs::identifier_or_literal_value(node),
                enclosing_symbol,
                ..SymbolInformation::default()
            });
            return;
        }
        // A read, or a write that is not `=`, of a member that a prototype
        // write of the project declares.
        let Some((object, _)) = tsrs::access_expression(parent) else {
            return;
        };
        let Some(declaration) = self.prototype_owner(object).and_then(first_declaration) else {
            return;
        };
        let Some(owner) = self.counter_free_symbol(declaration) else {
            return;
        };
        let symbol =
            owner + &symbol::descriptor(&tsrs::identifier_or_literal_value(node), Suffix::Term);
        if self.state.prototype_members.contains(&symbol) {
            self.push_occurrence(range, None, symbol, 0, Vec::new());
        }
    }

    /// The properties of the contextual type that an object literal member or
    /// a JSX attribute names.
    fn declarations_for_property_assignment(&mut self, node: P<Node>) -> Vec<P<Node>> {
        let Some(element) = containing_object_literal_element(node) else {
            return Vec::new();
        };
        let object = element.parent_node().unwrap();
        let Some(contextual) = self.checker.contextual_type(object) else {
            return Vec::new();
        };
        let owner = self.checker.non_nullable_type(contextual);
        let Some(name) = element
            .name_node()
            .and_then(tsrs::try_get_text_of_property_name)
        else {
            return Vec::new();
        };
        let Some(property) = self.checker.property_of_type(owner, &name) else {
            return Vec::new();
        };
        let declarations = property.declaration_nodes();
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
        let parent = node.parent_node().unwrap();
        if node.node_kind() != Kind::Identifier
            || parent.node_kind() != Kind::BindingElement
            || parent.parent_node().map(|p| p.node_kind()) != Some(Kind::ObjectBindingPattern)
        {
            return;
        }
        let pattern = parent.parent_node().unwrap();
        let ty = self.checker.type_at_location(pattern);
        let name = text_of_node(node);
        let Some(property) = self.checker.property_of_type(ty, &name) else {
            return;
        };
        self.push_references(property.declaration_nodes(), range);
    }

    /// A shorthand property `{a}` is a property and a reference to the value `a`.
    fn handle_shorthand_property_value(&mut self, declaration: P<Node>, range: &Range) {
        if declaration.node_kind() != Kind::ShorthandPropertyAssignment {
            return;
        }
        let Some(mut value) = self.checker.shorthand_assignment_value_symbol(declaration) else {
            return;
        };
        if value.symbol_flags().contains(SymbolFlags::Alias) {
            value = self.checker.aliased_symbol(value);
        }
        self.push_references(value.declaration_nodes(), range);
    }

    /// A reference occurrence at `range` for each declaration with a symbol.
    fn push_references(&mut self, declarations: &[P<Node>], range: &Range) {
        for &declaration in declarations {
            let symbol = self.scip_symbol(declaration);
            if !symbol.is_empty() {
                self.note_reference(declaration, &symbol);
                self.push_occurrence(range.clone(), None, symbol, 0, Vec::new());
            }
        }
    }

    /// Keeps the declaration of a global symbol that a document refers to,
    /// when no document defined the symbol yet (`ExternalSymbols`).
    fn note_reference(&mut self, declaration: P<Node>, symbol: &str) {
        if symbol::is_local(symbol)
            || self.state.references.contains_key(symbol)
            || self.state.external.is_known(symbol)
        {
            return;
        }
        self.state.references.insert(symbol.to_owned(), declaration);
    }

    fn push_occurrence(
        &mut self,
        range: Range,
        enclosing_range: Option<Range>,
        symbol: String,
        role: i32,
        diagnostics: Vec<Diagnostic>,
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
            diagnostics,
            ..Occurrence::default()
        });
    }

    /// `diagnosticsFor` of scip-typescript: a reference to a symbol with a
    /// `@deprecated` tag gets a diagnostic.
    fn diagnostics_for(&mut self, symbol: P<Symbol>) -> Vec<Diagnostic> {
        if self.state.checked_deprecations.insert(symbol)
            && let Some(message) = self.checker.deprecated_message(symbol)
        {
            self.state.deprecations.insert(symbol, message);
        }
        self.state
            .deprecations
            .get(&symbol)
            .map(|message| {
                vec![Diagnostic {
                    severity: EnumOrUnknown::new(Severity::Information),
                    code: "DEPRECATED".to_owned(),
                    message: message.clone(),
                    tags: vec![EnumOrUnknown::new(DiagnosticTag::Deprecated)],
                    ..Diagnostic::default()
                }]
            })
            .unwrap_or_default()
    }

    /// `addSymbolInformation` of scip-typescript 0.6.2: the hover text, then
    /// the JSDoc comment, in `documentation`. With two additions (known
    /// difference 8): the display name, and the enclosing symbol of a local
    /// symbol.
    fn add_symbol_information(
        &mut self,
        node: P<Node>,
        symbol: P<Symbol>,
        declaration: P<Node>,
        scip_symbol: String,
    ) {
        let signature = hover_text(self.checker, &self.state.cwd, node, symbol, declaration);
        let (relationships, base_members) = self.relationships(declaration, &scip_symbol);
        let mut documentation = vec![hover_documentation(&signature)];
        let mut comment = self.checker.documentation_comment(symbol);
        // ADR-077, decision 9: a member with no comment of its own gets the
        // comment of the first base member that has one. The helper of tsrs_ls
        // reads only the base classes; scip-typescript 0.6.2 also reads the
        // implemented interfaces.
        for member in base_members {
            if !comment.is_empty() {
                break;
            }
            if let Some(member_symbol) = member.declared_symbol() {
                comment = self.checker.documentation_comment(member_symbol);
            }
        }
        if !comment.is_empty() {
            documentation.push(comment);
        }
        let display_name = display_name(node);
        let enclosing_symbol = if symbol::is_local(&scip_symbol) {
            self.enclosing_symbol(declaration)
        } else {
            String::new()
        };
        self.push_symbol_information(SymbolInformation {
            symbol: scip_symbol,
            documentation,
            relationships,
            kind: EnumOrUnknown::new(symbol_kind(declaration, symbol)),
            display_name,
            enclosing_symbol,
            ..SymbolInformation::default()
        });
    }

    /// Overloads and merged declarations share one symbol. As
    /// scip-typescript, this keeps the first entry and adds the relationships
    /// of the others: with `interface C extends B { m(): void }` and
    /// `class C implements A { m() {} }`, `C#m().` relates to `B#m().` and to
    /// `A#m().`.
    fn push_symbol_information(&mut self, info: SymbolInformation) {
        let Some(&index) = self.symbol_indexes.get(&info.symbol) else {
            self.symbol_indexes
                .insert(info.symbol.clone(), self.document.symbols.len());
            self.document.symbols.push(info);
            return;
        };
        let existing = &mut self.document.symbols[index];
        for relationship in info.relationships {
            match existing
                .relationships
                .iter_mut()
                .find(|candidate| candidate.symbol == relationship.symbol)
            {
                // Each relationship is an implementation; only the reference
                // flag can differ.
                Some(previous) => previous.is_reference |= relationship.is_reference,
                None => existing.relationships.push(relationship),
            }
        }
    }

    /// `relationships` of scip-typescript: a class implements its bases, and
    /// a member implements and references the members of the same name in
    /// the bases. After them come the bases that only the checker resolves
    /// (ADR-077, decision 9). Also returns the base members, in that order.
    fn relationships(
        &mut self,
        declaration: P<Node>,
        declaration_symbol: &str,
    ) -> (Vec<Relationship>, Vec<P<Node>>) {
        let mut targets = Vec::new();
        match declaration.node_kind() {
            Kind::ClassDeclaration => {
                for ancestor in self.ancestors(declaration) {
                    targets.push((ancestor, false));
                }
            }
            Kind::MethodDeclaration
            | Kind::MethodSignature
            | Kind::PropertyAssignment
            | Kind::PropertyDeclaration => {
                let name = declaration.name_node().map(text_of_node);
                for ancestor in self.ancestors(declaration.parent_node().unwrap()) {
                    for member in same_name_members(ancestor, &name) {
                        targets.push((member, true));
                    }
                }
            }
            _ => {}
        }
        let mut relationships = Vec::new();
        let mut base_members = Vec::new();
        let mut added = HashSet::new();
        // A relationship refers to its target (`ExternalSymbols`).
        let mut referenced = Vec::new();
        let mut push = |target: P<Node>, symbol: String, is_reference: bool| {
            if symbol.is_empty() || symbol == declaration_symbol || !added.insert(symbol.clone()) {
                return;
            }
            if is_reference {
                base_members.push(target);
            }
            referenced.push((target, symbol.clone()));
            relationships.push(Relationship {
                symbol,
                is_implementation: true,
                is_reference,
                ..Relationship::default()
            });
        };
        for (target, is_reference) in targets {
            push(target, self.scip_symbol(target), is_reference);
        }
        for (target, is_reference) in self.checker_base_targets(declaration) {
            // Only a symbol that needs no counter: an addition must not move
            // the numbers of the other symbols of the file.
            if let Some(symbol) = self.counter_free_symbol(target) {
                push(target, symbol, is_reference);
            }
        }
        for (target, symbol) in referenced {
            self.note_reference(target, &symbol);
        }
        (relationships, base_members)
    }

    /// `forEachAncestor` of scip-typescript: the declaration itself when it
    /// is a class or an interface, and the classes and interfaces that its
    /// heritage clauses name, recursively. For an object literal, the
    /// declarations of its contextual type.
    fn ancestors(&mut self, node: P<Node>) -> Vec<P<Node>> {
        let mut visited = HashSet::new();
        let mut ancestors = Vec::new();
        self.collect_ancestors(node, &mut visited, &mut ancestors);
        ancestors
    }

    fn collect_ancestors(
        &mut self,
        declaration: P<Node>,
        visited: &mut HashSet<P<Node>>,
        ancestors: &mut Vec<P<Node>>,
    ) {
        if !visited.insert(declaration) {
            return;
        }
        let class_or_interface = is_class_or_interface(declaration);
        if class_or_interface {
            ancestors.push(declaration);
        }
        if declaration.node_kind() == Kind::ObjectLiteralExpression {
            let ty = match self.checker.contextual_type(declaration) {
                Some(ty) => ty,
                None => self.checker.type_at_location(declaration),
            };
            let declarations = ty.type_symbol().map_or(&[][..], |s| s.declaration_nodes());
            for &next in declarations {
                self.collect_ancestors(next, visited, ancestors);
            }
        } else if class_or_interface {
            for expression in tsrs::heritage_expressions(declaration) {
                if let Some(symbol) = self.ts_symbol_at_location(expression) {
                    for &next in symbol.declaration_nodes() {
                        self.collect_ancestors(next, visited, ancestors);
                    }
                }
            }
        }
    }

    /// The relationship targets through the base types of the checker
    /// (ADR-077, decision 9): the bases of a class at all depths, and the
    /// members of the same name in the bases of the class or the interface
    /// of a member. Most of them are also targets of `ancestors`. A member of
    /// an object literal with a contextual type is a reference to the
    /// property of that type, not a definition, so it has no relationships.
    fn checker_base_targets(&mut self, declaration: P<Node>) -> Vec<(P<Node>, bool)> {
        let mut targets = Vec::new();
        match declaration.node_kind() {
            Kind::ClassDeclaration => {
                let Some(class) = declaration.declared_symbol() else {
                    return targets;
                };
                for base in self.base_symbols(class) {
                    for &node in base.declaration_nodes() {
                        if is_class_or_interface(node) {
                            targets.push((node, false));
                        }
                    }
                }
            }
            Kind::MethodDeclaration | Kind::MethodSignature | Kind::PropertyDeclaration => {
                let owner = declaration.parent_node().unwrap();
                let name = declaration.name_node().map(text_of_node);
                let Some(owner_symbol) = owner
                    .declared_symbol()
                    .filter(|_| is_class_or_interface(owner))
                else {
                    return targets;
                };
                for base in self.base_symbols(owner_symbol) {
                    for &node in base.declaration_nodes() {
                        if !is_class_or_interface(node) {
                            continue;
                        }
                        for member in same_name_members(node, &name) {
                            targets.push((member, true));
                        }
                    }
                }
            }
            _ => {}
        }
        targets
    }

    /// The class and interface symbols of the base types of a class or an
    /// interface, at all depths, also in the parts of an intersection.
    fn base_symbols(&mut self, symbol: P<Symbol>) -> Vec<P<Symbol>> {
        let mut seen = HashSet::from([symbol]);
        let mut bases = Vec::new();
        let mut pending = vec![symbol];
        while let Some(current) = pending.pop() {
            let ty = self.checker.declared_type_of_symbol(current);
            // The instance type of a mixin base is an intersection.
            let base_types = self.checker.base_types(ty);
            let parts = base_types
                .iter()
                .flat_map(|base| std::iter::once(base).chain(base.intersection_types()));
            for base in parts {
                let Some(base_symbol) = base.type_symbol() else {
                    continue;
                };
                if !base_symbol
                    .symbol_flags()
                    .intersects(SymbolFlags::Class | SymbolFlags::Interface)
                    || !seen.insert(base_symbol)
                {
                    continue;
                }
                bases.push(base_symbol);
                pending.push(base_symbol);
            }
        }
        bases
    }

    /// The global symbol of a declaration when it needs no counter of the
    /// file: a named declaration in named declarations up to the file. It
    /// does not change a cache.
    fn counter_free_symbol(&mut self, node: P<Node>) -> Option<String> {
        if let Some(cached) = self.state.global_symbols.get(&node) {
            return (!symbol::is_local(&cached)).then_some(cached);
        }
        if self.local_symbols.contains_key(&node) {
            return None;
        }
        match node.node_kind() {
            Kind::SourceFile => Some(
                self.state
                    .packages
                    .file_symbol(&tsrs::source_file_name(node)),
            ),
            Kind::ModuleBlock | Kind::VariableStatement | Kind::VariableDeclarationList => {
                self.counter_free_symbol(node.parent_node()?)
            }
            Kind::ClassDeclaration
            | Kind::InterfaceDeclaration
            | Kind::EnumDeclaration
            | Kind::TypeAliasDeclaration
            | Kind::FunctionDeclaration
            | Kind::MethodDeclaration
            | Kind::MethodSignature
            | Kind::Constructor
            | Kind::PropertyDeclaration
            | Kind::PropertySignature
            | Kind::EnumMember
            | Kind::VariableDeclaration
            | Kind::GetAccessor
            | Kind::SetAccessor
            | Kind::ModuleDeclaration => {
                let owner = self.counter_free_symbol(node.parent_node()?)?;
                Some(owner + &self.descriptor(node)?)
            }
            _ => None,
        }
    }

    /// The symbol of the nearest declaration around a local symbol that has
    /// a symbol (ADR-077, decision 3, known difference 8). The list of
    /// declaration kinds comes
    /// from `is_enclosing_symbol` of daikonic-org/scip-tsrs
    /// (`src/metadata.rs`, commit `22d6543`, Apache-2.0).
    fn enclosing_symbol(&self, declaration: P<Node>) -> String {
        let mut ancestor = declaration.parent_node();
        while let Some(node) = ancestor {
            if matches!(
                node.node_kind(),
                Kind::SourceFile
                    | Kind::ModuleDeclaration
                    | Kind::ClassDeclaration
                    | Kind::InterfaceDeclaration
                    | Kind::EnumDeclaration
                    | Kind::TypeAliasDeclaration
                    | Kind::FunctionDeclaration
                    | Kind::MethodDeclaration
                    | Kind::MethodSignature
                    | Kind::Constructor
                    | Kind::GetAccessor
                    | Kind::SetAccessor
            ) && let Some(symbol) = self
                .state
                .global_symbols
                .get(&node)
                .or_else(|| self.local_symbols.get(&node).cloned())
            {
                return symbol;
            }
            ancestor = node.parent_node();
        }
        String::new()
    }

    /// `prototypeOwner` of scip-typescript: the constructor of `C.prototype`
    /// or `C['prototype']`.
    fn prototype_owner(&mut self, node: P<Node>) -> Option<P<Symbol>> {
        if access_name(node).as_deref() != Some("prototype") {
            return None;
        }
        let (object, _) = tsrs::access_expression(node)?;
        let symbol = self.checker.symbol_at_location(object)?;
        Some(if symbol.symbol_flags().contains(SymbolFlags::Alias) {
            self.checker.aliased_symbol(symbol)
        } else {
            symbol
        })
    }

    /// The member of `C.prototype['member']` when the checker has no symbol
    /// at the string literal (the branch of `getTSSymbolAtLocation`).
    fn prototype_element_symbol(&mut self, node: P<Node>) -> Option<P<Symbol>> {
        let parent = node.parent_node()?;
        let (object, argument) = tsrs::access_expression(parent)?;
        if parent.node_kind() != Kind::ElementAccessExpression
            || argument != node
            || !tsrs::is_string_literal_like(node)
        {
            return None;
        }
        let owner = self.prototype_owner(object)?;
        let ty = self.checker.declared_type_of_symbol(owner);
        self.checker
            .property_of_type(ty, &tsrs::identifier_or_literal_value(node))
    }

    /// `prototypeAssignment` of scip-typescript: `C.prototype.m = ...`,
    /// `C.prototype = {...}` and `Object.defineProperty(C.prototype, 'm', ...)`.
    fn prototype_assignment(&mut self, node: P<Node>) -> Option<PrototypeAssignment> {
        if let Some((callee, arguments)) = tsrs::call_expression(node) {
            let [target, name, _] = arguments else {
                return None;
            };
            if !tsrs::is_string_literal_like(*name)
                || callee.node_kind() != Kind::PropertyAccessExpression
            {
                return None;
            }
            let (object, method) = tsrs::access_expression(callee)?;
            if tsrs::identifier_or_literal_value(method) != "defineProperty"
                || object.node_kind() != Kind::Identifier
                || tsrs::identifier_or_literal_value(object) != "Object"
            {
                return None;
            }
            // A shadowed `Object` does not define a member: only the global
            // `Object` has that meaning.
            let object_symbol = self.checker.symbol_at_location(object)?;
            if Some(object_symbol) != self.checker.global_object() {
                return None;
            }
            let owner = self.prototype_owner(*target)?;
            return Some(PrototypeAssignment {
                declaration: first_declaration(owner)?,
                member_name: Some(tsrs::identifier_or_literal_value(*name)),
            });
        }

        let parent = node.parent_node();
        let assignment = match node.node_kind() {
            Kind::BinaryExpression => Some(node),
            Kind::ObjectLiteralExpression
            | Kind::PropertyAccessExpression
            | Kind::ElementAccessExpression => parent,
            Kind::Identifier if parent.is_some_and(|p| tsrs::access_expression(p).is_some()) => {
                parent?.parent_node()
            }
            _ if tsrs::is_string_literal_like(node)
                && parent.is_some_and(|p| tsrs::access_expression(p).is_some()) =>
            {
                parent?.parent_node()
            }
            Kind::PropertyAssignment | Kind::ShorthandPropertyAssignment
                if parent.map(|p| p.node_kind()) == Some(Kind::ObjectLiteralExpression) =>
            {
                parent?.parent_node()
            }
            _ => None,
        }?;
        let (left, operator, right) = tsrs::binary_expression(assignment)?;
        if operator != Kind::EqualsToken {
            return None;
        }
        let (left_object, _) = tsrs::access_expression(left)?;

        let (prototype, member_name) =
            if node == left && access_name(left_object).as_deref() == Some("prototype") {
                (left_object, Some(access_name(node)?))
            } else {
                if right.node_kind() != Kind::ObjectLiteralExpression {
                    return None;
                }
                let member_name = match node.node_kind() {
                    Kind::PropertyAssignment | Kind::ShorthandPropertyAssignment => {
                        let name = node.name_node()?;
                        let name = tsrs::computed_property_expression(name).unwrap_or(name);
                        Some(
                            if tsrs::is_string_literal_like(name)
                                || name.node_kind() == Kind::NumericLiteral
                            {
                                tsrs::identifier_or_literal_value(name)
                            } else {
                                text_of_node(node.name_node()?)
                            },
                        )
                    }
                    _ => None,
                };
                (left, member_name)
            };
        let owner = self.prototype_owner(prototype)?;
        Some(PrototypeAssignment {
            declaration: first_declaration(owner)?,
            member_name,
        })
    }

    /// The SCIP symbol of a declaration node, cached per node.
    fn scip_symbol(&mut self, node: P<Node>) -> String {
        if let Some(cached) = self
            .state
            .global_symbols
            .get(&node)
            .or_else(|| self.local_symbols.get(&node).cloned())
        {
            return cached;
        }
        match node.node_kind() {
            Kind::Block => return String::new(),
            Kind::SourceFile => {
                let symbol = self
                    .state
                    .packages
                    .file_symbol(&tsrs::source_file_name(node));
                return self.cached(node, symbol);
            }
            _ => {}
        }
        if let Some(assignment) = self.prototype_assignment(node) {
            // A prototype member and the object literal of a prototype
            // belong to the constructor. A member gets its own descriptor,
            // not a local symbol or the counter of an object literal property.
            let owner = self.scip_symbol(assignment.declaration);
            if owner.is_empty() || symbol::is_local(&owner) {
                return match assignment.member_name {
                    Some(_) => self.new_local_symbol(node),
                    None => owner,
                };
            }
            let symbol = match assignment.member_name {
                Some(name) => owner + &symbol::descriptor(&name, Suffix::Term),
                None => owner,
            };
            return self.cached(node, symbol);
        }
        match node.node_kind() {
            Kind::PropertyAssignment | Kind::ShorthandPropertyAssignment => {
                // Object literal properties get a counter per name and file.
                let name = text_of_node(node.name_node().unwrap());
                let counter = self.property_counters.entry(name.clone()).or_default();
                let descriptor = symbol::descriptor(&format!("{name}{counter}"), Suffix::Meta);
                *counter += 1;
                let file = tsrs::source_file_of_node(node).unwrap();
                let owner = self.scip_symbol(file.root_node());
                return self.cached(node, owner + &descriptor);
            }
            Kind::JsxAttribute => {
                if let Some(declaration) = self.jsx_attribute_declaration(node) {
                    return self.scip_symbol(declaration);
                }
            }
            _ => {}
        }

        let Some(parent) = node.parent_node() else {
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
            node.node_kind(),
            Kind::ImportSpecifier | Kind::ImportClause | Kind::NamespaceImport
        ) {
            let ty = self.checker.type_at_location(node);
            if let Some(&declaration) = ty.type_symbol().and_then(|s| s.declaration_nodes().first())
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
        let element = node.parent_node()?.parent_node()?;
        let props = self
            .checker
            .first_parameter_of_resolved_signature(element)?;
        let ty = self.checker.type_of_symbol_at_location(props, node)?;
        let name = tsrs::try_get_text_of_property_name(node.name_node()?)?;
        let property = self.checker.property_of_type(ty, &name)?;
        property.declaration_nodes().first().copied()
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
        self.state.global_symbols.insert(node, &symbol);
        symbol
    }

    fn descriptor(&mut self, node: P<Node>) -> Option<String> {
        let name = || node.name_node().map(text_of_node);
        Some(match node.node_kind() {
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
            Kind::TypeReference => {
                symbol::descriptor(&text_of_node(tsrs::type_reference_name(node)), Suffix::Meta)
            }
            Kind::TypeLiteral => {
                let ordinal = self.next_local();
                symbol::descriptor(&format!("typeLiteral{ordinal}"), Suffix::Meta)
            }
            _ => return None,
        })
    }

    /// The range that a definition encloses, as in scip-typescript.
    fn enclosing_range(&self, declaration: P<Node>) -> Option<Range> {
        match declaration.node_kind() {
            Kind::VariableDeclaration => {
                let initializer = declaration.initializer_node()?;
                if !tsrs::is_function_like(initializer) {
                    return None;
                }
                // The whole `const name = ...` statement when it has one declaration.
                let statement = declaration
                    .parent_node()
                    .and_then(|list| list.parent_node());
                let target = match statement {
                    Some(statement)
                        if statement.node_kind() == Kind::VariableStatement
                            && tsrs::declaration_count(declaration.parent_node().unwrap()) == 1 =>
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
        let start = tsrs::token_start(node, self.file);
        self.file.source_text()[start as usize..]
            .starts_with("constructor")
            .then_some(start)
    }

    fn node_range(&self, node: P<Node>) -> Range {
        let start = tsrs::token_start(node, self.file);
        let end = tsrs::node_end(node);
        self.range(start, end)
    }

    fn range(&self, start: u32, end: u32) -> Range {
        let (start_line, start_character) = tsrs::line_and_utf16_character(self.file, start);
        let (end_line, end_character) = tsrs::line_and_utf16_character(self.file, end);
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

/// Collects the JavaScript prototype members of all files before the walk.
/// TypeScript 6 declares them in the binder, so scip-typescript writes a
/// reference also when the read comes before the write, or in an earlier
/// file.
pub fn collect_prototype_members(
    checker: &mut Checker,
    state: &mut ProjectState<'_>,
    files: &[P<SourceFile>],
) {
    for &file in files {
        let root = file.root_node();
        if tsrs::is_in_js_file(root) {
            FileIndexer::new(checker, state, file, Document::default())
                .collect_prototype_members(root);
        }
    }
}

/// The hover text as scip-typescript 0.6.2 writes it: the first entry of
/// `documentation`, a TypeScript code block, also for JavaScript.
fn hover_documentation(text: &str) -> String {
    format!("```ts\n{text}\n```")
}

/// The symbol information of a file symbol.
fn file_information(file_name: &str, symbol: String) -> SymbolInformation {
    let display_name = file_basename(file_name).to_owned();
    SymbolInformation {
        symbol,
        kind: EnumOrUnknown::new(SymbolKind::File),
        documentation: vec![hover_documentation(&format!("module \"{display_name}\""))],
        display_name,
        ..SymbolInformation::default()
    }
}

/// The information of an external symbol (`ExternalSymbols`), as
/// `add_symbol_information` makes it for a definition: the kind, the display
/// name, the hover text and the JSDoc comment. An external symbol has no
/// relationships, and it is global, so it has no enclosing symbol. `None` for
/// a declaration with no name, which has no hover text.
fn external_information(
    checker: &mut Checker,
    cwd: &str,
    declaration: P<Node>,
    scip_symbol: String,
) -> Option<SymbolInformation> {
    if declaration.node_kind() == Kind::SourceFile {
        return Some(file_information(
            &tsrs::source_file_name(declaration),
            scip_symbol,
        ));
    }
    // A definition has the symbol of its name, and a constructor the symbol
    // of its class (`ts_symbol_at_location`).
    let (node, symbol) = if declaration.node_kind() == Kind::Constructor {
        (declaration, declaration.parent_node()?.declared_symbol()?)
    } else {
        let name = declaration.name_node()?;
        let symbol = checker
            .symbol_at_location(name)
            .or_else(|| declaration.declared_symbol())?;
        (name, symbol)
    };
    let mut documentation = vec![hover_documentation(&hover_text(
        checker,
        cwd,
        node,
        symbol,
        declaration,
    ))];
    let comment = checker.documentation_comment(symbol);
    if !comment.is_empty() {
        documentation.push(comment);
    }
    Some(SymbolInformation {
        symbol: scip_symbol,
        documentation,
        kind: EnumOrUnknown::new(symbol_kind(declaration, symbol)),
        display_name: display_name(node),
        ..SymbolInformation::default()
    })
}

/// The display name of the name of a definition (ADR-077, decision 9).
/// The name of a definition that the walk visits is an identifier or a
/// literal. The name of an external declaration can also be a computed
/// property name (`[Symbol.iterator]`), whose display name is its text.
fn display_name(node: P<Node>) -> String {
    match node.node_kind() {
        Kind::Constructor => "constructor".to_owned(),
        Kind::ComputedPropertyName => text_of_node(node),
        _ => tsrs::identifier_or_literal_value(node),
    }
}

/// The hover text of a definition, without the working directory.
fn hover_text(
    checker: &mut Checker,
    cwd: &str,
    node: P<Node>,
    symbol: P<Symbol>,
    declaration: P<Node>,
) -> String {
    let signature = signature_for_documentation(checker, node, symbol, declaration);
    if cwd.is_empty() {
        signature
    } else {
        signature.replace(cwd, "")
    }
}

/// `signatureForDocumentation` of scip-typescript: the hover text.
fn signature_for_documentation(
    checker: &mut Checker,
    node: P<Node>,
    symbol: P<Symbol>,
    declaration: P<Node>,
) -> String {
    let text = || text_of_node(node);
    match script_element_kind(symbol) {
        ElementKind::Variable => format!("var {}: {}", text(), type_text(checker, node)),
        ElementKind::MemberVariable => {
            format!("(property) {}: {}", text(), type_text(checker, node))
        }
        ElementKind::Parameter => {
            format!("(parameter) {}: {}", text(), type_text(checker, node))
        }
        ElementKind::Alias => format!("type {}", text()),
        ElementKind::Class if node.node_kind() == Kind::Constructor => {
            format!(
                "constructor{}",
                signature_text(checker, node, declaration).unwrap_or_default()
            )
        }
        ElementKind::Class => format!("class {}", text()),
        ElementKind::Interface => format!("interface {}", text()),
        ElementKind::Enum => format!("enum {}", text()),
        ElementKind::EnumMember => {
            let value = symbol
                .declaration_nodes()
                .first()
                .filter(|first| first.node_kind() == Kind::EnumMember)
                .and_then(|&first| checker.constant_value(first));
            match value {
                Some(value) => format!("(enum member) {} = {value}", text()),
                None => format!("(enum member) {}", text()),
            }
        }
        ElementKind::Function => {
            format!(
                "function {}{}",
                text(),
                signature_or_type(checker, node, declaration)
            )
        }
        ElementKind::MemberFunction => {
            format!(
                "(method) {}{}",
                text(),
                signature_or_type(checker, node, declaration)
            )
        }
        ElementKind::Getter => format!("get {}: {}", text(), type_text(checker, node)),
        ElementKind::Setter => format!("set {}{}", text(), type_text(checker, node)),
        ElementKind::ConstructorImplementation => String::new(),
        ElementKind::Unknown => format!("{}: {}", text(), type_text(checker, node)),
    }
}

fn type_text(checker: &mut Checker, node: P<Node>) -> String {
    let ty = checker.type_at_location(node);
    checker.type_to_string(ty)
}

/// The signature of a constructor, a function or a method declaration.
fn signature_text(checker: &mut Checker, node: P<Node>, declaration: P<Node>) -> Option<String> {
    let signature_declaration = if node.node_kind() == Kind::Constructor {
        node
    } else if matches!(
        declaration.node_kind(),
        Kind::FunctionDeclaration | Kind::MethodDeclaration | Kind::MethodSignature
    ) {
        declaration
    } else {
        return None;
    };
    Some(checker.signature_of_declaration(signature_declaration))
}

fn signature_or_type(checker: &mut Checker, node: P<Node>, declaration: P<Node>) -> String {
    match signature_text(checker, node, declaration) {
        Some(signature) if !signature.is_empty() => signature,
        _ => type_text(checker, node),
    }
}

/// `accessName` of scip-typescript: the name of `a.name` or `a['name']`.
fn access_name(node: P<Node>) -> Option<String> {
    let (_, name) = tsrs::access_expression(node)?;
    (node.node_kind() == Kind::PropertyAccessExpression || tsrs::is_string_literal_like(name))
        .then(|| tsrs::identifier_or_literal_value(name))
}

/// `symbol.valueDeclaration ?? symbol.declarations[0]`.
fn first_declaration(symbol: P<Symbol>) -> Option<P<Node>> {
    symbol
        .value_declaration_node()
        .or_else(|| symbol.declaration_nodes().first().copied())
}

/// The members of a class or an interface with the name text `name`.
fn same_name_members(owner: P<Node>, name: &Option<String>) -> Vec<P<Node>> {
    tsrs::members(owner)
        .iter()
        .copied()
        .filter(|member| member.name_node().map(text_of_node) == *name)
        .collect()
}

fn is_class_or_interface(node: P<Node>) -> bool {
    tsrs::is_class_like(node) || node.node_kind() == Kind::InterfaceDeclaration
}

/// The `ts.ScriptElementKind` values that `signatureForDocumentation` uses.
enum ElementKind {
    Alias,
    Class,
    Interface,
    Enum,
    EnumMember,
    MemberFunction,
    Getter,
    Setter,
    ConstructorImplementation,
    Function,
    Parameter,
    Variable,
    MemberVariable,
    Unknown,
}

/// `scriptElementKind` of scip-typescript. There, `node` is the name of the
/// definition, and a name has no `Const` or `Let` flag. Thus each variable is
/// `var` in the hover text of scip-typescript 0.6.2, and this port has no
/// `const` and `let` kinds.
fn script_element_kind(symbol: P<Symbol>) -> ElementKind {
    let flags = symbol.symbol_flags();
    let table = [
        (SymbolFlags::TypeAlias, ElementKind::Alias),
        (SymbolFlags::Class, ElementKind::Class),
        (SymbolFlags::Interface, ElementKind::Interface),
        (SymbolFlags::Enum, ElementKind::Enum),
        (SymbolFlags::EnumMember, ElementKind::EnumMember),
        (SymbolFlags::Method, ElementKind::MemberFunction),
        (SymbolFlags::GetAccessor, ElementKind::Getter),
        (SymbolFlags::SetAccessor, ElementKind::Setter),
        (
            SymbolFlags::Constructor,
            ElementKind::ConstructorImplementation,
        ),
        (SymbolFlags::Function, ElementKind::Function),
    ];
    for (flag, kind) in table {
        if flags.intersects(flag) {
            return kind;
        }
    }
    if flags.intersects(SymbolFlags::Variable) {
        return if is_parameter(symbol) {
            ElementKind::Parameter
        } else {
            ElementKind::Variable
        };
    }
    if flags.intersects(SymbolFlags::ClassMember) {
        return ElementKind::MemberVariable;
    }
    ElementKind::Unknown
}

/// `isParameter` of scip-typescript: the first declaration is a parameter,
/// or a binding element in the pattern of a parameter.
fn is_parameter(symbol: P<Symbol>) -> bool {
    let mut node = symbol.declaration_nodes().first().copied();
    while let Some(current) = node {
        match current.node_kind() {
            Kind::Parameter => return true,
            Kind::BindingElement | Kind::ObjectBindingPattern | Kind::ArrayBindingPattern => {
                node = current.parent_node();
            }
            _ => return false,
        }
    }
    false
}

fn file_basename(file_name: &str) -> &str {
    file_name.rsplit('/').next().unwrap_or(file_name)
}

/// `shouldSkipAlias` of scip-typescript (from the TypeScript services).
fn should_skip_alias(node: P<Node>) -> bool {
    match node.node_kind() {
        Kind::ImportClause | Kind::ImportEqualsDeclaration => true,
        Kind::ImportSpecifier => {
            node.parent_node().map(|p| p.node_kind()) == Some(Kind::NamedImports)
        }
        Kind::BindingElement | Kind::VariableDeclaration => {
            tsrs::is_in_js_file(node)
                && tsrs::is_variable_declaration_initialized_to_bare_or_accessed_require(node)
        }
        _ => false,
    }
}

/// `ts.isObjectLiteralElement`, which includes JSX attributes.
fn is_object_literal_element(node: P<Node>) -> bool {
    matches!(
        node.node_kind(),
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
    let parent = node.parent_node()?;
    let element = match node.node_kind() {
        Kind::StringLiteral | Kind::NoSubstitutionTemplateLiteral | Kind::NumericLiteral
            if parent.node_kind() == Kind::ComputedPropertyName =>
        {
            let element = parent.parent_node()?;
            is_object_literal_element(element).then_some(element)?
        }
        Kind::StringLiteral
        | Kind::NoSubstitutionTemplateLiteral
        | Kind::NumericLiteral
        | Kind::Identifier => {
            let grandparent = parent.parent_node()?;
            (is_object_literal_element(parent)
                && matches!(
                    grandparent.node_kind(),
                    Kind::ObjectLiteralExpression | Kind::JsxAttributes
                )
                && parent.name_node() == Some(node))
            .then_some(parent)?
        }
        _ => return None,
    };
    matches!(
        element.parent_node()?.node_kind(),
        Kind::ObjectLiteralExpression | Kind::JsxAttributes
    )
    .then_some(element)
}

/// True when `node` is the name of its parent declaration, or a constructor.
fn is_definition(node: P<Node>) -> bool {
    if node.node_kind() == Kind::Constructor {
        return true;
    }
    let Some(parent) = node.parent_node() else {
        return false;
    };
    matches!(
        parent.node_kind(),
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
    ) && parent.name_node() == Some(node)
}

fn is_anonymous_container_of_symbols(node: P<Node>) -> bool {
    match node.node_kind() {
        Kind::ModuleBlock
        | Kind::ImportDeclaration
        | Kind::NamedImports
        | Kind::VariableStatement
        | Kind::VariableDeclarationList => true,
        Kind::ImportClause => node.name_node().is_none(),
        _ => false,
    }
}

/// `new C()` and `new ns.C()` reference the constructor of `C`. As in
/// scip-typescript, this also matches an identifier argument of `new`.
fn is_new_target(node: P<Node>) -> bool {
    let Some(parent) = node.parent_node() else {
        return false;
    };
    (node.node_kind() == Kind::Identifier && parent.node_kind() == Kind::NewExpression)
        || (parent.node_kind() == Kind::PropertyAccessExpression
            && parent.parent_node().map(|p| p.node_kind()) == Some(Kind::NewExpression))
}

/// `symbolKind` of scip-typescript.
fn symbol_kind(declaration: P<Node>, symbol: P<Symbol>) -> SymbolKind {
    match declaration.node_kind() {
        Kind::ClassDeclaration | Kind::ClassExpression => return SymbolKind::Class,
        Kind::InterfaceDeclaration => return SymbolKind::Interface,
        Kind::TypeAliasDeclaration => return SymbolKind::TypeAlias,
        Kind::EnumDeclaration => return SymbolKind::Enum,
        Kind::EnumMember => return SymbolKind::EnumMember,
        Kind::Constructor => return SymbolKind::Constructor,
        Kind::GetAccessor => return SymbolKind::Getter,
        Kind::SetAccessor => return SymbolKind::Setter,
        Kind::MethodDeclaration | Kind::MethodSignature => {
            return if tsrs::has_static_modifier(declaration) {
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
            return if tsrs::has_static_modifier(declaration) {
                SymbolKind::StaticProperty
            } else {
                SymbolKind::Property
            };
        }
        Kind::Parameter => {
            let is_this = declaration
                .name_node()
                .is_some_and(|n| text_of_node(n) == "this");
            return if is_this {
                SymbolKind::ThisParameter
            } else {
                SymbolKind::Parameter
            };
        }
        Kind::TypeParameter => return SymbolKind::TypeParameter,
        Kind::ModuleDeclaration => {
            let is_string =
                declaration.name_node().map(|n| n.node_kind()) == Some(Kind::StringLiteral);
            return if is_string {
                SymbolKind::Module
            } else {
                SymbolKind::Namespace
            };
        }
        Kind::VariableDeclaration => return variable_kind(declaration),
        Kind::BindingElement => {
            let mut owner = declaration.parent_node();
            while let Some(node) = owner
                && matches!(
                    node.node_kind(),
                    Kind::BindingElement | Kind::ArrayBindingPattern | Kind::ObjectBindingPattern
                )
            {
                owner = node.parent_node();
            }
            return match owner.map(|n| n.node_kind()) {
                Some(Kind::Parameter) => SymbolKind::Parameter,
                Some(Kind::VariableDeclaration) => variable_kind(owner.unwrap()),
                _ => SymbolKind::Variable,
            };
        }
        _ => {}
    }
    let flags = symbol.symbol_flags();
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
    ];
    if let Some((_, kind)) = table.into_iter().find(|(flag, _)| flags.intersects(*flag)) {
        return kind;
    }
    if flags.intersects(SymbolFlags::Variable) {
        return if is_parameter(symbol) {
            SymbolKind::Parameter
        } else {
            SymbolKind::Variable
        };
    }
    SymbolKind::UnspecifiedKind
}

fn variable_kind(declaration: P<Node>) -> SymbolKind {
    let list = declaration.parent_node();
    if list.is_some_and(|list| {
        list.node_kind() == Kind::VariableDeclarationList
            && list
                .node_flags()
                .intersects(NodeFlags::Const | NodeFlags::Using)
    }) {
        SymbolKind::Constant
    } else {
        SymbolKind::Variable
    }
}
