use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{ErrorKind, Read, Write},
    path::{Component, Path, PathBuf},
    sync::Mutex,
};
use tauri::{Emitter, Manager, WebviewWindow};

/// 内置 12 个 VRMA 动作 ID（与前端 `BUILTIN_VRMA_CLIPS` 一一对应，自定义动作禁止重名）。
pub const BUILTIN_VRMA_CLIPS: &[&str] = &[
    "idle",
    "walk",
    "greet",
    "thinking",
    "relax",
    "sleepy",
    "look_around",
    "dance_step",
    "dance_groove",
    "dance_cheer",
    "clap",
    "happy_jump",
];

/// 单文件大小上限：10 MB。
pub const MAX_VRMA_FILE_BYTES: u64 = 10 * 1024 * 1024;
/// 可选 manifest.json 读取上限：512 KB。
const MAX_MANIFEST_BYTES: u64 = 512 * 1024;
/// 最多允许加载的用户自定义动作数量。
const MAX_CUSTOM_ANIMATIONS: usize = 64;

const GLB_MAGIC: &[u8; 4] = b"glTF";
const GLB_VERSION: u32 = 2;
const GLB_HEADER_LEN: u64 = 12;

const README_CONTENT: &str = "\
小黑桌宠 · 自定义动作文件夹说明
================================

1. 怎么加新动作
   把 .vrma 动作文件（每个不超过 10 MB）直接放进这个文件夹，
   然后在小黑的「设置 → 桌面」最下面展开「高级」，在「动作库」里点「重新扫描」，不用重启就能用，聊天时也能让小黑跳。

2. 文件名怎么起
   - 文件名可以用小写英文字母、数字、下划线（_）和短横线（-），开头要是字母或数字，最多 64 个字符。
   - 纯中文文件名（比如「跳舞.vrma」）也能用：动作库里显示的名字就是文件名。
   - 不要和内置的 12 个动作重名：
     idle, walk, greet, thinking, relax, sleepy, look_around,
     dance_step, dance_groove, dance_cheer, clap, happy_jump

3. 想自己定名字和说明（可选）
   想给动作起中文名、写一句说明（小黑聊天时会参考它来挑动作），或者让它循环播放，
   可以在这个文件夹里新建一个 manifest.json（用 UTF-8 编码保存），照下面这样写：

   {
     \"clips\": [
       {
         \"file\": \"moonwalk.vrma\",
         \"id\": \"moonwalk\",
         \"label\": \"太空步\",
         \"description\": \"滑步后退的酷炫舞台动作\",
         \"loop\": false
       }
     ]
   }
";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomAnimationInfo {
    pub id: String,
    pub label: String,
    pub description: String,
    #[serde(rename = "loop")]
    pub loop_clip: bool,
    pub file_name: String,
    pub file_size: u64,
}

#[derive(Default)]
struct LibrarySnapshot {
    initialized: bool,
    items: Vec<CustomAnimationInfo>,
    whitelist: HashMap<String, PathBuf>,
}

/// 线程安全的用户级热插拔动作库状态，维护白名单映射以彻底隔离路径穿越风险。
pub struct AnimationLibrary {
    dir: PathBuf,
    state: Mutex<LibrarySnapshot>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum ManifestDocument {
    Wrapped { clips: Vec<ManifestEntry> },
    Array(Vec<ManifestEntry>),
}

#[derive(Deserialize)]
struct ManifestEntry {
    file: String,
    id: Option<String>,
    label: Option<String>,
    description: Option<String>,
    #[serde(rename = "loop")]
    loop_clip: Option<bool>,
}

struct ManifestOverride {
    explicit_id: Option<String>,
    invalid_explicit_id: bool,
    label: Option<String>,
    description: Option<String>,
    loop_clip: Option<bool>,
}

/// 严格校验自定义动作 ID：仅允许 `[a-z0-9][a-z0-9_-]{0,63}` 且不能与内置 12 个 ID 冲突。
pub fn is_valid_custom_id(id: &str) -> bool {
    if id.is_empty() || id.len() > 64 {
        return false;
    }
    let bytes = id.as_bytes();
    let first_ok = matches!(bytes[0], b'a'..=b'z' | b'0'..=b'9');
    let rest_ok = bytes
        .iter()
        .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'-'));
    first_ok && rest_ok && !BUILTIN_VRMA_CLIPS.contains(&id)
}

fn sanitize_text(raw: &str, max_chars: usize) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    cleaned
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max_chars)
        .collect()
}

