use super::{lock, office_only, read_json, write_json, OfficeState};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{State, WebviewWindow};

const MAX_OVERVIEW_FILES: usize = 10_000;
const MAX_SEARCH_FILES: usize = 3_000;
const MAX_SEARCH_FILE_BYTES: u64 = 1024 * 1024;
const MAX_SEARCH_MATCHES: usize = 100;

/// 归档文件夹的开头；后面跟着的只能是 CATEGORIES 里的一种。
const ARCHIVE_PREFIX: &str = "整理归档-";
const CATEGORIES: &[&str] = &["文档", "表格与数据", "图片", "音视频", "压缩包", "其他"];

/// 归类时不碰的文件：系统放的（搬走 desktop.ini，「下载」这类文件夹的名字和图标会变）、
/// 快捷方式、还没下完的下载。
const LEAVE_ALONE_FILES: &[&str] = &["desktop.ini", "thumbs.db", "ntuser.dat"];
const LEAVE_ALONE_EXTS: &[&str] = &[
    "lnk", "url", "crdownload", "part", "partial", "download", "opdownload", "td", "xltd", "tmp",
];

const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    ".next",
    "dist",
    "build",
    "__pycache__",
    ".venv",
];

/// 各种语言和工具靠固定文件名认的工程文件：搬走一个，项目就编译不了。
/// 比较时文件名已经转成小写。
const PROTECTED_TOP_LEVEL_FILES: &[&str] = &[
    // 前端
    "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "package-lock.json",
    "npm-shrinkwrap.json", "yarn.lock", "bun.lockb", "deno.json", "deno.jsonc", "tsconfig.json",
    "jsconfig.json", "lerna.json", "nx.json", "turbo.json", "angular.json", "vercel.json",
    "netlify.toml", "manifest.json", "project.config.json",
    // Rust、Go
    "cargo.toml", "cargo.lock", "rust-toolchain", "rust-toolchain.toml", "clippy.toml",
    "rustfmt.toml", "go.mod", "go.sum", "go.work", "go.work.sum",
    // Python
    "requirements.txt", "constraints.txt", "pyproject.toml", "setup.cfg", "pipfile",
    "pipfile.lock", "poetry.lock", "uv.lock", "pdm.lock", "environment.yml", "environment.yaml",
    "tox.ini", "pytest.ini", "manifest.in",
    // Java、安卓
    "pom.xml", "build.xml", "ivy.xml", "gradle.properties", "gradlew", "mvnw",
    "androidmanifest.xml",
    // C、C++
    "cmakelists.txt", "cmakepresets.json", "cmakeuserpresets.json", "makefile", "gnumakefile",
    "makefile.am", "makefile.in", "configure", "configure.ac", "meson.build", "meson_options.txt",
    "conanfile.txt", "vcpkg.json", "sconstruct", "build.ninja", "compile_commands.json",
    "platformio.ini",
    // .NET
    "nuget.config", "packages.config", "global.json", "app.config", "web.config",
    "appsettings.json",
    // 其他语言
    "gemfile", "gemfile.lock", "rakefile", "podfile", "podfile.lock", "cartfile",
    "package.resolved", "composer.json", "composer.lock", "phpunit.xml", "mix.lock",
    "pubspec.yaml", "pubspec.lock",
    // 部署和自动化
    "dockerfile", "containerfile", "docker-compose.yml", "docker-compose.yaml", "compose.yml",
    "compose.yaml", "jenkinsfile", "vagrantfile", "procfile", "justfile", "taskfile.yml",
    "azure-pipelines.yml", "mkdocs.yml",
    // 说明和许可：很多文件夹都有，不能拿来判断“这是个项目”，见 COMMON_FILES
    "readme.md", "license", "third_party_licenses.md",
];

/// 上面名单里哪儿都可能有的，光有它们不算代码项目。
const COMMON_FILES: &[&str] = &["readme.md", "license", "third_party_licenses.md"];

/// 名字中间会变的工程文件：requirements-dev.txt、tsconfig.node.json、Dockerfile.prod。
const PROTECTED_NAME_SHAPES: &[(&str, &str)] = &[
    ("requirements-", ".txt"),
    ("requirements_", ".txt"),
    ("tsconfig.", ".json"),
    ("appsettings.", ".json"),
    ("docker-compose.", ".yml"),
    ("docker-compose.", ".yaml"),
    ("dockerfile.", ""),
];

/// 名字随便起、靠扩展名认的工程文件（VS、Keil、CubeMX、Dev-C++、Qt、Gradle 等）。
const PROJECT_EXTS: &[&str] = &[
    "sln", "slnx", "csproj", "vbproj", "fsproj", "vcxproj", "vcproj", "dsw", "dsp", "gradle",
    "sbt", "pro", "qbs", "uproject", "godot", "ino", "cabal", "gemspec", "podspec", "nuspec",
    "code-workspace", "uvproj", "uvprojx", "ioc", "ewp", "eww", "dev", "cbp",
];

/// 源代码。classify_extension 只认最常见的几种，这些没认出来的会被当成“其他”搬走。
const SOURCE_EXTS: &[&str] = &[
    "py", "c", "cpp", "h", "java", "go", "rs", "ts", "tsx", "jsx", "cc", "cxx", "hpp", "hh", "hxx",
    "cs", "vb", "fs", "kt", "kts", "swift", "rb", "php", "lua", "pl", "r", "m", "mm", "scala",
    "dart", "vue", "svelte", "ipynb", "asm", "s", "v", "sv", "vhd", "vhdl",
];
/// 跟着项目走的零碎：构建脚本、资源清单、论文的 LaTeX 源文件。
const PROTECTED_EXTS: &[&str] = &[
    "mjs", "cjs", "scss", "sass", "less", "bat", "cmd", "cmake", "mk", "mak", "props", "targets",
    "filters", "user", "lock", "rc", "resx", "qrc", "proto", "bazel", "tex", "bib", "cls", "sty",
];

/// 有这些文件夹就是代码项目。
const PROJECT_DIRS: &[&str] = &[".git", ".svn", ".hg", ".vs", "node_modules", ".venv"];

/// 项目和软件会按固定名字去读的设置文件。
const CONFIG_EXTS: &[&str] = &[
    "json", "yaml", "yml", "toml", "xml", "sql", "ini", "cfg", "conf", "config", "properties",
];
/// 免安装软件的零件。单独一个 exe 多半是下载来的安装包，照常归类。
const SOFTWARE_EXTS: &[&str] = &[
    "exe", "com", "dll", "ocx", "sys", "drv", "pyd", "pak", "asar", "bin", "dat", "db", "sqlite",
    "manifest", "mui", "lic", "ico", "jar", "pdb", "node",
];
/// 和 exe 放在一起，就说明这个 exe 不是安装包，而是装好能直接用的软件。
const SOFTWARE_COMPANION_EXTS: &[&str] = &["dll", "ocx", "pyd", "pak", "asar"];
const SOFTWARE_COMPANION_DIRS: &[&str] = &["_internal", "locales", "jre"];
/// 在代码项目里，不认识的文件都留在原处；这些除外，它们一看就是另外下载来的。
const DOWNLOAD_EXTS: &[&str] = &[
    "exe", "msi", "msix", "apk", "dmg", "iso", "deb", "rpm", "epub", "mobi", "azw3", "torrent",
];

