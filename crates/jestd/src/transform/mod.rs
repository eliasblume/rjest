use anyhow::{Context, Result};
use lru::LruCache;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use sled::Db;
use std::num::NonZeroUsize;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tracing::{info, warn};

mod imports;
mod metadata;
mod preload;
pub(crate) use preload::{Preload, PRELOAD_LIMIT};
mod swc;
use imports::Import;
pub(crate) use imports::Resolver as ImportResolver;

// Instrumented sources are run-specific and never enter the normal cache.
pub(crate) fn compile_instrumented(path: &Path, source: String) -> Result<Option<String>> {
    swc::compile(path, source).map(|(code, _)| Some(code))
}

// Bump when compiled output or cached import data changes. Unversioned
// entries predate native JSX, decorators and CommonJS helper injection.
const TRANSFORM_VERSION: u32 = 3;

/// Size of the in-memory LRU cache for transforms
const LRU_CACHE_SIZE: usize = 1000;

/// Cached transform result
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TransformResult {
    /// Absent when only the import graph has been requested.
    pub code: Option<String>,
    /// Source map (JSON string)
    pub source_map: Option<String>,
    /// Original file path
    pub original_path: PathBuf,
    /// Content hash of source
    pub source_hash: String,
    #[serde(default)]
    version: u32,
    imports: Option<Vec<Import>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) metadata_inputs: metadata::Inputs,
}

/// Transform cache backed by sled with LRU in-memory layer
pub struct TransformCache {
    db: Db,
    /// In-memory LRU cache for hot files
    lru: Mutex<LruCache<PathBuf, TransformResult>>,
}

impl TransformCache {
    /// Open or create a transform cache
    pub fn open(cache_dir: &Path) -> Result<Self> {
        let db_path = cache_dir.join("transforms.sled");
        std::fs::create_dir_all(cache_dir)?;

        // Configure sled for performance
        let db = sled::Config::new()
            .path(&db_path)
            .cache_capacity(64 * 1024 * 1024) // 64MB cache
            .flush_every_ms(Some(5000)) // Async flush every 5 seconds
            .open()
            .context("Failed to open transform cache")?;

        info!("Opened transform cache at {}", db_path.display());

        let lru = LruCache::new(NonZeroUsize::new(LRU_CACHE_SIZE).unwrap());

        Ok(Self {
            db,
            lru: Mutex::new(lru),
        })
    }

    /// Get cached transform or None if not found/stale
    #[inline]
    pub fn get(&self, path: &Path, source_hash: &str) -> Option<TransformResult> {
        let valid = |result: &TransformResult| {
            result.version == TRANSFORM_VERSION
                && result.original_path == path
                && result.source_hash == source_hash
        };

        // Check LRU cache first (fast path)
        {
            let mut lru = match self.lru.lock() {
                Ok(lru) => lru,
                Err(e) => {
                    warn!("LRU cache lock poisoned, treating as cache miss: {}", e);
                    return None;
                }
            };
            if let Some(result) = lru.get(path) {
                if valid(result) {
                    return Some(result.clone());
                }
            }
        }

        // Check sled cache
        match self.db.get(path.as_os_str().as_encoded_bytes()) {
            Ok(Some(data)) => {
                match serde_json::from_slice::<TransformResult>(&data) {
                    Ok(result) if valid(&result) => {
                        // Promote to LRU cache
                        let mut lru = match self.lru.lock() {
                            Ok(lru) => lru,
                            Err(e) => {
                                warn!("LRU cache lock poisoned, skipping cache promotion: {}", e);
                                return Some(result);
                            }
                        };
                        lru.put(path.to_owned(), result.clone());

                        Some(result)
                    }
                    Ok(_) => None,
                    Err(e) => {
                        warn!("Failed to deserialize cached transform: {}", e);
                        None
                    }
                }
            }
            Ok(None) => None,
            Err(e) => {
                warn!("Sled cache read error (treating as cache miss): {}", e);
                None
            }
        }
    }