fn derive_id_from_stem(stem: &str) -> Option<String> {
    let mut normalized = String::with_capacity(stem.len());
    let mut prev_underscore = false;
    for ch in stem.trim().chars() {
        let lower = ch.to_ascii_lowercase();
        if matches!(lower, 'a'..='z' | '0'..='9' | '-') {
            normalized.push(lower);
            prev_underscore = false;
        } else if !prev_underscore && !normalized.is_empty() {
            normalized.push('_');
            prev_underscore = true;
        }
    }
    let trimmed = normalized
        .trim_matches(['_', '-'])
        .chars()
        .take(64)
        .collect::<String>()
        .trim_end_matches(['_', '-'])
        .to_string();
    if is_valid_custom_id(&trimmed) {
        Some(trimmed)
    } else {
        None
    }
}

/// 文件名里一个英文字母或数字都没有（比如「跳舞.vrma」）时，按文件名算一个稳定的 ID，
/// 不然中文文件名的动作会被悄悄跳过。名字里有英文的照旧按严格规则走。
fn fallback_id_from_stem(stem: &str) -> Option<String> {
    let stem = stem.trim();
    if stem.is_empty() || stem.chars().any(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    // FNV-1a：不依赖 Rust 版本，重启、升级后同一个文件还是同一个 ID。
    let hash = stem.bytes().fold(0x811c_9dc5_u32, |hash, byte| {
        (hash ^ u32::from(byte)).wrapping_mul(0x0100_0193)
    });
    Some(format!("clip-{hash:08x}"))
}

fn is_plain_vrma_filename(name: &str) -> bool {
    if name.is_empty()
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0')
        || name.contains("..")
    {
        return false;
    }
    let path = Path::new(name);
    let mut components = path.components();
    let Some(Component::Normal(_)) = components.next() else {
        return false;
    };
    if components.next().is_some() {
        return false;
    }
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("vrma"))
}

fn load_manifest_map(canonical_dir: &Path) -> HashMap<String, ManifestOverride> {
    let mut map = HashMap::new();
    let manifest_path = canonical_dir.join("manifest.json");
    let Ok(meta) = fs::symlink_metadata(&manifest_path) else {
        return map;
    };
    if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > MAX_MANIFEST_BYTES {
        return map;
    }
    let Ok(canonical_manifest) = fs::canonicalize(&manifest_path) else {
        return map;
    };
    if canonical_manifest.parent() != Some(canonical_dir) {
        return map;
    }
    let Ok(raw) = fs::read_to_string(&canonical_manifest) else {
        return map;
    };
    let Ok(doc) = serde_json::from_str::<ManifestDocument>(&raw) else {
        return map;
    };
    let entries = match doc {
        ManifestDocument::Wrapped { clips } => clips,
        ManifestDocument::Array(clips) => clips,
    };

    for entry in entries {
        let trimmed_file = entry.file.trim();
        if !is_plain_vrma_filename(trimmed_file) {
            continue;
        }
        let (explicit_id, invalid_explicit_id) = match entry.id.as_deref().map(str::trim) {
            Some(candidate) => {
                if is_valid_custom_id(candidate) {
                    (Some(candidate.to_owned()), false)
                } else {
                    (None, true)
                }
            }
            None => (None, false),
        };
        let label = entry
            .label
            .as_deref()
            .map(|s| sanitize_text(s, 48))
            .filter(|s| !s.is_empty());
        let description = entry
            .description
            .as_deref()
            .map(|s| sanitize_text(s, 140))
            .filter(|s| !s.is_empty());

        map.insert(
            trimmed_file.to_ascii_lowercase(),
            ManifestOverride {
                explicit_id,
                invalid_explicit_id,
                label,
                description,
                loop_clip: entry.loop_clip,
            },
        );
    }

    map
}