const PROJECT_WARNING: &str = "这个文件夹看着像一个代码项目。项目自己的文件不会动，但图片、文档它可能也在用，挪了可能会出错。拿不准就先别归类。";
const SOFTWARE_WARNING: &str = "这个文件夹里像是放着一个能直接打开的软件。程序和它的设置不会动，但图片、文档它可能也在用，挪了可能会出错。拿不准就先别归类。";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CategoryStat {
    pub category: String,
    pub count: usize,
    pub bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalFileItem {
    pub rel_path: String,
    pub bytes: u64,
    pub modified_epoch: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceOverview {
    pub root: String,
    pub total_files: usize,
    pub total_bytes: u64,
    pub truncated: bool,
    pub by_category: Vec<CategoryStat>,
    pub largest_files: Vec<LocalFileItem>,
    pub recent_files: Vec<LocalFileItem>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatch {
    pub rel_path: String,
    pub line: usize,
    pub snippet: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizeMove {
    pub from_rel: String,
    pub to_rel: String,
    pub category: String,
    /// 对整个文件夹的提醒。方案是一个列表，没有别处可放，就只挂在第一条上
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizeApplyResult {
    pub moved: usize,
    pub skipped: Vec<String>,
    /// 现在能撤销的那次归类；没有就不带这一项
    #[serde(skip_serializing_if = "Option::is_none")]
    pub undo: Option<UndoInfo>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoInfo {
    pub count: usize,
    pub at_epoch: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizeUndoResult {
    pub restored: usize,
    pub skipped: Vec<String>,
    /// 还能再试的（比如正被别的程序打开着），留着下次撤销
    #[serde(skip_serializing_if = "Option::is_none")]
    pub undo: Option<UndoInfo>,
}

/// 每个文件夹只记最近一次归类，最多记这么多个文件夹。
const MAX_UNDO_FOLDERS: usize = 20;
/// 记录是“读出来、改、写回去”，归类和撤销不能同时进行。
static UNDO_FILE: Mutex<()> = Mutex::new(());

/// 文件夹的真实路径 → 在它里面做的最近一次归类。
type UndoStore = BTreeMap<String, UndoRecord>;

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct UndoRecord {
    /// 文件多时界面会分几批搬，同一次的几批要记在一起
    run_id: Option<String>,
    at_epoch: u64,
    moves: Vec<UndoMove>,
    /// 这次归类时新建的归档文件夹
    created_dirs: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UndoMove {
    from_rel: String,
    to_rel: String,
}

impl UndoRecord {
    fn info(&self) -> Option<UndoInfo> {
        (!self.moves.is_empty()).then_some(UndoInfo {
            count: self.moves.len(),
            at_epoch: self.at_epoch,
        })
    }
}

fn strip_win_verbatim(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(s) = path.to_str() {
            if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
                return PathBuf::from(format!(r"\\{rest}"));
            }
            if let Some(rest) = s.strip_prefix(r"\\?\") {
                return PathBuf::from(rest);
            }
        }
    }
    path.to_path_buf()
}

fn resolve_workspace_root(
    state: &OfficeState,
    workspace_path: Option<String>,
) -> Result<PathBuf, String> {
    // 已授权的工作目录：当前连着的那个，以及上次用户亲自选过并连上的那个
    let authorised: Vec<String> = lock(&state.active)
        .as_ref()
        .map(|runtime| runtime.path.clone())
        .into_iter()
        .chain(lock(&state.last_workspace).clone())
        .collect();
    pick_authorised_root(workspace_path.as_deref(), &authorised)
}

/// 前端传来的目录必须就是已授权的工作目录之一（按真实路径比较），
/// 不能借这几个本地工具去读、去搬任意别的文件夹。
fn pick_authorised_root(requested: Option<&str>, authorised: &[String]) -> Result<PathBuf, String> {
    let Some(first) = authorised.first() else {
        return Err("请先选一个文件夹".into());
    };
    let candidate = requested
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(first);
    let canonical = fs::canonicalize(Path::new(candidate)).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            "这个文件夹找不到了，可能被移动或删除了，请重新选一个".to_string()
        } else {
            format!("打不开这个文件夹：{e}")
        }
    })?;
    if !canonical.is_dir() {
        return Err("这个文件夹的位置不对，请重新选一个".into());
    }
    let allowed = authorised
        .iter()
        .filter_map(|p| fs::canonicalize(Path::new(p)).ok())
        .any(|p| p == canonical);
    if !allowed {
        return Err("这些工具只能在选好的文件夹里用".into());
    }
    Ok(canonical)
}

/// 系统给的出错原因是英文或带错误码，换成用户知道怎么办的话。
fn friendly_io(e: &std::io::Error) -> String {
    #[cfg(windows)]
    if matches!(e.raw_os_error(), Some(32 | 33)) {
        return "正被别的程序打开着，关掉它再试".into();
    }
    match e.kind() {
        std::io::ErrorKind::NotFound => "已经不在原来的位置了".into(),
        std::io::ErrorKind::PermissionDenied => "没有权限动它，或者它正被别的程序占着".into(),
        std::io::ErrorKind::AlreadyExists => "那边已经有同名文件了".into(),
        _ => format!("系统没让动：{e}"),
    }
}

/// Windows 上不能当文件名用的名字：带冒号的（会写进文件的隐藏部分）、结尾是点或空格的、
/// CON、NUL 这类保留名。这样的名字搬过去以后，在文件资源管理器里打不开也删不掉。
fn is_windows_unsafe_name(name: &str) -> bool {
    if name.ends_with(['.', ' ']) || name.contains([':', '*', '?', '"', '<', '>', '|', '\\', '/']) {
        return true;
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    let numbered = |prefix: &str| {
        stem.strip_prefix(prefix)
            .is_some_and(|n| n.len() == 1 && n.chars().all(|c| ('1'..='9').contains(&c)))
    };
    matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL") || numbered("COM") || numbered("LPT")
}

fn validate_clean_relative(rel: &str) -> Result<PathBuf, String> {
    if rel.trim().is_empty() || rel.contains('\0') {
        return Err("只能用选好的文件夹里的文件".into());
    }
    let path = Path::new(rel);
    if path.is_absolute() {
        return Err("只能用选好的文件夹里的文件".into());
    }
    let mut clean = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            _ => return Err("只能用选好的文件夹里的文件".into()),
        }
    }
    if clean.as_os_str().is_empty() {
        return Err("没有指定文件".into());
    }
    Ok(clean)
}

fn resolve_confined_existing(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let clean = validate_clean_relative(rel)?;
    let joined = root.join(clean);
    let canonical = fs::canonicalize(&joined).map_err(|e| friendly_io(&e))?;
    if !canonical.starts_with(root) {
        return Err("为了安全，小黑不会动选好的文件夹以外的东西".into());
    }
    Ok(canonical)
}

/// 「在文件资源管理器里打开」传来的 "." 就是选好的文件夹本身。
fn resolve_open_target(root: &Path, rel: &str) -> Result<PathBuf, String> {
    if rel == "." {
        return Ok(root.to_path_buf());
    }
    resolve_confined_existing(root, rel)
}

fn resolve_confined_new_dest(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let clean = validate_clean_relative(rel)?;
    let mut current = root.to_path_buf();
    let parts: Vec<_> = clean.components().collect();
    for (idx, part) in parts.iter().enumerate() {
        current.push(part.as_os_str());
        let is_last = idx + 1 == parts.len();
        // 用 symlink_metadata：断掉的链接 exists() 是 false，但改名过去会把它顶掉
        if fs::symlink_metadata(&current).is_ok() {
            if is_last {
                return Err("那边已经有同名文件了".into());
            }
            let canon = fs::canonicalize(&current).map_err(|e| friendly_io(&e))?;
            if !canon.starts_with(root) {
                return Err("为了安全，小黑不会动选好的文件夹以外的东西".into());
            }
            if !canon.is_dir() {
                return Err("那边有个同名的东西，但不是文件夹".into());
            }
        }
    }
    Ok(current)
}

fn rel_display(root: &Path, full: &Path) -> String {
    full.strip_prefix(root)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default()
}

fn classify_extension(ext_lower: &str) -> &'static str {
    match ext_lower {
        "md" | "txt" | "doc" | "docx" | "pdf" | "rtf" | "ppt" | "pptx" | "wps" => "文档",
        "csv" | "tsv" | "xls" | "xlsx" | "json" | "yaml" | "yml" | "toml" | "xml" | "sql" => {
            "表格与数据"
        }
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "svg" | "bmp" | "ico" | "psd" => "图片",
        "mp3" | "wav" | "flac" | "aac" | "ogg" | "mp4" | "mkv" | "mov" | "avi" => "音视频",
        "zip" | "7z" | "rar" | "tar" | "gz" | "xz" => "压缩包",
        "rs" | "ts" | "tsx" | "js" | "jsx" | "py" | "go" | "java" | "c" | "cpp" | "h"
        | "css" | "html" | "sh" | "ps1" => "代码与脚本",
        _ => "其他",
    }
}

fn is_probably_text_ext(ext_lower: &str) -> bool {
    matches!(
        ext_lower,
        "txt"
            | "md"
            | "rs"
            | "ts"
            | "tsx"
            | "js"
            | "jsx"
            | "mjs"
            | "cjs"
            | "json"
            | "toml"
            | "yaml"
            | "yml"
            | "csv"
            | "tsv"
            | "xml"
            | "html"
            | "css"
            | "py"
            | "go"
            | "java"
            | "c"
            | "cpp"
            | "h"
            | "hpp"
            | "sql"
            | "sh"
            | "ps1"
            | "log"
            | "ini"
            | "env"
            | "gitignore"
    )
}

fn compute_overview(root: &Path) -> WorkspaceOverview {
    let mut stack = vec![root.to_path_buf()];
    let mut total_files = 0usize;
    let mut total_bytes = 0u64;
    let mut truncated = false;
    let mut cat_map: BTreeMap<&'static str, (usize, u64)> = BTreeMap::new();
    let mut all_files: Vec<LocalFileItem> = Vec::new();

    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            let path = entry.path();
            if ft.is_dir() {
                if SKIP_DIRS
                    .iter()
                    .any(|skip| name_str.eq_ignore_ascii_case(skip))
                {
                    continue;
                }
                stack.push(path);
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            if total_files >= MAX_OVERVIEW_FILES {
                truncated = true;
                break;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            let len = meta.len();
            let modified_epoch = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |d| d.as_secs());
            let ext = path
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let cat = classify_extension(&ext);
            let slot = cat_map.entry(cat).or_insert((0, 0));
            slot.0 += 1;
            slot.1 = slot.1.saturating_add(len);
            total_files += 1;
            total_bytes = total_bytes.saturating_add(len);
            all_files.push(LocalFileItem {
                rel_path: rel_display(root, &path),
                bytes: len,
                modified_epoch,
            });
        }
        if truncated {
            break;
        }
    }

    let mut by_category: Vec<CategoryStat> = cat_map
        .into_iter()
        .map(|(category, (count, bytes))| CategoryStat {
            category: category.to_string(),
            count,
            bytes,
        })
        .collect();
    by_category.sort_by_key(|s| std::cmp::Reverse(s.count));

    all_files.sort_by_key(|f| std::cmp::Reverse(f.bytes));
    let largest_files = all_files
        .iter()
        .take(5)
        .map(|f| LocalFileItem {
            rel_path: f.rel_path.clone(),
            bytes: f.bytes,
            modified_epoch: f.modified_epoch,
        })
        .collect();

    all_files.sort_by_key(|f| std::cmp::Reverse(f.modified_epoch));
    let recent_files = all_files.into_iter().take(8).collect();

    WorkspaceOverview {
        root: strip_win_verbatim(root).to_string_lossy().into_owned(),
        total_files,
        total_bytes,
        truncated,
        by_category,
        largest_files,
        recent_files,
    }
}

/// 读出文本：UTF-8、记事本存的 UTF-16，以及 Windows 上老的中文编码（GBK）。
/// 只认 UTF-8 的话，记事本和老软件存的中文 txt 会一直说“没找到”。
fn decode_text(bytes: &[u8]) -> Option<std::borrow::Cow<'_, str>> {
    let utf16 = |rest: &[u8], unit: fn([u8; 2]) -> u16| {
        let units: Vec<u16> = rest
            .chunks(2)
            .filter_map(|b| Some(unit([*b.first()?, *b.get(1)?])))
            .collect();
        Some(std::borrow::Cow::Owned(String::from_utf16_lossy(&units)))
    };
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        return utf16(rest, u16::from_le_bytes);
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        return utf16(rest, u16::from_be_bytes);
    }
    let bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    if bytes.contains(&0) {
        return None;
    }
    match std::str::from_utf8(bytes) {
        Ok(text) => Some(text.into()),
        Err(_) => decode_gbk(bytes).map(Into::into),
    }
}

#[cfg(windows)]
fn decode_gbk(bytes: &[u8]) -> Option<String> {
    use windows::Win32::Globalization::{MultiByteToWideChar, MULTI_BYTE_TO_WIDE_CHAR_FLAGS};
    // 54936 是 GB18030，包含 GBK 和 GB2312
    const GB18030: u32 = 54936;
    if bytes.is_empty() {
        return None;
    }
    unsafe {
        let flags = MULTI_BYTE_TO_WIDE_CHAR_FLAGS(0);
        let len = MultiByteToWideChar(GB18030, flags, bytes, None);
        let mut wide = vec![0u16; usize::try_from(len).ok().filter(|n| *n > 0)?];
        let written = MultiByteToWideChar(GB18030, flags, bytes, Some(&mut wide));
        wide.truncate(usize::try_from(written).ok().filter(|n| *n > 0)?);
        Some(String::from_utf16_lossy(&wide))
    }
}

