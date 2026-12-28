//! SWC cannot tell a named import of an interface from a constructor using
//! only the importing file. Resolve local decorated bindings before the
//! decorator pass turns their annotations into runtime references.
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use swc_common::{sync::Lrc, FileName, SourceMap};
use swc_ecma_ast::{
    BindingIdent, ClassProp, Decl, EsVersion, ExportSpecifier, Id, ImportSpecifier, ModuleDecl,
    ModuleItem, Param, Pat, Program, TsEntityName, TsParamProp, TsParamPropParam, TsType,
    TsTypeAnn, TsTypeLit,
};
use swc_ecma_parser::{parse_file_as_module, Syntax, TsSyntax};
use swc_ecma_visit::{VisitMut, VisitMutWith};

// Cache misses in extension probing too. A new sibling can shadow an index.
pub(super) type Inputs = Vec<(PathBuf, Option<String>)>;

pub(super) fn unchanged(inputs: &Inputs) -> bool {
    inputs
        .iter()
        .all(|(path, hash)| fingerprint(&std::fs::read(path).ok()) == *hash)
}

fn fingerprint(bytes: &Option<Vec<u8>>) -> Option<String> {
    bytes.as_ref().map(|b| blake3::hash(b).to_hex().to_string())
}

pub(super) fn erase_interfaces(program: &mut Program, path: &Path, inputs: &mut Inputs) {
    let Some(module) = program.as_mut_module() else {
        return;
    };
    let mut names = HashMap::new();
    for item in &module.body {
        let ModuleItem::ModuleDecl(ModuleDecl::Import(import)) = item else {
            continue;
        };
        let request = import.src.value.to_string_lossy();
        if import.type_only || !local(&request) {
            continue;
        }
        for specifier in &import.specifiers {
            let ImportSpecifier::Named(named) = specifier else {
                continue;
            };
            if !named.is_type_only {
                let name = named
                    .imported
                    .as_ref()
                    .map_or_else(|| named.local.sym.to_string(), |n| n.atom().to_string());
                names.insert(named.local.to_id(), (request.to_string(), name));
            }
        }
    }
    if !names.is_empty() {
        module.visit_mut_with(&mut Bindings {
            dir: path.parent().unwrap_or(Path::new("")),
            names,
            inputs,
        });
    }
}

fn local(request: &str) -> bool {
    matches!(request, "." | "..") || request.starts_with("./") || request.starts_with("../")
}

struct Bindings<'a> {
    dir: &'a Path,
    names: HashMap<Id, (String, String)>,
    inputs: &'a mut Inputs,
}

impl Bindings<'_> {
    fn check(&mut self, annotation: Option<&mut TsTypeAnn>) {
        let Some(ann) = annotation else { return };
        let TsType::TsTypeRef(reference) = &*ann.type_ann else {
            return;
        };
        let TsEntityName::Ident(id) = &reference.type_name else {
            return;
        };
        let Some((request, name)) = self.names.get(&id.to_id()) else {
            return;
        };
        if interface(self.dir, request, name, self.inputs, &mut HashSet::new()) == Some(true) {
            // Keep the import itself intact. The TS strip pass decides whether
            // any other value uses still require that module.
            *ann.type_ann = TsType::TsTypeLit(TsTypeLit {
                span: ann.span,
                members: vec![],
            });
        }
    }
}

impl VisitMut for Bindings<'_> {
    fn visit_mut_ts_param_prop(&mut self, param: &mut TsParamProp) {
        if !param.decorators.is_empty() {
            if let TsParamPropParam::Ident(BindingIdent { type_ann, .. }) = &mut param.param {
                self.check(type_ann.as_deref_mut());
            }
        }
        param.visit_mut_children_with(self);
    }

    fn visit_mut_param(&mut self, param: &mut Param) {
        if !param.decorators.is_empty() {
            if let Pat::Ident(binding) = &mut param.pat {
                self.check(binding.type_ann.as_deref_mut());
            }
        }
        param.visit_mut_children_with(self);
    }

    fn visit_mut_class_prop(&mut self, property: &mut ClassProp) {
        if !property.decorators.is_empty() {
            self.check(property.type_ann.as_deref_mut());
        }
        property.visit_mut_children_with(self);
    }
}