fn validate_vrma_file(path: &Path, canonical_dir: &Path) -> Result<(PathBuf, u64), String> {
    let meta = fs::symlink_metadata(path).map_err(|_| "动作文件不存在".to_string())?;
    if !meta.is_file() || meta.file_type().is_symlink() {
        return Err("这不是普通的动作文件，小黑读不了".into());
    }
    let file_len = meta.len();
    if !(GLB_HEADER_LEN..=MAX_VRMA_FILE_BYTES).contains(&file_len) {
        return Err("动作文件太大或太小了（要在 12 字节到 10 MB 之间）".into());
    }
    let canonical = fs::canonicalize(path).map_err(|_| "找不到这个动作文件".to_string())?;
    if canonical.parent() != Some(canonical_dir) {
        return Err("动作文件要放在动作文件夹里".into());
    }

    let mut file = File::open(&canonical).map_err(|_| "无法读取动作文件".to_string())?;
    let mut header = [0u8; 12];
    file.read_exact(&mut header)
        .map_err(|_| "动作文件不完整，可能坏了".to_string())?;
    if &header[0..4] != GLB_MAGIC {
        return Err("这不是小黑能用的动作文件（要 .vrma 格式）".into());
    }
    let version = u32::from_le_bytes([header[4], header[5], header[6], header[7]]);
    if version != GLB_VERSION {
        return Err("这个动作文件的版本太旧，小黑用不了".into());
    }
    let declared_len = u64::from(u32::from_le_bytes([
        header[8], header[9], header[10], header[11],
    ]));
    if declared_len < GLB_HEADER_LEN || declared_len > file_len {
        return Err("动作文件不完整，可能坏了".into());
    }

    Ok((canonical, file_len))
}

#[cfg(target_os = "windows")]
fn display_path_for_explorer(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{unc}"));
    }
    if let Some(local) = raw.strip_prefix(r"\\?\") {
        return PathBuf::from(local);
    }
    path.to_path_buf()
}