    /// Store in both layers. Sled flushes to disk asynchronously.
    #[inline]
    pub fn set(&self, path: &Path, result: &TransformResult) {
        match self.lru.lock() {
            Ok(mut lru) => {
                lru.put(path.to_owned(), result.clone());
            }
            Err(e) => warn!("LRU cache lock poisoned, skipping LRU cache: {}", e),
        }
        if let Ok(value) = serde_json::to_vec(result) {
            if let Err(e) = self.db.insert(path.as_os_str().as_encoded_bytes(), value) {
                warn!("Failed to persist transform to sled cache: {}", e);
            }
        }
    }
}

/// Transform pipeline for compiling TypeScript/JSX
pub struct Transformer {
    cache: Option<TransformCache>,
    // Deferred runs can enter an isolated module scope at any point. Resolve
    // those requests through the same eager cache used by ordinary runs.
    eager: Option<Arc<Transformer>>,
}

impl Transformer {
    pub fn new(cache_dir: &Path) -> Result<Self> {
        Ok(Self {
            cache: Some(TransformCache::open(cache_dir)?),
            eager: None,
        })
    }

    pub(crate) fn deferred(cache_dir: &Path, eager: Arc<Self>) -> Result<Self> {
        Ok(Self {
            cache: Some(TransformCache::open(&cache_dir.join("lazy-imports-v2"))?),
            eager: Some(eager),
        })
    }

    pub(crate) fn uncached(lazy: bool) -> Self {
        Self {
            cache: None,
            eager: lazy.then(|| Arc::new(Self::uncached(false))),
        }
    }

    pub(crate) fn lazy_imports(&self) -> bool {
        self.eager.is_some()
    }

    pub(crate) fn eager(&self) -> &Self {
        self.eager.as_deref().unwrap_or(self)
    }

    fn load(&self, path: &Path) -> Result<(String, TransformResult)> {
        let source = std::fs::read_to_string(path)
            .with_context(|| format!("Failed to read {}", path.display()))?;
        let source_hash = blake3::hash(source.as_bytes()).to_hex().to_string();
        let result = self
            .cache
            .as_ref()
            .and_then(|cache| cache.get(path, &source_hash))
            .filter(|result| metadata::unchanged(&result.metadata_inputs))
            .unwrap_or_else(|| TransformResult {
                version: TRANSFORM_VERSION,
                original_path: path.to_path_buf(),
                source_hash,
                code: None,
                source_map: None,
                imports: None,
                metadata_inputs: Vec::new(),
            });
        Ok((source, result))
    }

    /// Compile test files and dependencies through the same native cache.
    pub fn transform(&self, path: &Path) -> Result<TransformResult> {
        let (source, mut result) = self.load(path)?;
        if result.code.is_none() {
            // A cached import graph alone cannot satisfy an execution request.
            crate::metrics::record_cache_miss();
            let (code, imports) = swc::compile_tracked(
                path,
                source,
                self.lazy_imports(),
                &mut result.metadata_inputs,
            )?;
            result.code = Some(code);
            result.imports.get_or_insert(imports);
            if let Some(cache) = &self.cache {
                cache.set(path, &result);
            }
        } else {
            crate::metrics::record_cache_hit();
        }
        Ok(result)
    }

    /// Parse dependencies without running code generation on the entire project.
    pub fn dependencies(&self, path: &Path, resolver: &ImportResolver) -> Result<Vec<PathBuf>> {
        let (source, mut result) = self.load(path)?;
        if result.imports.is_none() {
            crate::metrics::record_cache_miss();
            result.imports = Some(swc::imports(path, source)?);
            if let Some(cache) = &self.cache {
                cache.set(path, &result);
            }
        } else {
            crate::metrics::record_cache_hit();
        }
        let mut dependencies = Vec::new();
        for import in result.imports.iter().flatten() {
            resolver.resolve(import, &mut dependencies);
        }
        Ok(dependencies)
    }