#[cfg(not(windows))]
fn decode_gbk(_bytes: &[u8]) -> Option<String> {
    None
}

fn search_workspace(
    root: &Path,
    query: &str,
    ext_filter: Option<&str>,
) -> Result<Vec<SearchMatch>, String> {
    let needle = query.trim();
    if needle.is_empty() || needle.chars().count() > 120 {
        return Err("要找的文字请写 1 到 120 个字".into());
    }
    let needle_lower = needle.to_lowercase();
    let ext_want = ext_filter
        .map(|s| s.trim().trim_start_matches('.').to_ascii_lowercase())
        .filter(|s| !s.is_empty());

    let mut stack = vec![root.to_path_buf()];
    let mut scanned_files = 0usize;
    let mut matches = Vec::new();
    let mut buf = Vec::new();

    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            let path = entry.path();
            if ft.is_dir() {
                if !SKIP_DIRS
                    .iter()
                    .any(|skip| name_str.eq_ignore_ascii_case(skip))
                {
                    stack.push(path);
                }
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            let ext = path
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if let Some(want) = &ext_want {
                if &ext != want {
                    continue;
                }
            } else if !is_probably_text_ext(&ext) {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.len() > MAX_SEARCH_FILE_BYTES {
                continue;
            }
            scanned_files += 1;
            if scanned_files > MAX_SEARCH_FILES {
                return Ok(matches);
            }
            buf.clear();
            let Ok(mut file) = fs::File::open(&path) else {
                continue;
            };
            if file
                .by_ref()
                .take(MAX_SEARCH_FILE_BYTES)
                .read_to_end(&mut buf)
                .is_err()
            {
                continue;
            }
            let Some(text) = decode_text(&buf) else {
                continue;
            };
            let rel = rel_display(root, &path);
            for (idx, line) in text.lines().enumerate() {
                if line.to_lowercase().contains(&needle_lower) {
                    let snippet: String = line.trim().chars().take(180).collect();
                    matches.push(SearchMatch {
                        rel_path: rel.clone(),
                        line: idx + 1,
                        snippet,
                    });
                    if matches.len() >= MAX_SEARCH_MATCHES {
                        return Ok(matches);
                    }
                }
            }
        }
    }
    Ok(matches)
}

/// 归档文件夹里已经有同名文件时，依次试 `名字 (2).扩展名`、`名字 (3).扩展名`……，绝不覆盖。
fn numbered_candidates(name: &str) -> impl Iterator<Item = String> + '_ {
    let (stem, ext) = match name.rfind('.') {
        Some(idx) if idx > 0 => (&name[..idx], &name[idx..]),
        _ => (name, ""),
    };
    std::iter::once(name.to_owned()).chain((2..=99).map(move |n| format!("{stem} ({n}){ext}")))
}

/// 归档目标只能是第一层那几个 `整理归档-类别` 文件夹里的一个文件，不能借“整理”把文件挪进别处。
fn is_archive_target(to_rel: &str) -> bool {
    let Ok(clean) = validate_clean_relative(to_rel) else {
        return false;
    };
    let mut parts = clean.components().filter_map(|c| c.as_os_str().to_str());
    let (Some(folder), Some(name), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    folder
        .strip_prefix(ARCHIVE_PREFIX)
        .is_some_and(|category| CATEGORIES.contains(&category))
        && !is_windows_unsafe_name(name)
}

/// 归类时不该动的文件，见 LEAVE_ALONE_FILES。
fn leave_alone(lower_name: &str, ext: &str) -> bool {
    lower_name.starts_with('.')
        || lower_name.starts_with("~$")
        || PROTECTED_TOP_LEVEL_FILES.contains(&lower_name)
        || PROTECTED_NAME_SHAPES
            .iter()
            .any(|(head, tail)| lower_name.starts_with(head) && lower_name.ends_with(tail))
        || [PROJECT_EXTS, SOURCE_EXTS, PROTECTED_EXTS]
            .iter()
            .any(|exts| exts.contains(&ext))
        || LEAVE_ALONE_FILES.contains(&lower_name)
        || LEAVE_ALONE_EXTS.contains(&ext)
}

/// 选中的文件夹看着像什么。像项目或软件时，里面更多的文件要留在原处。
#[derive(Clone, Copy, Default)]
struct FolderKind {
    project: bool,
    software: bool,
}

impl FolderKind {
    /// 两个参数都是第一层的名字，已经转成小写
    fn detect(files: &[String], dirs: &[String]) -> Self {
        let has_dir = |name: &str| dirs.iter().any(|d| d == name);
        let count_ext = |exts: &[&str]| files.iter().filter(|f| exts.contains(&ext_of(f))).count();
        let sources = count_ext(SOURCE_EXTS);
        let project = PROJECT_DIRS.iter().any(|d| has_dir(d))
            || count_ext(PROJECT_EXTS) > 0
            || files.iter().any(|f| {
                PROTECTED_TOP_LEVEL_FILES.contains(&f.as_str()) && !COMMON_FILES.contains(&f.as_str())
            })
            // 没有工程文件的小作业：源代码占了不少才算，「下载」里夹着几个不算
            || (sources >= 3 && sources * 3 >= files.len());
        let mut exes = files.iter().filter_map(|f| f.strip_suffix(".exe")).peekable();
        let software = exes.peek().is_some()
            && (count_ext(SOFTWARE_COMPANION_EXTS) > 0
                || SOFTWARE_COMPANION_DIRS.iter().any(|d| has_dir(d))
                || exes.any(|stem| {
                    has_dir(&format!("{stem}_data"))
                        || files.iter().any(|f| {
                            f.strip_prefix(stem)
                                .and_then(|rest| rest.strip_prefix('.'))
                                .is_some_and(|ext| {
                                    ext == "exe.config" || ext == "dat" || CONFIG_EXTS.contains(&ext)
                                })
                        })
                }));
        Self { project, software }
    }

    fn keeps(self, lower_name: &str, ext: &str, category: &str) -> bool {
        if !self.project && !self.software {
            return false;
        }
        let stem = lower_name.split('.').next().unwrap_or("");
        CONFIG_EXTS.contains(&ext)
            || matches!(stem, "readme" | "license" | "licence" | "copying" | "notice" | "changelog" | "robots")
            || (self.software && SOFTWARE_EXTS.contains(&ext))
            || (self.project && category == "其他" && !DOWNLOAD_EXTS.contains(&ext))
    }

    fn warning(self) -> Option<&'static str> {
        if self.project {
            Some(PROJECT_WARNING)
        } else {
            self.software.then_some(SOFTWARE_WARNING)
        }
    }
}

fn ext_of(name: &str) -> &str {
    Path::new(name).extension().and_then(|s| s.to_str()).unwrap_or("")
}

#[cfg(windows)]
fn is_hidden_or_system(entry: &fs::DirEntry) -> bool {
    use std::os::windows::fs::MetadataExt;
    // FILE_ATTRIBUTE_HIDDEN 0x2，FILE_ATTRIBUTE_SYSTEM 0x4
    entry
        .metadata()
        .is_ok_and(|meta| meta.file_attributes() & 0x6 != 0)
}

#[cfg(not(windows))]
fn is_hidden_or_system(_entry: &fs::DirEntry) -> bool {
    false
}

/// 改名过去，但那边已经有同名文件时一定失败。std 的 rename 在 Windows 上会直接盖掉，
/// 检查完到搬过去之间，如果正好有别的程序放进来一个同名文件，就会被盖没。
#[cfg(windows)]
fn move_without_overwrite(src: &Path, dest: &Path) -> std::io::Result<()> {
    use windows::{
        core::HSTRING,
        Win32::Storage::FileSystem::{MoveFileExW, MOVE_FILE_FLAGS},
    };
    unsafe {
        MoveFileExW(
            &HSTRING::from(src.as_os_str()),
            &HSTRING::from(dest.as_os_str()),
            MOVE_FILE_FLAGS(0),
        )
    }
    // HRESULT_FROM_WIN32 的低 16 位就是原来的系统错误码
    .map_err(|e| std::io::Error::from_raw_os_error(e.code().0 & 0xFFFF))
}

#[cfg(not(windows))]
fn move_without_overwrite(src: &Path, dest: &Path) -> std::io::Result<()> {
    fs::rename(src, dest)
}

fn preview_organize(root: &Path) -> Result<Vec<OrganizeMove>, String> {
    let mut plan = Vec::new();
    // 方案里已经占掉的名字：`a.md` 改叫 `a (2).md` 时，不能和本来就叫 `a (2).md` 的撞上
    let mut taken = std::collections::HashSet::new();
    let entries =
        fs::read_dir(root).map_err(|e| format!("读不了这个文件夹（{}）", friendly_io(&e)))?;
    // 先把第一层看全，才知道这是普通文件夹，还是一个项目、一个软件
    let mut files = Vec::new();
    let mut lower_files = Vec::new();
    let mut lower_dirs = Vec::new();
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        let lower_name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if ft.is_dir() {
            lower_dirs.push(lower_name);
        } else if ft.is_file() && !ft.is_symlink() {
            files.push(entry);
            lower_files.push(lower_name);
        }
    }
    let kind = FolderKind::detect(&lower_files, &lower_dirs);
    for (entry, lower_name) in files.iter().zip(&lower_files) {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let ext = ext_of(lower_name);
        if leave_alone(lower_name, ext) || is_hidden_or_system(entry) {
            continue;
        }
        let category = classify_extension(ext);
        if category == "代码与脚本" || kind.keeps(lower_name, ext, category) {
            continue;
        }
        let target_folder = format!("{ARCHIVE_PREFIX}{category}");
        let Some(to_rel) = numbered_candidates(&name_str)
            .map(|name| format!("{target_folder}/{name}"))
            .find(|to_rel| {
                is_archive_target(to_rel)
                    && !taken.contains(&to_rel.to_lowercase())
                    && resolve_confined_new_dest(root, to_rel).is_ok()
            })
        else {
            continue;
        };
        taken.insert(to_rel.to_lowercase());
        plan.push(OrganizeMove {
            from_rel: name_str.into_owned(),
            to_rel,
            category: category.to_string(),
            warning: None,
        });
    }
    plan.sort_by(|a, b| a.to_rel.cmp(&b.to_rel));
    if let Some(first) = plan.first_mut() {
        first.warning = kind.warning().map(Into::into);
    }
    Ok(plan)
}

