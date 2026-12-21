use super::{lock, office_only, OfficeState};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
    time::UNIX_EPOCH,
};
use tauri::{State, WebviewWindow};

const MAX_OVERVIEW_FILES: usize = 10_000;
const MAX_SEARCH_FILES: usize = 3_000;
const MAX_SEARCH_FILE_BYTES: u64 = 1024 * 1024;
const MAX_SEARCH_MATCHES: usize = 100;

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

const PROTECTED_TOP_LEVEL_FILES: &[&str] = &[
    "package.json",
    "pnpm-lock.yaml",
    "package-lock.json",
    "yarn.lock",
    "cargo.toml",
    "cargo.lock",
    "tsconfig.json",
    "readme.md",
    "license",
    "third_party_licenses.md",
];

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
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizeApplyResult {
    pub moved: usize,
    pub skipped: Vec<String>,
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
    let canonical = fs::canonicalize(&joined).map_err(|e| format!("读不到这个文件：{e}"))?;
    if !canonical.starts_with(root) {
        return Err("为了安全，小黑不会动选好的文件夹以外的东西".into());
    }
    Ok(canonical)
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
                return Err(format!("同名文件已经有了，跳过了：{}", clean.display()));
            }
            let canon = fs::canonicalize(&current).map_err(|e| e.to_string())?;
            if !canon.starts_with(root) {
                return Err("为了安全，小黑不会动选好的文件夹以外的东西".into());
            }
            if !canon.is_dir() {
                return Err("目标位置不是文件夹".into());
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
                || buf.contains(&0)
            {
                continue;
            }
            let Ok(text) = std::str::from_utf8(&buf) else {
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

/// 归档目标只能是第一层的 `整理归档-…` 文件夹里的一个文件，不能借“整理”把文件挪进别处。
fn is_archive_target(to_rel: &str) -> bool {
    let Ok(clean) = validate_clean_relative(to_rel) else {
        return false;
    };
    let parts: Vec<_> = clean.components().collect();
    parts.len() == 2
        && parts[0]
            .as_os_str()
            .to_str()
            .is_some_and(|folder| folder.starts_with("整理归档-"))
}

fn preview_organize(root: &Path) -> Result<Vec<OrganizeMove>, String> {
    let mut plan = Vec::new();
    let entries = fs::read_dir(root).map_err(|e| format!("读不了这个文件夹：{e}"))?;
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_file() || ft.is_symlink() {
            continue;
        }
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.starts_with('.') {
            continue;
        }
        let lower_name = name_str.to_ascii_lowercase();
        if PROTECTED_TOP_LEVEL_FILES.contains(&lower_name.as_str()) {
            continue;
        }
        let ext = entry
            .path()
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let category = classify_extension(&ext);
        if category == "代码与脚本" {
            continue;
        }
        let target_folder = format!("整理归档-{category}");
        let Some(to_rel) = numbered_candidates(&name_str)
            .map(|name| format!("{target_folder}/{name}"))
            .find(|to_rel| resolve_confined_new_dest(root, to_rel).is_ok())
        else {
            continue;
        };
        plan.push(OrganizeMove {
            from_rel: name_str.into_owned(),
            to_rel,
            category: category.to_string(),
        });
    }
    plan.sort_by(|a, b| a.to_rel.cmp(&b.to_rel));
    Ok(plan)
}

fn apply_organize(root: &Path, moves: &[OrganizeMove]) -> Result<OrganizeApplyResult, String> {
    if moves.len() > 200 {
        return Err("一次最多归类 200 个文件，请分几次来".into());
    }
    let mut moved = 0usize;
    let mut skipped = Vec::new();
    for item in moves {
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
                skipped.push(err);
                continue;
            }
        };
        if let Some(parent) = dest.parent() {
            if let Err(err) = fs::create_dir_all(parent) {
                skipped.push(format!("{}（新建文件夹失败：{err}）", item.to_rel));
                continue;
            }
        }
        match fs::rename(&src, &dest) {
            Ok(()) => moved += 1,
            Err(err) => skipped.push(format!("{}（移动失败：{err}）", item.from_rel)),
        }
    }
    Ok(OrganizeApplyResult { moved, skipped })
}

#[tauri::command]
pub fn office_local_overview(
    window: WebviewWindow,
    state: State<'_, OfficeState>,
    workspace_path: Option<String>,
) -> Result<WorkspaceOverview, String> {
    office_only(&window)?;
    let root = resolve_workspace_root(&state, workspace_path)?;
    Ok(compute_overview(&root))
}

#[tauri::command]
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

#[tauri::command]
pub fn office_local_organize_preview(
    window: WebviewWindow,
    state: State<'_, OfficeState>,
    workspace_path: Option<String>,
) -> Result<Vec<OrganizeMove>, String> {
    office_only(&window)?;
    let root = resolve_workspace_root(&state, workspace_path)?;
    preview_organize(&root)
}

#[tauri::command]
pub fn office_local_organize_apply(
    window: WebviewWindow,
    state: State<'_, OfficeState>,
    workspace_path: Option<String>,
    moves: Vec<OrganizeMove>,
) -> Result<OrganizeApplyResult, String> {
    office_only(&window)?;
    let root = resolve_workspace_root(&state, workspace_path)?;
    apply_organize(&root, &moves)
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
    let target = resolve_confined_existing(&root, &rel_path)?;
    let clean = strip_win_verbatim(&target);
    #[cfg(windows)]
    {
        let root_env = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
        let explorer = PathBuf::from(root_env).join("explorer.exe");
        let arg = if clean.is_file() {
            format!("/select,{}", clean.display())
        } else {
            clean.display().to_string()
        };
        std::process::Command::new(explorer)
            .arg(arg)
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
                },
                OrganizeMove {
                    from_rel: "a.txt".into(),
                    to_rel: "整理归档-文档/sub/a.txt".into(),
                    category: "文档".into(),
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
            }],
        )
        .unwrap();
        assert_eq!(res2.moved, 0);
        assert_eq!(res2.skipped.len(), 1);
        assert!(root.join("note.md").exists());
    }
}