impl AnimationLibrary {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            state: Mutex::new(LibrarySnapshot::default()),
        }
    }

    /// 确保 `animations/` 目录和中文说明 `README.txt` 存在，并返回规范化后的目录路径。
    pub fn ensure_dir(&self) -> Result<PathBuf, String> {
        fs::create_dir_all(&self.dir).map_err(|e| format!("没能创建动作文件夹：{e}"))?;
        let canonical_dir =
            fs::canonicalize(&self.dir).map_err(|e| format!("找不到动作文件夹：{e}"))?;
        let readme_path = canonical_dir.join("README.txt");
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&readme_path)
        {
            Ok(mut file) => {
                let _ = file.write_all(README_CONTENT.as_bytes());
            }
            Err(err) if err.kind() == ErrorKind::AlreadyExists => {}
            Err(_) => {}
        }
        Ok(canonical_dir)
    }

    fn scan_canonical_dir(
        canonical_dir: &Path,
    ) -> Result<(Vec<CustomAnimationInfo>, HashMap<String, PathBuf>), String> {
        let manifests = load_manifest_map(canonical_dir);
        let read_dir =
            fs::read_dir(canonical_dir).map_err(|e| format!("读不了动作文件夹：{e}"))?;

        let mut candidates: Vec<(String, PathBuf)> = Vec::new();
        for entry in read_dir.flatten() {
            let file_name = entry.file_name().to_string_lossy().into_owned();
            if is_plain_vrma_filename(&file_name) {
                candidates.push((file_name, entry.path()));
            }
        }
        candidates.sort_by_key(|a| a.0.to_ascii_lowercase());

        let mut items = Vec::new();
        let mut whitelist = HashMap::new();
        let mut seen_ids = HashSet::new();

        for (file_name, path) in candidates {
            if items.len() >= MAX_CUSTOM_ANIMATIONS {
                break;
            }
            let Ok((canonical_file, file_size)) = validate_vrma_file(&path, canonical_dir) else {
                continue;
            };

            let manifest = manifests.get(&file_name.to_ascii_lowercase());
            if manifest.is_some_and(|m| m.invalid_explicit_id) {
                continue;
            }

            let stem = Path::new(&file_name)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("");
            let fallback = fallback_id_from_stem(stem);
            // 带中文的文件名本身就是最好的展示名（ID 只能是英文）
            let named_by_file = !stem.is_ascii();
            let Some(id) = manifest
                .and_then(|m| m.explicit_id.clone())
                .or_else(|| derive_id_from_stem(stem))
                .or(fallback)
            else {
                continue;
            };
            if !is_valid_custom_id(&id) || !seen_ids.insert(id.clone()) {
                continue;
            }

            let label = manifest
                .and_then(|m| m.label.clone())
                .or_else(|| {
                    named_by_file
                        .then(|| sanitize_text(stem, 48))
                        .filter(|s| !s.is_empty())
                })
                .unwrap_or_else(|| id.clone());
            let description = manifest
                .and_then(|m| m.description.clone())
                .unwrap_or_else(|| format!("用户自定义动作（{label}）"));
            let loop_clip = manifest.and_then(|m| m.loop_clip).unwrap_or(true);

            whitelist.insert(id.clone(), canonical_file);
            items.push(CustomAnimationInfo {
                id,
                label,
                description,
                loop_clip,
                file_name,
                file_size,
            });
        }

        Ok((items, whitelist))
    }

    /// 扫描 `animations/` 目录、刷新内存白名单快照，返回 `(最新清单, 是否发生变化)`。
    pub fn scan_and_refresh(&self) -> Result<(Vec<CustomAnimationInfo>, bool), String> {
        let canonical_dir = self.ensure_dir()?;
        let (items, whitelist) = Self::scan_canonical_dir(&canonical_dir)?;
        let mut snapshot = self
            .state
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        let changed = snapshot.items != items;
        snapshot.initialized = true;
        snapshot.items = items.clone();
        snapshot.whitelist = whitelist;
        Ok((items, changed))
    }

    /// 返回当前已加载的自定义动作列表；若尚未初始化且目录存在则只读扫描一次，保证重启后立即可用。
    pub fn current_list(&self) -> Vec<CustomAnimationInfo> {
        {
            let snapshot = self
                .state
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            if snapshot.initialized {
                return snapshot.items.clone();
            }
        }
        let Ok(canonical_dir) = fs::canonicalize(&self.dir) else {
            return Vec::new();
        };
        let Ok((items, whitelist)) = Self::scan_canonical_dir(&canonical_dir) else {
            return Vec::new();
        };
        let mut snapshot = self
            .state
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        snapshot.initialized = true;
        snapshot.items = items.clone();
        snapshot.whitelist = whitelist;
        items
    }

    /// 仅按扫描白名单中的合法 ID 读取对应 `.vrma` 字节（严禁任何外部路径）。
    pub fn read_bytes(&self, id: &str) -> Result<Vec<u8>, String> {
        if !is_valid_custom_id(id) {
            return Err("找不到这个自定义动作".into());
        }
        let initialized = self
            .state
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .initialized;
        if !initialized {
            let _ = self.scan_and_refresh();
        }
        let path = {
            let snapshot = self
                .state
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            snapshot
                .whitelist
                .get(id)
                .cloned()
                .ok_or_else(|| "未找到对应的自定义动作".to_string())?
        };
        let canonical_dir = fs::canonicalize(&self.dir)
            .map_err(|_| "打不开动作文件夹".to_string())?;
        let (canonical_file, _) = validate_vrma_file(&path, &canonical_dir)?;
        // 校验和读取之间文件可能被换成大文件：最多只读上限多一个字节。
        let mut bytes = Vec::new();
        File::open(&canonical_file)
            .and_then(|file| file.take(MAX_VRMA_FILE_BYTES + 1).read_to_end(&mut bytes))
            .map_err(|_| "无法读取动作文件".to_string())?;
        if bytes.len() as u64 > MAX_VRMA_FILE_BYTES {
            return Err("动作文件超出 10 MB 上限".into());
        }
        Ok(bytes)
    }

    /// 确保动作目录存在后，在 Windows 资源管理器中打开该目录。
    pub fn open_dir(&self) -> Result<PathBuf, String> {
        let canonical_dir = self.ensure_dir()?;
        #[cfg(target_os = "windows")]
        {
            let target = display_path_for_explorer(&canonical_dir);
            let explorer = std::env::var_os("SystemRoot")
                .map(PathBuf::from)
                .filter(|root| root.is_absolute())
                .map(|root| root.join("explorer.exe"))
                .filter(|exe| exe.is_file())
                .unwrap_or_else(|| PathBuf::from(r"C:\Windows\explorer.exe"));
            std::process::Command::new(explorer)
                .arg(&target)
                .spawn()
                .map_err(|e| format!("无法打开动作文件夹：{e}"))?;
            Ok(target)
        }
        #[cfg(not(target_os = "windows"))]
        {
            Ok(canonical_dir)
        }
    }
}

#[tauri::command]
pub fn cmd_list_custom_animations(
    window: WebviewWindow,
    notify: Option<bool>,
    state: tauri::State<'_, AnimationLibrary>,
) -> Result<Vec<CustomAnimationInfo>, String> {
    if !matches!(window.label(), "main" | "chat") {
        return Err("当前窗口无权访问自定义动作库".into());
    }
    let (items, changed) = state.scan_and_refresh()?;
    if notify == Some(true) || changed {
        let _ = window.app_handle().emit("evt_animations_updated", &items);
    }
    Ok(items)
}