/// 归类，并把搬了什么记进 `store`，之后可以撤销。
/// 先记后搬：搬到一半小黑被关掉、电脑断电，重开以后也能把已经搬走的放回来。
fn apply_organize(
    store: &Path,
    root: &Path,
    moves: &[OrganizeMove],
    run_id: Option<String>,
) -> Result<OrganizeApplyResult, String> {
    if moves.len() > 200 {
        return Err("一次最多归类 200 个文件，请分几次来".into());
    }
    let _one_at_a_time = lock(&UNDO_FILE);
    let before: UndoStore = read_json(store).unwrap_or_default();
    let key = undo_key(root);
    // 同一次归类的后面几批接着记；新的一次把旧的顶掉
    let base = before
        .get(&key)
        .filter(|old| run_id.is_some() && old.run_id == run_id)
        .cloned()
        .unwrap_or_else(|| UndoRecord {
            run_id,
            at_epoch: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |d| d.as_secs()),
            ..UndoRecord::default()
        });
    let mut new_dirs: Vec<String> = Vec::new();
    for folder in moves
        .iter()
        .filter(|m| is_archive_target(&m.to_rel))
        .filter_map(|m| m.to_rel.split(['/', '\\']).next())
    {
        if !new_dirs.iter().any(|d| d == folder) && fs::symlink_metadata(root.join(folder)).is_err() {
            new_dirs.push(folder.to_owned());
        }
    }
    let mut planned = base.clone();
    planned.moves.extend(moves.iter().map(UndoMove::from));
    planned.created_dirs.extend(new_dirs.iter().cloned());
    let mut all = before.clone();
    all.insert(key.clone(), planned);
    drop_oldest_records(&mut all);
    write_json(store, &all).map_err(|_| {
        "没法记下搬了哪些文件，怕之后放不回去，所以没有动。可能是磁盘满了，腾点地方再试"
            .to_string()
    })?;

    let (done, skipped) = move_into_archive(root, moves);

    // 只留真的搬成了的。一个都没搬成的话，之前那次归类仍然可以撤销
    let mut record = base;
    let moved = done.len();
    record.moves.extend(done);
    new_dirs.retain(|dir| !remove_if_empty_archive(root, dir));
    record.created_dirs.extend(new_dirs);
    if record.moves.is_empty() {
        all = before;
    } else {
        all.insert(key.clone(), record);
    }
    // 这一步没写成也不要紧：记录里多出来的那几条，撤销时会发现文件本来就在原处
    let _ = write_json(store, &all);
    Ok(OrganizeApplyResult {
        moved,
        skipped,
        undo: all.get(&key).and_then(UndoRecord::info),
    })
}

impl From<&OrganizeMove> for UndoMove {
    fn from(item: &OrganizeMove) -> Self {
        Self {
            from_rel: item.from_rel.clone(),
            to_rel: item.to_rel.clone(),
        }
    }
}

fn move_into_archive(root: &Path, moves: &[OrganizeMove]) -> (Vec<UndoMove>, Vec<String>) {
    let mut done = Vec::new();
    let mut skipped = Vec::new();
    for item in moves {
        // 预览以后被换成了链接：搬过去的会是链接指着的那个文件，不是用户看到的这个
        if fs::symlink_metadata(root.join(&item.from_rel)).is_ok_and(|m| m.file_type().is_symlink())
        {
            skipped.push(format!("{}（不是普通文件）", item.from_rel));
            continue;
        }
        let src = match resolve_confined_existing(root, &item.from_rel) {
            Ok(p) if p.parent() == Some(root) && p.is_file() => p,
            Ok(_) => {
                skipped.push(format!("{}（不在文件夹第一层，或不是普通文件）", item.from_rel));
                continue;
            }
            Err(err) => {
                skipped.push(format!("{}（{err}）", item.from_rel));
                continue;
            }
        };
        if !is_archive_target(&item.to_rel) {
            skipped.push(format!("{}（只能归档到“整理归档-”文件夹里）", item.from_rel));
            continue;
        }
        let dest = match resolve_confined_new_dest(root, &item.to_rel) {
            Ok(p) => p,
            Err(err) => {
                skipped.push(format!("{}（{err}）", item.from_rel));
                continue;
            }
        };
        if let Some(parent) = dest.parent() {
            if let Err(err) = fs::create_dir_all(parent) {
                skipped.push(format!(
                    "{}（归档文件夹没建成：{}）",
                    item.from_rel,
                    friendly_io(&err)
                ));
                continue;
            }
        }
        match move_without_overwrite(&src, &dest) {
            Ok(()) => done.push(item.into()),
            Err(err) => skipped.push(format!("{}（{}）", item.from_rel, friendly_io(&err))),
        }
    }
    (done, skipped)
}

fn undo_key(root: &Path) -> String {
    strip_win_verbatim(root).to_string_lossy().into_owned()
}

fn drop_oldest_records(all: &mut UndoStore) {
    while all.len() > MAX_UNDO_FOLDERS {
        let Some(oldest) = all
            .iter()
            .min_by_key(|(_, record)| record.at_epoch)
            .map(|(key, _)| key.clone())
        else {
            return;
        };
        all.remove(&oldest);
    }
}

/// 只删归档文件夹，而且只删空的。换成了链接的不碰：删掉的会是用户自己放的链接。
fn remove_if_empty_archive(root: &Path, folder: &str) -> bool {
    let ours = folder
        .strip_prefix(ARCHIVE_PREFIX)
        .is_some_and(|category| CATEGORIES.contains(&category));
    let path = root.join(folder);
    ours && fs::symlink_metadata(&path).is_ok_and(|m| m.is_dir() && !m.file_type().is_symlink())
        && fs::remove_dir(&path).is_ok()
}

enum Restore {
    Done,
    /// 本来就在原处：用户自己搬回来了，或者当时没搬成
    AlreadyBack,
    /// 没什么可放回的了，不用再记着
    Gone(String),
    /// 这次放不回去，处理好以后还能再撤销
    Blocked(String),
}

/// 记录文件可能被改坏，里面每个路径都当成不可信的重新检查一遍：
/// 只能从归档文件夹搬回第一层，两头都不能出选中的文件夹。
fn restore_one(root: &Path, item: &UndoMove) -> Restore {
    let bad_record = || Restore::Gone("记录对不上，没有动".into());
    if !is_archive_target(&item.to_rel) || is_windows_unsafe_name(&item.from_rel) {
        return bad_record();
    }
    // 上面已经挡掉了斜杠，再确认它是一个普通名字，不是 “..”
    let Ok(name) = validate_clean_relative(&item.from_rel) else {
        return bad_record();
    };
    let original = root.join(name);
    let original_taken = fs::symlink_metadata(&original).is_ok();
    let archived = root.join(&item.to_rel);
    match fs::symlink_metadata(&archived) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return if original_taken {
                Restore::AlreadyBack
            } else {
                Restore::Gone("归档文件夹里找不到它了，可能改了名、挪走或删掉了".into())
            };
        }
        Err(e) => return Restore::Blocked(friendly_io(&e)),
        Ok(meta) if !meta.is_file() || meta.file_type().is_symlink() => {
            return Restore::Gone("已经不是原来那个文件了".into());
        }
        Ok(_) => {}
    }
    // 归档文件夹本身被换成了指向别处的链接时，会在这里挡下来
    let src = match resolve_confined_existing(root, &item.to_rel) {
        Ok(path) => path,
        Err(err) => return Restore::Blocked(err),
    };
    let taken = || Restore::Blocked("原来的位置已经有同名文件了，没有覆盖它".into());
    if original_taken {
        return taken();
    }
    match move_without_overwrite(&src, &original) {
        Ok(()) => Restore::Done,
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => taken(),
        Err(e) => Restore::Blocked(friendly_io(&e)),
    }
}

fn undo_info(store: &Path, root: &Path) -> Option<UndoInfo> {
    let _one_at_a_time = lock(&UNDO_FILE);
    read_json::<UndoStore>(store)?.get(&undo_key(root))?.info()
}

/// 把最近一次归类搬走的文件放回原处。
fn undo_organize(store: &Path, root: &Path) -> Result<OrganizeUndoResult, String> {
    let _one_at_a_time = lock(&UNDO_FILE);
    let mut all: UndoStore = read_json(store).unwrap_or_default();
    let key = undo_key(root);
    let mut record = all
        .remove(&key)
        .filter(|record| !record.moves.is_empty())
        .ok_or("这个文件夹没有可以撤销的归类")?;
    let mut restored = 0usize;
    let mut skipped = Vec::new();
    let mut left = Vec::new();
    for item in std::mem::take(&mut record.moves) {
        // 改过名字才归进去的（比如加了 “(2)”），也按原来的名字说
        match restore_one(root, &item) {
            Restore::Done => restored += 1,
            Restore::AlreadyBack => {}
            Restore::Gone(why) => skipped.push(format!("{}（{why}）", item.from_rel)),
            Restore::Blocked(why) => {
                skipped.push(format!("{}（{why}）", item.from_rel));
                left.push(item);
            }
        }
    }
    record
        .created_dirs
        .retain(|dir| !remove_if_empty_archive(root, dir));
    record.moves = left;
    let undo = record.info();
    if undo.is_some() {
        all.insert(key, record);
    }
    // 没写成也不要紧：再撤销一次，会发现文件都已经在原处
    let _ = write_json(store, &all);
    Ok(OrganizeUndoResult {
        restored,
        skipped,
        undo,
    })
}

// 这几个都要翻硬盘，文件多时要好几秒。加 (async) 让它们在后台线程跑，
// 不然占着主线程，小黑和所有窗口会一起卡住。
#[tauri::command(async)]
pub fn office_local_overview(
    window: WebviewWindow,
    state: State<'_, OfficeState>,
    workspace_path: Option<String>,
) -> Result<WorkspaceOverview, String> {
    office_only(&window)?;
    let root = resolve_workspace_root(&state, workspace_path)?;
    Ok(compute_overview(&root))
}