fn source(dir: &Path, request: &str, inputs: &mut Inputs) -> Option<(PathBuf, String)> {
    if !local(request) {
        return None;
    }
    let base = dir.join(request);
    let paths = if request.ends_with(".ts") || request.ends_with(".tsx") {
        vec![base]
    } else {
        let mut paths = Vec::new();
        if !matches!(request, "." | "..") && !request.ends_with('/') {
            for suffix in [".ts", ".tsx"] {
                let mut file = base.clone().into_os_string();
                file.push(suffix);
                paths.push(PathBuf::from(file));
            }
        }
        paths.push(base.join("index.ts"));
        paths.push(base.join("index.tsx"));
        paths
    };
    for path in paths {
        let bytes = std::fs::read(&path).ok();
        inputs.push((path.clone(), fingerprint(&bytes)));
        if let Some(bytes) = bytes {
            return Some((path, String::from_utf8(bytes).ok()?));
        }
    }
    None
}

// Some(true) means a proven interface or object type. Unknown, ambiguous,
// merged or runtime declarations preserve SWC's normal constructor reference.
fn interface(
    dir: &Path,
    request: &str,
    name: &str,
    inputs: &mut Inputs,
    seen: &mut HashSet<(PathBuf, String)>,
) -> Option<bool> {
    if seen.len() >= 32 {
        return None;
    }
    let (path, text) = source(dir, request, inputs)?;
    if !seen.insert((path.canonicalize().ok()?, name.to_owned())) {
        return Some(false);
    }
    let cm = SourceMap::default();
    let syntax = Syntax::Typescript(TsSyntax {
        tsx: path.extension().is_some_and(|ext| ext == "tsx"),
        decorators: true,
        ..Default::default()
    });
    let file = cm.new_source_file(Lrc::new(FileName::Anon), text);
    let mut errors = Vec::new();
    let module = parse_file_as_module(&file, syntax, EsVersion::Es2022, None, &mut errors).ok()?;
    if !errors.is_empty() {
        return None;
    }
    let mut found = false;
    let mut stars = Vec::new();
    for item in &module.body {
        let ModuleItem::ModuleDecl(decl) = item else {
            continue;
        };
        match decl {
            ModuleDecl::ExportDecl(export) => match &export.decl {
                Decl::TsInterface(i) if i.id.sym == name => found = true,
                Decl::TsTypeAlias(t)
                    if t.id.sym == name && matches!(&*t.type_ann, TsType::TsTypeLit(_)) =>
                {
                    found = true
                }
                Decl::Class(c) if c.ident.sym == name => return None,
                Decl::Fn(f) if f.ident.sym == name => return None,
                Decl::TsEnum(e) if e.id.sym == name => return None,
                Decl::Var(v)
                    if v.decls
                        .iter()
                        .any(|d| matches!(&d.name, Pat::Ident(i) if i.id.sym == name)) =>
                {
                    return None
                }
                _ => {}
            },
            ModuleDecl::ExportNamed(n) => {
                for spec in &n.specifiers {
                    let ExportSpecifier::Named(s) = spec else {
                        continue;
                    };
                    if s.exported.as_ref().unwrap_or(&s.orig).atom().as_ref() == name {
                        return interface(
                            path.parent()?,
                            &n.src.as_ref()?.value.to_string_lossy(),
                            &s.orig.atom(),
                            inputs,
                            seen,
                        );
                    }
                }
            }
            ModuleDecl::ExportAll(all) => stars.push(all.src.value.to_string_lossy()),
            _ => {}
        }
    }
    if found {
        return Some(true);
    }
    for star in stars {
        found |= interface(path.parent()?, &star, name, inputs, seen)?;
    }
    Some(found)
}