#[tauri::command]
pub fn cmd_read_custom_animation(
    window: WebviewWindow,
    id: String,
    state: tauri::State<'_, AnimationLibrary>,
) -> Result<tauri::ipc::Response, String> {
    if window.label() != "main" {
        return Err("仅桌宠渲染窗口可读取动作字节".into());
    }
    let bytes = state.read_bytes(&id)?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub fn cmd_open_animations_dir(
    window: WebviewWindow,
    state: tauri::State<'_, AnimationLibrary>,
) -> Result<String, String> {
    if window.label() != "chat" {
        return Err("请在设置窗口里打开动作文件夹".into());
    }
    let dir = state.open_dir()?;
    Ok(dir.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(tag: &str) -> Self {
            let unique = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "xiaohei_anim_test_{tag}_{}_{}",
                std::process::id(),
                unique
            ));
            let _ = fs::remove_dir_all(&path);
            Self { path }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn make_valid_glb(body: &[u8]) -> Vec<u8> {
        let total = (GLB_HEADER_LEN as usize + body.len()) as u32;
        let mut bytes = Vec::with_capacity(total as usize);
        bytes.extend_from_slice(GLB_MAGIC);
        bytes.extend_from_slice(&GLB_VERSION.to_le_bytes());
        bytes.extend_from_slice(&total.to_le_bytes());
        bytes.extend_from_slice(body);
        bytes
    }

    #[test]
    fn creates_dir_and_readme_without_overwriting_existing_readme() {
        let temp = TempDir::new("readme");
        let anim_dir = temp.path.join("animations");
        let lib = AnimationLibrary::new(anim_dir.clone());

        let (items, changed) = lib.scan_and_refresh().unwrap();
        assert!(items.is_empty());
        assert!(!changed);

        let readme = anim_dir.join("README.txt");
        assert!(readme.is_file());
        let text = fs::read_to_string(&readme).unwrap();
        // 说明写给普通用户看：要讲清楚放什么文件、去哪里点重新扫描
        assert!(text.contains(".vrma"));
        assert!(text.contains("重新扫描"));

        fs::write(&readme, "用户自定义备注").unwrap();
        lib.scan_and_refresh().unwrap();
        assert_eq!(fs::read_to_string(&readme).unwrap(), "用户自定义备注");
    }

    #[test]
    fn scans_valid_glb_merges_manifest_and_blocks_security_violations() {
        let temp = TempDir::new("scan_security");
        let anim_dir = temp.path.join("animations");
        let lib = AnimationLibrary::new(anim_dir.clone());
        lib.ensure_dir().unwrap();

        let valid_moonwalk = make_valid_glb(b"{\"scene\":0}");
        fs::write(anim_dir.join("moonwalk.vrma"), &valid_moonwalk).unwrap();
        fs::write(anim_dir.join("plain_spin.vrma"), make_valid_glb(b"{}")).unwrap();

        // 1. 与内置 12 个 ID 冲突（direct filename）
        fs::write(anim_dir.join("idle.vrma"), make_valid_glb(b"{}")).unwrap();
        // 2. 与内置 ID 通过 manifest 冲突
        fs::write(anim_dir.join("sneaky_builtin.vrma"), make_valid_glb(b"{}")).unwrap();
        // 3. 非法 ID（路径穿越 / 大写空格）
        fs::write(anim_dir.join("bad_path_id.vrma"), make_valid_glb(b"{}")).unwrap();
        fs::write(anim_dir.join("bad_upper_id.vrma"), make_valid_glb(b"{}")).unwrap();
        // 4. 非 glTF 魔数头与错误 GLB 版本
        fs::write(anim_dir.join("fake_text.vrma"), b"not a glb binary").unwrap();
        let mut bad_ver = make_valid_glb(b"{}");
        bad_ver[4..8].copy_from_slice(&1u32.to_le_bytes());
        fs::write(anim_dir.join("old_version.vrma"), bad_ver).unwrap();
        // 5. 超出 10 MB 上限
        let oversized = vec![0u8; (MAX_VRMA_FILE_BYTES + 1) as usize];
        fs::write(anim_dir.join("too_big.vrma"), oversized).unwrap();
        // 6. 子目录内文件不应被跨目录加载
        fs::create_dir_all(anim_dir.join("nested")).unwrap();
        fs::write(anim_dir.join("nested/hidden.vrma"), make_valid_glb(b"{}")).unwrap();

        fs::write(
            anim_dir.join("manifest.json"),
            serde_json::json!({
                "clips": [
                    {
                        "file": "moonwalk.vrma",
                        "id": "cool_moonwalk",
                        "label": "太空步",
                        "description": "酷炫滑步\n换行测试",
                        "loop": false
                    },
                    { "file": "sneaky_builtin.vrma", "id": "dance_step" },
                    { "file": "bad_path_id.vrma", "id": "../evil" },
                    { "file": "bad_upper_id.vrma", "id": "Bad Upper" },
                    { "file": "../README.txt", "id": "escape" },
                    { "file": "nested/hidden.vrma", "id": "nested_escape" }
                ]
            })
            .to_string(),
        )
        .unwrap();

        let (items, changed) = lib.scan_and_refresh().unwrap();
        assert!(changed);
        assert_eq!(items.len(), 2);

        let moon = items.iter().find(|c| c.id == "cool_moonwalk").unwrap();
        assert_eq!(moon.label, "太空步");
        assert_eq!(moon.description, "酷炫滑步 换行测试");
        assert!(!moon.loop_clip);
        assert_eq!(moon.file_name, "moonwalk.vrma");
        assert_eq!(moon.file_size, valid_moonwalk.len() as u64);

        let spin = items.iter().find(|c| c.id == "plain_spin").unwrap();
        assert_eq!(spin.id, "plain_spin");
        assert!(spin.loop_clip);

        // 仅允许按白名单 ID 读取
        assert_eq!(lib.read_bytes("cool_moonwalk").unwrap(), valid_moonwalk);
        assert!(lib.read_bytes("../README.txt").is_err());
        assert!(lib.read_bytes("idle").is_err());
        assert!(lib.read_bytes("fake_text").is_err());
        assert!(lib.read_bytes("too_big").is_err());
        assert!(lib.read_bytes("nested_escape").is_err());

        // 二次无变化扫描 changed == false
        let (items_again, changed_again) = lib.scan_and_refresh().unwrap();
        assert_eq!(items_again, items);
        assert!(!changed_again);
    }

    #[test]
    fn chinese_file_names_get_a_stable_id_and_keep_their_name_as_label() {
        let tmp = TempDir::new("chinese");
        let anim_dir = tmp.path.join("animations");
        fs::create_dir_all(&anim_dir).unwrap();
        fs::write(anim_dir.join("跳舞.vrma"), make_valid_glb(b"{}")).unwrap();
        fs::write(anim_dir.join("挥手.vrma"), make_valid_glb(b"{}")).unwrap();
        let lib = AnimationLibrary::new(anim_dir.clone());
        let (items, _) = lib.scan_and_refresh().unwrap();
        assert_eq!(items.len(), 2);
        let dance = items.iter().find(|c| c.file_name == "跳舞.vrma").unwrap();
        assert_eq!(dance.label, "跳舞");
        assert!(is_valid_custom_id(&dance.id));
        assert_eq!(Some(dance.id.clone()), fallback_id_from_stem("跳舞"));
        assert_ne!(fallback_id_from_stem("跳舞"), fallback_id_from_stem("挥手"));
        assert!(lib.read_bytes(&dance.id).is_ok());
        // 有英文的名字仍按原规则（内置名照样拒绝），不走兜底
        assert_eq!(fallback_id_from_stem("idle"), None);
        assert_eq!(fallback_id_from_stem("跳舞2"), None);
        fs::write(anim_dir.join("跳舞2.vrma"), make_valid_glb(b"{}")).unwrap();
        let (items, _) = lib.scan_and_refresh().unwrap();
        let second = items.iter().find(|c| c.file_name == "跳舞2.vrma").unwrap();
        assert_eq!((second.id.as_str(), second.label.as_str()), ("2", "跳舞2"));
    }

    #[test]
    fn tolerates_corrupt_manifest_and_clears_removed_clips_on_rescan() {
        let temp = TempDir::new("rescan_remove");
        let anim_dir = temp.path.join("animations");
        let lib = AnimationLibrary::new(anim_dir.clone());
        lib.ensure_dir().unwrap();

        fs::write(anim_dir.join("manifest.json"), b"{ not valid json").unwrap();
        let bytes = make_valid_glb(b"{}");
        fs::write(anim_dir.join("wave_hi.vrma"), &bytes).unwrap();

        let (items, _) = lib.scan_and_refresh().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, "wave_hi");
        assert_eq!(lib.read_bytes("wave_hi").unwrap(), bytes);

        fs::remove_file(anim_dir.join("wave_hi.vrma")).unwrap();
        let (after, changed) = lib.scan_and_refresh().unwrap();
        assert!(after.is_empty());
        assert!(changed);
        assert!(lib.read_bytes("wave_hi").is_err());
    }
}