#[tauri::command(async)]
pub fn office_local_search(
    window: WebviewWindow,
    state: State<'_, OfficeState>,
    workspace_path: Option<String>,
    query: String,
    ext_filter: Option<String>,
) -> Result<Vec<SearchMatch>, String> {
    office_only(&window)?;
    let root = resolve_workspace_root(&state, workspace_path)?;
    search_workspace(&root, &query, ext_filter.as_deref())
}

#[tauri::command(async)]
pub fn office_local_organize_preview(
    window: WebviewWindow,
    state: State<'_, OfficeState>,
    workspace_path: Option<String>,
) -> Result<Vec<OrganizeMove>, String> {
    office_only(&window)?;
    let root = resolve_workspace_root(&state, workspace_path)?;
    preview_organize(&root)
}

#[tauri::command(async)]
pub fn office_local_organize_apply(
    window: WebviewWindow,
    state: State<'_, OfficeState>,
    workspace_path: Option<String>,
    moves: Vec<OrganizeMove>,
    run_id: Option<String>,
) -> Result<OrganizeApplyResult, String> {
    office_only(&window)?;
    let root = resolve_workspace_root(&state, workspace_path)?;
    apply_organize(&undo_store(&state), &root, &moves, run_id)
}

fn undo_store(state: &OfficeState) -> PathBuf {
    state.dir.join("organize-undo.json")
}

/// 这个文件夹现在有没有能撤销的归类。重启小黑、换回这个文件夹时，界面靠它把撤销按钮找回来。
#[tauri::command(async)]
pub fn office_local_organize_undo_info(
    window: WebviewWindow,
    state: State<'_, OfficeState>,
    workspace_path: Option<String>,
) -> Result<Option<UndoInfo>, String> {
    office_only(&window)?;
    let root = resolve_workspace_root(&state, workspace_path)?;
    Ok(undo_info(&undo_store(&state), &root))
}

#[tauri::command(async)]
pub fn office_local_organize_undo(
    window: WebviewWindow,
    state: State<'_, OfficeState>,
    workspace_path: Option<String>,
) -> Result<OrganizeUndoResult, String> {
    office_only(&window)?;
    let root = resolve_workspace_root(&state, workspace_path)?;
    undo_organize(&undo_store(&state), &root)
}