    /// Transform multiple files in parallel, returning results in same order
    pub fn transform_many(&self, paths: &[PathBuf]) -> Vec<Result<TransformResult>> {
        paths.par_iter().map(|p| self.transform(p)).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn compile(file: &str, source: &str) -> String {
        let (code, _) = swc::compile(Path::new(file), source.to_owned()).unwrap();
        // The worker runs a CommonJS wrapper. Reject leftover TS, JSX and ESM.
        let cm = swc_common::SourceMap::default();
        let output = cm.new_source_file(swc_common::FileName::Anon.into(), code.clone());
        let mut errors = vec![];
        swc_ecma_parser::parse_file_as_script(
            &output,
            Default::default(),
            swc_ecma_ast::EsVersion::Es2022,
            None,
            &mut errors,
        )
        .unwrap_or_else(|err| panic!("{err:?}\n{code}"));
        assert!(errors.is_empty(), "{errors:?}\n{code}");
        code
    }

    #[test]
    fn lazy_imports_use_a_separate_transform_cache_and_preserve_explicit_effects() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("entry.ts");
        let eager = Arc::new(Transformer::new(temp.path()).unwrap());
        let lazy = Transformer::deferred(temp.path(), eager.clone()).unwrap();
        fs::write(
            &file,
            "import { read } from './dep'; export const run = () => read();",
        )
        .unwrap();
        let standard = eager.transform(&file).unwrap().code.unwrap();
        let deferred = lazy.transform(&file).unwrap().code.unwrap();
        assert_ne!(standard, deferred);
        assert_eq!(
            lazy.eager().transform(&file).unwrap().code.unwrap(),
            standard
        );
        assert_eq!(eager.transform(&file).unwrap().code.unwrap(), standard);
        for source in [
            "import './dep';",
            "import './dep'; import { read } from './dep'; export const run = () => read();",
            "import { read } from './dep'; import './dep'; export const run = () => read();",
            "export * from './dep';",
            "const dep = require('./dep');",
        ] {
            fs::write(&file, source).unwrap();
            assert_eq!(
                eager.transform(&file).unwrap().code,
                lazy.transform(&file).unwrap().code,
                "{source}"
            );
        }
    }

    #[test]
    fn only_bound_imports_may_read_a_partial_star_namespace() {
        let compile = |source: &str| {
            swc::compile_with_options(Path::new("main.ts"), source.into(), true)
                .unwrap()
                .0
        };
        let code = compile(
            "import { read } from './lib'; export const run = () => read(); require('./lib');",
        );
        assert!(code.contains("require.__rjestImport("), "{code}");
        assert!(
            code.contains("require('./lib')") || code.contains("require(\"./lib\")"),
            "{code}"
        );
        let pkg = compile("import { read } from 'package'; export const run = () => read();");
        assert!(
            pkg.contains("require.__rjestImport(") && !pkg.contains("().read"),
            "{pkg}"
        );
        let stars = "export * from './a'; export * from '../b';";
        assert!(compile(stars).contains("__rjestStar"));
        for extra in [
            "import './effect';",
            "export * from 'external';",
            "export const n = 1;",
            "export type * from './types';",
        ] {
            assert!(!compile(&format!("{stars} {extra}")).contains("__rjestStar"));
        }
    }

    #[test]
    fn test_transform_typescript() {
        let source = r#"
const x: number = 1;
const y: string = "hello";
function foo(a: number, b: string): void {
    console.log(a, b);
}
"#;
        let code = compile("test.ts", source);
        assert!(!code.contains(": number"));
        assert!(!code.contains(": string"));
        assert!(!code.contains(": void"));
        assert!(code.contains("console.log"));
    }

    #[test]
    fn test_transform_tsx() {
        let source = r#"
interface Props {
    name: string;
}

const Component = (props: Props) => {
    return <div>Hello {props.name}</div>;
};
"#;
        let code = compile("test.tsx", source);
        assert!(!code.contains("interface Props"));
        assert!(!code.contains(": Props"));
        assert!(code.contains("react/jsx-runtime"));
        assert!(!code.contains("<div>"));
    }

