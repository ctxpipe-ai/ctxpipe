//! The package part of a symbol, from the nearest `package.json`. This is the
//! logic of `src/Packages.ts` in scip-typescript 0.6.2.

use std::collections::HashMap;
use std::fs;
use std::path::Path;

use crate::symbol::{self, Suffix};

pub struct Packages {
    project_root: String,
    /// The package and version for the bundled TypeScript library files.
    bundled_lib_package: (String, String),
    cache: HashMap<String, String>,
}

impl Packages {
    pub fn new(project_root: String, bundled_lib_package: (String, String)) -> Packages {
        Packages {
            project_root,
            bundled_lib_package,
            cache: HashMap::new(),
        }
    }

    /// The symbol of a source file: the directory symbol and the file name.
    pub fn file_symbol(&mut self, file_name: &str) -> String {
        if let Some(lib) = file_name.strip_prefix("bundled:///libs/") {
            // scip-typescript reads the libraries from `node_modules/typescript/lib`,
            // so their symbols are `typescript <version> lib/<file>/`.
            let (name, version) = &self.bundled_lib_package;
            return format!(
                "{}{}{}",
                symbol::package(name, version),
                symbol::descriptor("lib", Suffix::Namespace),
                symbol::descriptor(lib, Suffix::Namespace)
            );
        }
        let path = Path::new(file_name);
        let directory = path.parent().and_then(Path::to_str).unwrap_or("/");
        let basename = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        let mut owner = self.directory_symbol(directory);
        if owner.is_empty() {
            owner = symbol::anonymous_package();
        }
        owner + &symbol::descriptor(basename, Suffix::Namespace)
    }

    /// Empty for a directory outside the project root that has no named
    /// `package.json` in it or in a parent directory.
    fn directory_symbol(&mut self, directory: &str) -> String {
        if let Some(cached) = self.cache.get(directory) {
            return cached.clone();
        }
        let result = self.compute_directory_symbol(directory);
        self.cache.insert(directory.to_owned(), result.clone());
        result
    }

    fn compute_directory_symbol(&mut self, directory: &str) -> String {
        let manifest = Path::new(directory).join("package.json");
        if fs::symlink_metadata(&manifest).is_ok_and(|m| m.is_file()) {
            match fs::read(&manifest)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
            {
                Some(json) => {
                    if let Some(name) = json["name"].as_str() {
                        let version = json["version"].as_str().unwrap_or("HEAD");
                        return symbol::package(name, version);
                    }
                    // A package.json without a name does not name a package.
                }
                None => return symbol::anonymous_package(),
            }
        }
        if directory == self.project_root {
            return symbol::anonymous_package();
        }
        let Some(parent) = Path::new(directory).parent().and_then(Path::to_str) else {
            return String::new();
        };
        if parent == directory {
            return String::new();
        }
        let owner = self.directory_symbol(parent);
        if owner.is_empty() {
            return owner;
        }
        let basename = Path::new(directory)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("");
        owner + &symbol::descriptor(basename, Suffix::Namespace)
    }
}