#[tauri::command]
pub fn office_open_workspace_item(
    window: WebviewWindow,
    state: State<'_, OfficeState>,
    workspace_path: Option<String>,
    rel_path: String,
) -> Result<(), String> {
    office_only(&window)?;
    let root = resolve_workspace_root(&state, workspace_path)?;
    let target = resolve_open_target(&root, &rel_path)?;
    let clean = strip_win_verbatim(&target);
    #[cfg(windows)]
    {
        let root_env = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
        let explorer = PathBuf::from(root_env).join("explorer.exe");
        // 资源管理器自己解析命令行：引号只能包住路径，包住整个 /select 参数时，
        // 名字带空格的文件会选不中，跳到别的文件夹去
        let arg = if clean.is_file() {
            format!("/select,\"{}\"", clean.display())
        } else {
            format!("\"{}\"", clean.display())
        };
        use std::os::windows::process::CommandExt;
        std::process::Command::new(explorer)
            .raw_arg(arg)
            .spawn()
            .map_err(|e| format!("打不开文件资源管理器：{e}"))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = clean;
        Err("这个功能目前只支持 Windows".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> Self {
            let p = std::env::temp_dir().join(format!("xiaohei-local-tools-{}", Uuid::new_v4()));
            fs::create_dir_all(&p).unwrap();
            Self(p)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// 不关心撤销的测试用这个；走的仍然是真正带记录的那条路
    fn apply_organize(root: &Path, moves: &[OrganizeMove]) -> Result<OrganizeApplyResult, String> {
        let elsewhere = TempDir::new();
        super::apply_organize(&elsewhere.0.join("undo.json"), root, moves, None)
    }

    #[test]
    fn second_organize_numbers_same_named_files_instead_of_skipping() {
        let dir = TempDir::new();
        let root = fs::canonicalize(&dir.0).unwrap();
        fs::create_dir_all(root.join("整理归档-文档")).unwrap();
        fs::write(root.join("整理归档-文档/note.md"), "old").unwrap();
        fs::write(root.join("整理归档-文档/note (2).md"), "older").unwrap();
        fs::write(root.join("note.md"), "new").unwrap();
        fs::write(root.join("README"), "no ext").unwrap();
        let plan = preview_organize(&root).unwrap();
        let note = plan.iter().find(|m| m.from_rel == "note.md").unwrap();
        assert_eq!(note.to_rel, "整理归档-文档/note (3).md");
        let res = apply_organize(&root, &plan).unwrap();
        assert!(res.skipped.is_empty(), "{:?}", res.skipped);
        assert_eq!(fs::read_to_string(root.join("整理归档-文档/note.md")).unwrap(), "old");
        assert_eq!(fs::read_to_string(root.join("整理归档-文档/note (3).md")).unwrap(), "new");
        assert_eq!(
            numbered_candidates(".env").nth(1).as_deref(),
            Some(".env (2)"),
            "点开头的文件名不能被当成扩展名"
        );
    }

    #[test]
    fn apply_only_moves_into_top_level_archive_folders() {
        let dir = TempDir::new();
        let root = fs::canonicalize(&dir.0).unwrap();
        fs::write(root.join("a.txt"), "a").unwrap();
        let res = apply_organize(
            &root,
            &[
                OrganizeMove {
                    from_rel: "a.txt".into(),
                    to_rel: ".git/hooks/pre-commit".into(),
                    category: "文档".into(),
                    warning: None,
                },
                OrganizeMove {
                    from_rel: "a.txt".into(),
                    to_rel: "整理归档-文档/sub/a.txt".into(),
                    category: "文档".into(),
                    warning: None,
                },
            ],
        )
        .unwrap();
        assert_eq!(res.moved, 0);
        assert_eq!(res.skipped.len(), 2);
        assert!(root.join("a.txt").exists());
    }

    #[test]
    fn local_tools_refuse_folders_that_were_never_authorised() {
        let workspace = TempDir::new();
        let other = TempDir::new();
        let authorised = vec![workspace.0.to_string_lossy().into_owned()];
        let root = fs::canonicalize(&workspace.0).unwrap();
        assert_eq!(pick_authorised_root(None, &authorised).unwrap(), root);
        let with_dot = workspace.0.join(".");
        assert_eq!(
            pick_authorised_root(Some(with_dot.to_str().unwrap()), &authorised).unwrap(),
            root
        );
        assert!(pick_authorised_root(Some(other.0.to_str().unwrap()), &authorised).is_err());
        assert!(pick_authorised_root(Some(other.0.to_str().unwrap()), &[]).is_err());
        let gone = workspace.0.join("missing");
        let err = pick_authorised_root(Some(gone.to_str().unwrap()), &authorised).unwrap_err();
        assert!(err.contains("找不到"), "{err}");
    }

    #[cfg(unix)]
    #[test]
    fn dangling_link_at_destination_counts_as_taken() {
        let dir = TempDir::new();
        let root = fs::canonicalize(&dir.0).unwrap();
        fs::create_dir_all(root.join("整理归档-文档")).unwrap();
        std::os::unix::fs::symlink(root.join("nowhere"), root.join("整理归档-文档/x.md")).unwrap();
        assert!(resolve_confined_new_dest(&root, "整理归档-文档/x.md").is_err());
    }

    #[test]
    fn blocks_path_traversal_and_absolute_escape() {
        let dir = TempDir::new();
        let root = fs::canonicalize(&dir.0).unwrap();
        assert!(resolve_confined_existing(&root, "../etc/passwd").is_err());
        assert!(resolve_confined_existing(&root, r"C:\Windows\System32").is_err());
        assert!(resolve_confined_new_dest(&root, "../../escape.txt").is_err());
    }

    #[test]
    fn overview_search_preview_and_apply_preserve_files_safely() {
        let dir = TempDir::new();
        let root = fs::canonicalize(&dir.0).unwrap();
        fs::write(root.join("note.md"), "# 测试笔记\n关键字段：Xiaohei\n").unwrap();
        fs::write(root.join("report.pdf"), b"%PDF-1.4 dummy").unwrap();
        fs::write(root.join("photo.png"), b"\x89PNG\r\n\x1a\n").unwrap();
        fs::write(root.join("package.json"), "{}").unwrap();
        fs::create_dir_all(root.join("node_modules")).unwrap();
        fs::write(root.join("node_modules/skip.md"), "Xiaohei").unwrap();

        let overview = compute_overview(&root);
        assert_eq!(overview.total_files, 4);

        let hits = search_workspace(&root, "xiaohei", Some("md")).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].rel_path, "note.md");
        assert_eq!(hits[0].line, 2);

        // 预览只读，不应移动文件
        let plan = preview_organize(&root).unwrap();
        assert!(plan.iter().any(|m| m.from_rel == "note.md"));
        assert!(plan.iter().any(|m| m.from_rel == "photo.png"));
        assert!(!plan.iter().any(|m| m.from_rel == "package.json"));
        assert!(root.join("note.md").exists());

        // 确认执行后才真正移动
        let res = apply_organize(&root, &plan).unwrap();
        assert_eq!(res.moved, plan.len());
        assert!(!root.join("note.md").exists());
        assert!(root.join("整理归档-文档/note.md").exists());
        assert!(root.join("整理归档-图片/photo.png").exists());

        // 若目标已存在绝不覆盖
        fs::write(root.join("note.md"), "new draft").unwrap();
        let res2 = apply_organize(
            &root,
            &[OrganizeMove {
                from_rel: "note.md".into(),
                to_rel: "整理归档-文档/note.md".into(),
                category: "文档".into(),
                warning: None,
            }],
        )
        .unwrap();
        assert_eq!(res2.moved, 0);
        assert_eq!(res2.skipped.len(), 1);
        assert!(root.join("note.md").exists());
    }

    fn mv(from: &str, to: &str) -> OrganizeMove {
        OrganizeMove {
            from_rel: from.into(),
            to_rel: to.into(),
            category: "文档".into(),
            warning: None,
        }
    }

    #[test]
    fn open_button_for_the_folder_itself_works() {
        let dir = TempDir::new();
        let root = fs::canonicalize(&dir.0).unwrap();
        assert_eq!(resolve_open_target(&root, ".").unwrap(), root);
        assert!(resolve_open_target(&root, "..").is_err());
        assert!(resolve_open_target(&root, "没有.txt")
            .unwrap_err()
            .contains("不在原来的位置"));
    }

    #[test]
    fn preview_leaves_system_files_shortcuts_and_half_downloads_alone() {
        let dir = TempDir::new();
        let root = fs::canonicalize(&dir.0).unwrap();
        for name in [
            "desktop.ini", "Thumbs.db", "~$报告.docx", "微信.lnk", "网页.url", "电影.mp4.crdownload",
            "x.tmp", ".hidden", "package.json",
        ] {
            fs::write(root.join(name), "x").unwrap();
        }
        assert!(preview_organize(&root).unwrap().is_empty());
        fs::write(root.join("报告.docx"), "x").unwrap();
        let plan = preview_organize(&root).unwrap();
        assert_eq!(plan.len(), 1);
        assert_eq!(plan[0].to_rel, "整理归档-文档/报告.docx");
    }

    #[test]
    fn two_files_never_get_the_same_target_name() {
        let dir = TempDir::new();
        let root = fs::canonicalize(&dir.0).unwrap();
        fs::create_dir_all(root.join("整理归档-文档")).unwrap();
        fs::write(root.join("整理归档-文档/a.md"), "旧").unwrap();
        fs::write(root.join("a.md"), "新").unwrap();
        fs::write(root.join("a (2).md"), "另一个").unwrap();
        let plan = preview_organize(&root).unwrap();
        let targets: std::collections::HashSet<_> = plan.iter().map(|m| &m.to_rel).collect();
        assert_eq!(targets.len(), 2, "两个文件撞名了");
        let res = apply_organize(&root, &plan).unwrap();
        assert_eq!((res.moved, res.skipped.len()), (2, 0), "{:?}", res.skipped);
        assert_eq!(fs::read_dir(root.join("整理归档-文档")).unwrap().count(), 3);
    }

    #[test]
    fn apply_rejects_every_kind_of_escape_and_bad_name() {
        let dir = TempDir::new();
        let outside = TempDir::new();
        let root = fs::canonicalize(&dir.0).unwrap();
        fs::write(root.join("a.txt"), "a").unwrap();
        fs::write(outside.0.join("别动我.txt"), "x").unwrap();
        let abs = outside.0.join("别动我.txt").to_string_lossy().into_owned();
        for from in [abs.as_str(), "../a.txt", "", ".", r"\\?\C:\a.txt", r"\\server\share\a.txt"] {
            let res = apply_organize(&root, &[mv(from, "整理归档-文档/a.txt")]).unwrap();
            assert_eq!((res.moved, res.skipped.len()), (0, 1), "{from}");
        }
        for to in [
            "../整理归档-文档/a.txt",
            "/整理归档-文档/a.txt",
            "整理归档-文档/../a.txt",
            "整理归档-随便/a.txt",
            "整理归档-文档 /a.txt",
            "整理归档-文档./a.txt",
            "整理归档-文档/a.txt.",
            "整理归档-文档/a.txt ",
            "整理归档-文档/a.txt:藏起来",
            "整理归档-文档/NUL",
            "整理归档-文档/con.txt",
            "整理归档-文档/COM1.log",
            r"C:\整理归档-文档\a.txt",
            r"\\?\C:\整理归档-文档\a.txt",
        ] {
            let res = apply_organize(&root, &[mv("a.txt", to)]).unwrap();
            assert_eq!((res.moved, res.skipped.len()), (0, 1), "{to}");
        }
        assert!(root.join("a.txt").exists());
        assert!(!is_windows_unsafe_name("console.txt") && !is_windows_unsafe_name("COM10.txt"));
    }

    #[cfg(unix)]
    #[test]
    fn links_out_of_the_folder_are_never_followed() {
        use std::os::unix::fs::symlink;
        let dir = TempDir::new();
        let outside = TempDir::new();
        let root = fs::canonicalize(&dir.0).unwrap();
        fs::write(outside.0.join("secret.txt"), "要找的字").unwrap();
        symlink(&outside.0, root.join("链接")).unwrap();
        symlink(&outside.0, root.join("整理归档-文档")).unwrap();
        fs::write(root.join("a.txt"), "a").unwrap();
        fs::write(root.join("b.txt"), "b").unwrap();
        symlink(root.join("b.txt"), root.join("c.txt")).unwrap();
        assert!(search_workspace(&root, "要找的字", None).unwrap().is_empty());
        assert_eq!(compute_overview(&root).total_files, 2);
        assert!(resolve_open_target(&root, "链接/secret.txt").is_err());
        assert!(preview_organize(&root).unwrap().is_empty());
        let res = apply_organize(
            &root,
            &[mv("a.txt", "整理归档-文档/a.txt"), mv("c.txt", "整理归档-其他/c.txt")],
        )
        .unwrap();
        assert_eq!(res.moved, 0);
        assert!(root.join("a.txt").exists() && root.join("b.txt").exists());
        assert!(!outside.0.join("a.txt").exists());
    }

    #[test]
    fn half_done_batch_says_what_stayed_and_why() {
        let dir = TempDir::new();
        let root = fs::canonicalize(&dir.0).unwrap();
        for name in ["a.txt", "b.txt", "c.txt"] {
            fs::write(root.join(name), name).unwrap();
        }
        let plan = preview_organize(&root).unwrap();
        assert_eq!(plan.len(), 3);
        // 预览以后：b 被删了，c 的位置被别的程序放进来一个同名文件
        fs::remove_file(root.join("b.txt")).unwrap();
        fs::create_dir_all(root.join("整理归档-文档")).unwrap();
        fs::write(root.join("整理归档-文档/c.txt"), "别人的").unwrap();
        let res = apply_organize(&root, &plan).unwrap();
        assert_eq!(res.moved, 1);
        assert_eq!(
            res.skipped,
            ["b.txt（已经不在原来的位置了）", "c.txt（那边已经有同名文件了）"]
        );
        assert_eq!(
            fs::read_to_string(root.join("整理归档-文档/c.txt")).unwrap(),
            "别人的"
        );
        assert_eq!(fs::read_to_string(root.join("c.txt")).unwrap(), "c.txt");
    }

    fn touch(root: &Path, names: &[&str]) {
        for name in names {
            fs::write(root.join(name), *name).unwrap();
        }
    }

    fn planned(root: &Path) -> Vec<String> {
        let mut names: Vec<_> = preview_organize(root)
            .unwrap()
            .into_iter()
            .map(|m| m.from_rel)
            .collect();
        names.sort();
        names
    }

    #[test]
    fn project_files_never_leave_the_project() {
        let key_files = [
            "pom.xml", "requirements.txt", "requirements-dev.txt", "Dockerfile", "Dockerfile.prod",
            "docker-compose.override.yml", "CMakeLists.txt", "Makefile", "作业.SLN", "作业.csproj",
            "作业.vcxproj.filters", "build.gradle", "build.gradle.kts", "gradlew.bat", "go.mod",
            "go.sum", "Gemfile", "Rakefile", "composer.json", "pyproject.toml", "Pipfile", "setup.cfg",
            "pnpm-workspace.yaml", "tsconfig.node.json", "appsettings.Development.json", "nuget.config",
            "pubspec.yaml", "板子.uvprojx", "板子.ioc", "窗口.dev", "PACKAGE.JSON", "Program.cs", "App.vue",
            "Main.kt", "实验.ipynb", "论文.tex",
        ];
        // 每个单独放都要认得，不能靠旁边别的项目文件“沾光”
        for name in key_files {
            let dir = TempDir::new();
            let root = fs::canonicalize(&dir.0).unwrap();
            touch(&root, &[name]);
            assert!(planned(&root).is_empty(), "{name} 会被搬走");
        }
    }

    #[test]
    fn project_folder_keeps_its_config_and_unknown_files() {
        let dir = TempDir::new();
        let root = fs::canonicalize(&dir.0).unwrap();
        touch(
            &root,
            &["pom.xml", "config.yaml", "schema.sql", "db.properties", "数据.proto", "LICENSE.txt",
                "README.txt", "README", "robots.txt", "截图.png", "需求说明.docx", "安装包.exe"],
        );
        assert_eq!(planned(&root), ["安装包.exe", "截图.png", "需求说明.docx"]);
    }

    #[test]
    fn portable_software_stays_in_one_piece_but_installers_still_get_sorted() {
        // 免安装软件：exe 和 dll、配置在一起
        let dir = TempDir::new();
        let root = fs::canonicalize(&dir.0).unwrap();
        touch(&root, &["Tool.EXE", "core.DLL", "config.json", "settings.ini", "lang.dat", "说明书.pdf"]);
        assert_eq!(planned(&root), ["说明书.pdf"]);
        // 没有 dll，但有一份跟它同名的配置
        let dir = TempDir::new();
        let root = fs::canonicalize(&dir.0).unwrap();
        touch(&root, &["frpc.exe", "frpc.toml"]);
        assert!(planned(&root).is_empty());
        // 「下载」文件夹：一堆安装包，照常归类
        let dir = TempDir::new();
        let root = fs::canonicalize(&dir.0).unwrap();
        touch(&root, &["WeChatSetup.exe", "QQ9.9.exe", "node.msi", "成绩.json", "书.epub", "照片.jpg"]);
        assert_eq!(planned(&root).len(), 6);
    }

    #[test]
    fn warning_comes_with_the_plan_only_when_the_folder_looks_special() {
        let warn = |names: &[&str], dirs: &[&str]| {
            let dir = TempDir::new();
            let root = fs::canonicalize(&dir.0).unwrap();
            touch(&root, names);
            for d in dirs {
                fs::create_dir(root.join(d)).unwrap();
            }
            let plan = preview_organize(&root).unwrap();
            assert!(plan.iter().skip(1).all(|m| m.warning.is_none()));
            plan[0].warning.clone()
        };
        assert_eq!(warn(&["pom.xml", "a.png"], &[]).as_deref(), Some(PROJECT_WARNING));
        assert_eq!(warn(&["a.png", "b.png"], &[".git"]).as_deref(), Some(PROJECT_WARNING));
        assert_eq!(
            warn(&["a.py", "b.py", "c.py", "图.png"], &[]).as_deref(),
            Some(PROJECT_WARNING)
        );
        assert_eq!(warn(&["x.exe", "x.dll", "a.png"], &[]).as_deref(), Some(SOFTWARE_WARNING));
        assert_eq!(warn(&["x.exe", "a.png"], &["_internal"]).as_deref(), Some(SOFTWARE_WARNING));
        assert_eq!(warn(&["安装.exe", "README.md", "a.png", "b.pdf"], &["照片"]), None);
        // 没有提醒时，发给界面的数据和以前一模一样
        let json = serde_json::to_string(&mv("a.txt", "整理归档-文档/a.txt")).unwrap();
        assert_eq!(json, r#"{"fromRel":"a.txt","toRel":"整理归档-文档/a.txt","category":"文档"}"#);
    }

    /// 文件夹里的所有东西：相对路径 → 内容（文件夹是 None）
    fn tree(root: &Path) -> BTreeMap<String, Option<(Vec<u8>, SystemTime)>> {
        let mut out = BTreeMap::new();
        let mut stack = vec![root.to_path_buf()];
        while let Some(dir) = stack.pop() {
            for entry in fs::read_dir(dir).unwrap().flatten() {
                let path = entry.path();
                let rel = rel_display(root, &path);
                if path.is_dir() {
                    out.insert(rel, None);
                    stack.push(path);
                } else {
                    let modified = fs::metadata(&path).unwrap().modified().unwrap();
                    out.insert(rel, Some((fs::read(&path).unwrap(), modified)));
                }
            }
        }
        out
    }

    struct Sandbox {
        dir: TempDir,
        store_dir: TempDir,
    }
    impl Sandbox {
        fn new() -> Self {
            Self {
                dir: TempDir::new(),
                store_dir: TempDir::new(),
            }
        }
        fn root(&self) -> PathBuf {
            fs::canonicalize(&self.dir.0).unwrap()
        }
        fn store(&self) -> PathBuf {
            self.store_dir.0.join("office/organize-undo.json")
        }
        fn organize(&self, run: &str) -> OrganizeApplyResult {
            let plan = preview_organize(&self.root()).unwrap();
            let mut last = None;
            let (mut moved, mut skipped) = (0, Vec::new());
            for batch in plan.chunks(200) {
                let res =
                    super::apply_organize(&self.store(), &self.root(), batch, Some(run.into())).unwrap();
                moved += res.moved;
                skipped.extend(res.skipped);
                last = res.undo;
            }
            OrganizeApplyResult {
                moved,
                skipped,
                undo: last,
            }
        }
        fn undo(&self) -> OrganizeUndoResult {
            undo_organize(&self.store(), &self.root()).unwrap()
        }
        fn info(&self) -> Option<usize> {
            undo_info(&self.store(), &self.root()).map(|i| i.count)
        }
        /// 直接改记录文件，模拟断电或者被人动过手脚
        fn write_record(&self, moves: &[(&str, &str)], created_dirs: &[&str]) {
            let record = UndoRecord {
                run_id: None,
                at_epoch: 1,
                moves: moves.iter().map(|(from, to)| (&mv(from, to)).into()).collect(),
                created_dirs: created_dirs.iter().map(|d| (*d).into()).collect(),
            };
            write_json(&self.store(), &UndoStore::from([(undo_key(&self.root()), record)])).unwrap();
        }
    }

    #[test]
    fn thousands_of_random_files_come_back_exactly_as_they_were() {
        // 固定种子，失败了能重现
        let mut seed = 0x9E37_79B9_7F4A_7C15_u64;
        let mut rand = |n: usize| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed % n as u64) as usize
        };
        let exts = [
            "txt", "md", "PDF", "docx", "xlsx", "json", "PNG", "jpg", "mp3", "mp4", "zip", "tar.gz",
            "exe", "epub", "", "py", "lnk", "tmp", "iso",
        ];
        let words = ["报告", "photo", "a b", "最终版", "数据 (2)", "x.y", "Ünï", "名字", "🎵歌", "note"];
        let mut total = 0;
        for round in 0..6 {
            let sandbox = Sandbox::new();
            let root = sandbox.root();
            let before_dirs = ["整理归档-文档", "整理归档-图片", "照片/旅行"];
            for dir in &before_dirs[..round % 4] {
                fs::create_dir_all(root.join(dir)).unwrap();
            }
            for i in 0..1200 {
                let ext = exts[rand(exts.len())];
                let word = words[rand(words.len())];
                let mut name = if rand(3) == 0 { format!("{word} (2)") } else { format!("{word}{}", rand(400)) };
                if !ext.is_empty() {
                    name = format!("{name}.{ext}");
                }
                // 有的放进已经存在的归档文件夹，逼出撞名
                let folder = match rand(8) {
                    0 if round % 4 > 0 => "整理归档-文档/",
                    1 if round % 4 > 1 => "整理归档-图片/",
                    2 if round % 4 > 2 => "照片/旅行/",
                    _ => "",
                };
                fs::write(root.join(format!("{folder}{name}")), format!("{round}-{i}-{}", rand(9999))).unwrap();
            }
            let before = tree(&root);
            let res = sandbox.organize("一次");
            assert!(res.skipped.is_empty(), "{:?}", res.skipped);
            assert!(res.moved > 200, "要跨好几批才测得到");
            assert_eq!(res.undo.unwrap().count, res.moved);
            assert_ne!(tree(&root), before);
            let undone = sandbox.undo();
            assert_eq!((undone.restored, undone.skipped.len()), (res.moved, 0), "{:?}", undone.skipped);
            assert!(tree(&root) == before, "第 {round} 轮撤销后和原来不一样");
            assert_eq!(sandbox.info(), None);
            total += res.moved;
        }
        assert!(total > 3000, "只搬了 {total} 个");
    }

    #[test]
    fn undo_never_overwrites_and_says_what_stayed() {
        let sandbox = Sandbox::new();
        let root = sandbox.root();
        touch(&root, &["a.txt", "b.txt", "c.txt", "d.txt", "图.png"]);
        assert_eq!(sandbox.organize("1").moved, 5);
        fs::write(root.join("a.txt"), "搬完以后新建的").unwrap();
        fs::rename(root.join("整理归档-文档/b.txt"), root.join("整理归档-文档/改名.txt")).unwrap();
        fs::remove_file(root.join("整理归档-文档/c.txt")).unwrap();
        fs::write(root.join("整理归档-文档/d.txt"), "搬完以后改过").unwrap();
        let res = sandbox.undo();
        assert_eq!(res.restored, 2);
        assert_eq!(
            res.skipped,
            [
                "a.txt（原来的位置已经有同名文件了，没有覆盖它）",
                "b.txt（归档文件夹里找不到它了，可能改了名、挪走或删掉了）",
                "c.txt（归档文件夹里找不到它了，可能改了名、挪走或删掉了）",
            ]
        );
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "搬完以后新建的");
        assert_eq!(fs::read_to_string(root.join("d.txt")).unwrap(), "搬完以后改过");
        assert!(root.join("整理归档-文档/改名.txt").exists());
        assert!(!root.join("整理归档-图片").exists(), "新建的空文件夹要顺手删掉");
        // 挡路的挪开以后，剩下的那个还能再撤销
        assert_eq!(res.undo.unwrap().count, 1);
        fs::remove_file(root.join("a.txt")).unwrap();
        let again = sandbox.undo();
        assert_eq!((again.restored, again.undo), (1, None));
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "a.txt");
        assert!(undo_organize(&sandbox.store(), &root).is_err());
    }

    #[test]
    fn undo_only_touches_this_run_and_keeps_folders_it_did_not_create() {
        let sandbox = Sandbox::new();
        let root = sandbox.root();
        fs::create_dir(root.join("整理归档-图片")).unwrap();
        touch(&root, &["旧.txt", "旧.png"]);
        sandbox.organize("1");
        touch(&root, &["新.txt", "新.zip"]);
        sandbox.organize("2");
        assert_eq!(sandbox.info(), Some(2), "只记最近一次");
        assert_eq!(sandbox.undo().restored, 2);
        assert!(root.join("新.txt").exists() && root.join("新.zip").exists());
        assert!(root.join("整理归档-文档/旧.txt").exists());
        assert!(!root.join("整理归档-压缩包").exists());
        // 用户原来就有的文件夹，空了也不删
        let sandbox = Sandbox::new();
        let root = sandbox.root();
        fs::create_dir(root.join("整理归档-图片")).unwrap();
        touch(&root, &["a.png"]);
        sandbox.organize("1");
        sandbox.undo();
        assert!(root.join("整理归档-图片").exists());
    }

    #[test]
    fn a_run_that_moved_nothing_keeps_the_previous_undo() {
        let sandbox = Sandbox::new();
        let root = sandbox.root();
        touch(&root, &["a.txt"]);
        sandbox.organize("1");
        let res = super::apply_organize(
            &sandbox.store(),
            &root,
            &[mv("没有.zip", "整理归档-压缩包/没有.zip")],
            Some("2".into()),
        )
        .unwrap();
        assert_eq!((res.moved, res.undo.unwrap().count), (0, 1));
        assert!(!root.join("整理归档-压缩包").exists(), "没搬成就别留下空文件夹");
        assert_eq!(sandbox.undo().restored, 1);
    }

    #[test]
    fn records_are_kept_per_folder() {
        let first = Sandbox::new();
        let other = TempDir::new();
        let other_root = fs::canonicalize(&other.0).unwrap();
        touch(&first.root(), &["a.txt"]);
        touch(&other_root, &["b.txt"]);
        first.organize("1");
        super::apply_organize(
            &first.store(),
            &other_root,
            &[mv("b.txt", "整理归档-文档/b.txt")],
            Some("2".into()),
        )
        .unwrap();
        assert_eq!(first.undo().restored, 1);
        assert!(first.root().join("a.txt").exists());
        assert!(!other_root.join("b.txt").exists());
        assert_eq!(undo_organize(&first.store(), &other_root).unwrap().restored, 1);
        // 记得太多时丢掉最早的
        let mut all = UndoStore::new();
        for i in 0..30 {
            all.insert(format!("{i}"), UndoRecord { at_epoch: i, ..Default::default() });
        }
        drop_oldest_records(&mut all);
        assert_eq!(all.len(), MAX_UNDO_FOLDERS);
        assert!(!all.contains_key("0") && all.contains_key("29"));
    }

    #[test]
    fn power_cut_halfway_can_still_be_undone() {
        let sandbox = Sandbox::new();
        let root = sandbox.root();
        touch(&root, &["a.txt", "b.txt"]);
        // 记录先写好了两个，只搬了一个就断电
        sandbox.write_record(
            &[("a.txt", "整理归档-文档/a.txt"), ("b.txt", "整理归档-文档/b.txt")],
            &["整理归档-文档", "整理归档-图片"],
        );
        fs::create_dir(root.join("整理归档-文档")).unwrap();
        fs::rename(root.join("a.txt"), root.join("整理归档-文档/a.txt")).unwrap();
        let res = sandbox.undo();
        assert_eq!((res.restored, res.skipped.len()), (1, 0), "{:?}", res.skipped);
        assert_eq!(tree(&root).keys().collect::<Vec<_>>(), ["a.txt", "b.txt"]);
    }

    #[test]
    fn nothing_moves_when_the_record_cannot_be_saved() {
        let sandbox = Sandbox::new();
        let root = sandbox.root();
        touch(&root, &["a.txt"]);
        // 该放记录文件夹的地方被一个文件占住
        fs::write(sandbox.store_dir.0.join("office"), "").unwrap();
        let plan = preview_organize(&root).unwrap();
        let err = super::apply_organize(&sandbox.store(), &root, &plan, None).err().unwrap();
        assert!(err.contains("没有动"), "{err}");
        assert_eq!(tree(&root).keys().collect::<Vec<_>>(), ["a.txt"]);
    }

    #[test]
    fn tampered_record_cannot_move_anything_outside() {
        let sandbox = Sandbox::new();
        let outside = TempDir::new();
        let root = sandbox.root();
        fs::create_dir_all(root.join("整理归档-文档")).unwrap();
        fs::create_dir_all(root.join("子")).unwrap();
        fs::create_dir_all(root.join("空的")).unwrap();
        fs::write(root.join("整理归档-文档/a.txt"), "a").unwrap();
        fs::write(root.join("子/b.txt"), "b").unwrap();
        fs::write(outside.0.join("别动.txt"), "x").unwrap();
        let out_file = outside.0.join("别动.txt").to_string_lossy().into_owned();
        let out_new = outside.0.join("偷.txt").to_string_lossy().into_owned();
        let up = format!("../{}", outside.0.file_name().unwrap().to_string_lossy());
        let up_file = format!("{up}/别动.txt");
        let good = "整理归档-文档/a.txt";
        let before = (tree(&root), tree(&outside.0));
        for (from, to) in [
            ("../偷.txt", good),
            ("..", good),
            (".", good),
            ("", good),
            ("子/a.txt", good),
            (r"..\偷.txt", good),
            (r"C:\偷.txt", good),
            ("C:偷.txt", good),
            ("a.txt:藏", good),
            ("NUL", good),
            (out_new.as_str(), good),
            ("c.txt", out_file.as_str()),
            ("c.txt", up_file.as_str()),
            ("c.txt", "子/b.txt"),
            ("c.txt", "整理归档-文档/../子/b.txt"),
            ("c.txt", "整理归档-文档"),
        ] {
            sandbox.write_record(&[(from, to)], &[&up, "空的", "..", "", "子"]);
            let res = sandbox.undo();
            assert_eq!((res.restored, res.skipped.len()), (0, 1), "{from} ← {to}");
            assert!((tree(&root), tree(&outside.0)) == before, "{from} ← {to}");
        }
        // 整个文件是乱的：当作没有记录，归类照常能用
        for junk in ["", "{", "[]", "null", r#"{"x":{"moves":3}}"#] {
            fs::write(sandbox.store(), junk).unwrap();
            assert_eq!(sandbox.info(), None);
            assert!(undo_organize(&sandbox.store(), &root).is_err());
        }
        touch(&root, &["新.zip"]);
        assert_eq!(sandbox.organize("1").moved, 1);
        assert_eq!(sandbox.undo().restored, 1);
    }

    #[cfg(unix)]
    #[test]
    fn undo_does_not_follow_links_out_of_the_folder() {
        use std::os::unix::fs::symlink;
        let sandbox = Sandbox::new();
        let outside = TempDir::new();
        let root = sandbox.root();
        touch(&root, &["a.txt", "b.png"]);
        sandbox.organize("1");
        // 搬完以后，归档文件夹被换成指向外面的链接，里面正好有同名文件
        fs::rename(root.join("整理归档-文档"), root.join("挪走")).unwrap();
        fs::write(outside.0.join("a.txt"), "外面的").unwrap();
        symlink(&outside.0, root.join("整理归档-文档")).unwrap();
        // 归档的文件被换成链接
        fs::remove_file(root.join("整理归档-图片/b.png")).unwrap();
        symlink(outside.0.join("a.txt"), root.join("整理归档-图片/b.png")).unwrap();
        let res = sandbox.undo();
        assert_eq!((res.restored, res.skipped.len()), (0, 2), "{:?}", res.skipped);
        assert_eq!(fs::read_to_string(outside.0.join("a.txt")).unwrap(), "外面的");
        assert!(!root.join("a.txt").exists() && !root.join("b.png").exists());
        assert!(fs::symlink_metadata(root.join("整理归档-文档")).unwrap().is_symlink());
        // 原来的位置被一个断掉的链接占着，也算有东西
        let sandbox = Sandbox::new();
        let root = sandbox.root();
        touch(&root, &["a.txt"]);
        sandbox.organize("1");
        symlink(root.join("没有"), root.join("a.txt")).unwrap();
        assert_eq!(sandbox.undo().restored, 0);
        assert!(root.join("整理归档-文档/a.txt").exists());
    }

    #[test]
    fn utf16_and_bom_text_can_be_found() {
        let dir = TempDir::new();
        let root = fs::canonicalize(&dir.0).unwrap();
        let mut le = vec![0xFF, 0xFE];
        let mut be = vec![0xFE, 0xFF];
        for unit in "第一行\r\n会议纪要".encode_utf16() {
            le.extend(unit.to_le_bytes());
            be.extend(unit.to_be_bytes());
        }
        fs::write(root.join("le.txt"), le).unwrap();
        fs::write(root.join("be.txt"), be).unwrap();
        fs::write(root.join("bom.txt"), "\u{feff}会议纪要").unwrap();
        fs::write(root.join("bin.txt"), b"\0\x01\xE4\xBC").unwrap();
        fs::write(root.join("empty.txt"), "").unwrap();
        let mut hits: Vec<_> = search_workspace(&root, "会议纪要", None)
            .unwrap()
            .into_iter()
            .map(|h| (h.rel_path, h.line))
            .collect();
        hits.sort();
        assert_eq!(
            hits,
            [("be.txt".into(), 2), ("bom.txt".into(), 1), ("le.txt".into(), 2)]
        );
    }

    #[cfg(windows)]
    #[test]
    fn gbk_text_can_be_found() {
        let dir = TempDir::new();
        let root = fs::canonicalize(&dir.0).unwrap();
        // “会议纪要” 的 GBK 编码
        fs::write(root.join("gbk.txt"), b"\xBB\xE1\xD2\xE9\xBC\xCD\xD2\xAA").unwrap();
        let hits = search_workspace(&root, "会议", None).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].snippet, "会议纪要");
    }

    #[cfg(windows)]
    #[test]
    fn windows_only_rules_for_locked_hidden_and_existing_files() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = TempDir::new();
        let root = fs::canonicalize(&dir.0).unwrap();
        fs::write(root.join("a.txt"), "a").unwrap();
        fs::write(root.join("b.txt"), "b").unwrap();
        assert_eq!(
            move_without_overwrite(&root.join("a.txt"), &root.join("b.txt"))
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::AlreadyExists
        );
        assert_eq!(fs::read_to_string(root.join("b.txt")).unwrap(), "b");
        let _held = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(root.join("a.txt"))
            .unwrap();
        // 隐藏文件不进方案
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .attributes(0x2)
            .open(root.join("藏.txt"))
            .unwrap();
        let plan = preview_organize(&root).unwrap();
        assert_eq!(plan.len(), 2);
        let res = apply_organize(&root, &plan).unwrap();
        assert_eq!(res.moved, 1);
        assert_eq!(res.skipped, ["a.txt（正被别的程序打开着，关掉它再试）"]);
    }

    #[cfg(windows)]
    #[test]
    fn undo_on_windows_keeps_locked_files_for_later_and_refuses_junctions() {
        use std::os::windows::fs::OpenOptionsExt;
        let sandbox = Sandbox::new();
        let outside = TempDir::new();
        let root = sandbox.root();
        touch(&root, &["a.txt", "b.png"]);
        sandbox.organize("1");
        let held = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(root.join("整理归档-文档/a.txt"))
            .unwrap();
        fs::rename(root.join("整理归档-图片"), root.join("挪走")).unwrap();
        fs::write(outside.0.join("b.png"), "外面的").unwrap();
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(strip_win_verbatim(&root).join("整理归档-图片"))
            .arg(&outside.0)
            .status()
            .unwrap();
        assert!(made.success());
        let res = sandbox.undo();
        assert_eq!((res.restored, res.skipped.len()), (0, 2), "{:?}", res.skipped);
        assert!(outside.0.join("b.png").exists() && !root.join("b.png").exists());
        drop(held);
        assert_eq!(sandbox.undo().restored, 1);
        assert!(root.join("a.txt").exists());
        // 先拆掉 junction，清理临时文件夹时才不会碰到外面
        fs::remove_dir(root.join("整理归档-图片")).unwrap();
    }

    #[test]
    fn folder_with_tens_of_thousands_of_files_is_capped_quickly() {
        let dir = TempDir::new();
        let root = fs::canonicalize(&dir.0).unwrap();
        for i in 0..12_000 {
            fs::write(root.join(format!("{i}.txt")), "").unwrap();
        }
        let started = std::time::Instant::now();
        let overview = compute_overview(&root);
        assert!(overview.truncated && overview.total_files == MAX_OVERVIEW_FILES);
        assert!(search_workspace(&root, "没有这个词", None).unwrap().is_empty());
        let plan = preview_organize(&root).unwrap();
        assert_eq!(plan.len(), 12_000);
        assert!(apply_organize(&root, &plan).err().unwrap().contains("200"));
        assert_eq!(apply_organize(&root, &plan[..200]).unwrap().moved, 200);
        assert!(started.elapsed().as_secs() < 60);
    }
}