    #[test]
    fn metadata_elides_only_proven_type_imports_and_tracks_reexports() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let transformer = Transformer::new(&root.join("cache")).unwrap();
        let path = root.join("service.ts");
        fs::write(
            &path,
            r#"
            import { Options as Settings } from ".";
            @Service() export class ServiceImpl {
              constructor(@Token(KEY) private options: Settings) {}
            }
        "#,
        )
        .unwrap();
        fs::write(
            root.join("index.ts"),
            "export * from './service'; export * from './api';",
        )
        .unwrap();
        fs::write(
            root.join("api.ts"),
            "export { Config as Options } from './types';",
        )
        .unwrap();
        let types = root.join("types.ts");
        let compile = || transformer.transform(&path).unwrap().code.unwrap();
        fs::write(&types, "export interface Config { key: string }").unwrap();
        let code = compile();
        assert!(
            code.contains("design:paramtypes") && code.contains("Object"),
            "{code}"
        );
        assert!(!code.contains("require("), "{code}");
        fs::write(&types, "export class Config {}").unwrap();
        assert!(compile().contains("require("));
        fs::write(&types, "export type Config = { value: number }").unwrap();
        assert_eq!(compile(), code);
        fs::write(
            &path,
            r#"
            import { Options, KEY } from ".";
            @Service() class ServiceImpl { constructor(@Token(KEY) value: Options) {} }
        "#,
        )
        .unwrap();
        let mixed = compile();
        assert!(
            mixed.contains("require(") && mixed.contains(".KEY") && !mixed.contains(".Options"),
            "{mixed}"
        );
    }

    #[test]
    fn legacy_decorators_keep_runtime_constructor_imports_and_param_metadata() {
        let code = compile(
            "service.ts",
            r#"
            import { Logger } from "./logger";
            @Injectable()
            export class Service {
                constructor(private logger: Logger, @Inject("port") port: number) {}
                @Get() read(@Param() id: string): Promise<string> {
                    return Promise.resolve(id);
                }
            }
        "#,
        );
        for expected in [
            "function _ts_decorate",
            "function _ts_metadata",
            "function _ts_param",
            "design:paramtypes",
            "design:returntype",
            "Reflect.metadata",
            "require(\"./logger\")",
            ".Logger",
            "Number",
            "String",
            "Promise",
            "this.logger = logger",
        ] {
            assert!(code.contains(expected), "missing {expected}\n{code}");
        }
        assert!(!code.contains("@swc/helpers"));
    }

    #[test]
    fn hoists_mocks_before_commonjs_loads_and_inlines_interop() {
        let code = compile(
            "example.spec.ts",
            r#"
            import value from "./value";
            import * as other from "./other";
            jest.mock("./value", () => 42);
            jest.doMock("./later", () => 43);
            console.log(value, other);
        "#,
        );
        let load = code.find("require(\"./value\")").unwrap();
        assert!(code.find("jest.mock(").unwrap() < load, "{code}");
        assert!(code.find("jest.doMock(").unwrap() > load, "{code}");
        assert!(code.contains("function _interop_require_default"), "{code}");
        assert!(
            code.contains("function _interop_require_wildcard"),
            "{code}"
        );
        assert!(!code.contains("@swc/helpers"));
    }

    #[test]
    fn imported_jest_alias_hoists_without_rewriting_shadowed_bindings() {
        let code = compile(
            "example.spec.ts",
            r#"
            import { jest as api, expect } from "@jest/globals";
            import value from "./value";
            api.mock("./value", () => 42);
            expect(value).toBe(42);
            function call(api: any) { return api.fn(); }
        "#,
        );
        assert!(
            code.find("jest.mock(").unwrap() < code.find("require(").unwrap(),
            "{code}"
        );
        assert!(code.contains(".expect"), "{code}");
        assert!(code.contains("api.fn()"), "{code}");
    }

    #[test]
    fn legacy_class_fields_keep_initializer_order_and_omit_declarations() {
        let code = compile(
            "model.ts",
            r#"
            class Model {
                @Field() optional?: string;
                initial = this.value;
                constructor(private value: number) {}
            }
        "#,
        );
        assert!(!code.contains("optional;"), "{code}");
        assert!(code.contains("design:type"), "{code}");
        assert!(
            code.find("this.value = value").unwrap()
                < code.find("this.initial = this.value").unwrap(),
            "{code}"
        );
    }

    #[test]
    fn javascript_dependencies_support_jsx_modules_and_script_imports() {
        for extension in ["js", "jsx", "mjs"] {
            let code = compile(
                &format!("widget.{extension}"),
                r#"import Link from "./link"; export default () => <Link />;"#,
            );
            assert!(code.contains("react/jsx-runtime"), "{code}");
            assert!(code.contains("require(\"./link\")"), "{code}");
        }
        let code = compile("lazy.cjs", r#"this.load = () => import("./lazy");"#);
        assert!(code.contains("this.load"), "{code}");
        assert!(code.contains("require(\"./lazy\")"), "{code}");
        assert!(!code.contains("import("));
    }

    #[test]
    fn only_generated_export_getters_are_configurable_for_spies() {
        for exports in [
            "export function a() {}",
            "export const a = 1, b = 2;",
            "export * from './api';",
        ] {
            let code = compile(
                "api.ts",
                &format!(
                    r#"
                {exports}
                Object.defineProperty(exports, "permanent", {{ get: () => 1 }});
            "#
                ),
            );
            assert_eq!(code.matches("configurable: true").count(), 1, "{code}");
        }
    }

    #[test]
    fn transform_many_isolates_helpers_and_returns_parse_errors_with_location() {
        let temp = tempfile::tempdir().unwrap();
        let transformer = Transformer::new(temp.path()).unwrap();
        let paths = ["a.ts", "b.ts", "broken.ts"].map(|name| temp.path().join(name));
        fs::write(&paths[0], "import x from 'x'; export default x;").unwrap();
        fs::write(&paths[1], "const b: string = 'b';").unwrap();
        fs::write(&paths[2], "\nconst invalid = ;").unwrap();
        let results = transformer.transform_many(&paths);
        let code = |i: usize| results[i].as_ref().unwrap().code.as_deref().unwrap();
        assert!(code(0).contains("_interop_require_default"));
        assert!(!code(1).contains("_interop_require_default"));
        let error = results[2].as_ref().unwrap_err().to_string();
        assert!(error.contains("broken.ts:2:"), "{error}");
    }

    #[test]
    fn cached_code_survives_lru_eviction_but_not_source_or_compiler_changes() {
        let temp = tempfile::tempdir().unwrap();
        let transformer = Transformer::new(temp.path()).unwrap();
        let file = temp.path().join("value.ts");
        fs::write(&file, "export const value: number = 1;").unwrap();
        let first = transformer.transform(&file).unwrap();
        transformer
            .cache
            .as_ref()
            .unwrap()
            .lru
            .lock()
            .unwrap()
            .clear();
        let persisted = transformer
            .cache
            .as_ref()
            .unwrap()
            .get(&file, &first.source_hash)
            .unwrap();
        assert_eq!(persisted.code, first.code);

        let mut stale = first.clone();
        stale.version = 0;
        stale.code = Some("old output".into());
        transformer.cache.as_ref().unwrap().set(&file, &stale);
        assert_eq!(transformer.transform(&file).unwrap().code, first.code);

        fs::write(&file, "export const value: number = 2;").unwrap();
        let edited = transformer.transform(&file).unwrap();
        assert_ne!(edited.source_hash, first.source_hash);
        assert_ne!(edited.code, first.code);
    }
}
