pub mod local_tools;
mod process;
#[cfg(all(test, windows))]
mod agent_flow_tests;
#[cfg(all(test, windows))]
mod sidecar_tests;
mod transport;

use process::{binary, check_binary_status, has_workspace_config, next_log_path, read_log_tail, BinaryStatus, ProcessJob};

use crate::cloud::{
    delete_credential, load_credential, save_credential, shared_deepseek_credentials,
    shared_profile_info, CloudState,
};
use crate::tray::{OfficeTrayStatus, TrayState};
use http_body_util::BodyExt;
use hyper::{body::Incoming, Method};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs::{self, File},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex, MutexGuard,
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tokio::{
    process::{Child, Command},
    time::sleep,
};
use transport::{
    card_permission, identifier, message as display_message, prompt_body, DisplayMessage, SseFrames,
    Transport,
};
use uuid::Uuid;

const CRUSH_VERSION: &str = "0.102.0";
const OFFICE_CREDENTIAL: &str = "office-provider";
/// 派小帮手的工具都关掉。小帮手干活时窗口里看不到它在做什么；它要动手前问的那句也不会弹出来，
/// 任务就一直干等；超过一分钟还会转到后台，窗口说“做完了”，文件却还在改。让小黑自己一步步做。
const HELPER_TOOLS: [&str; 5] = [
    "agent",
    "agent_dispatch",
    "agent_send",
    "agent_status",
    "agent_stop",
];
const HISTORY_LIMIT: usize = 240;
const MESSAGE_THROTTLE: Duration = Duration::from_millis(60);
/// “做完了”先到、最后一句话后到时，最多等这么久。
const LAST_WORDS: Duration = Duration::from_millis(800);
/// 点了停止以后最多等这么久，还没停就强制断开。
const STOP_PATIENCE: Duration = Duration::from_secs(15);

/// 办公窗口靠 revision 丢掉过期的推送。换一个办公助手进程后 revision 也必须接着涨，
/// 不然重连同一个目录时，新进程从 0 数起的推送会全被当成旧的丢掉，界面卡在断开前的样子。
fn next_revision() -> u64 {
    static REVISION: AtomicU64 = AtomicU64::new(0);
    REVISION.fetch_add(1, Ordering::Relaxed) + 1
}

pub struct OfficeState {
    dir: PathBuf,
    profile: Mutex<ProviderProfile>,
    last_workspace: Mutex<Option<String>>,
    active: Mutex<Option<Arc<OfficeRuntime>>>,
    command: tokio::sync::Mutex<()>,
}

impl OfficeState {
    pub fn new(dir: PathBuf) -> Self {
        let dir = dir.join("office");
        Self {
            profile: Mutex::new(read_json(&dir.join("provider.json")).unwrap_or_default()),
            last_workspace: Mutex::new(read_json(&dir.join("workspace.json"))),
            active: Mutex::new(None),
            command: tokio::sync::Mutex::new(()),
            dir,
        }
    }

    fn current(&self) -> Result<Arc<OfficeRuntime>, String> {
        lock(&self.active)
            .clone()
            .ok_or_else(|| "请先选一个文件夹".into())
    }

    fn status(&self) -> OfficeView {
        self.current().map_or_else(
            |_| OfficeView {
                path: lock(&self.last_workspace).clone(),
                revision: next_revision(),
                ..Default::default()
            },
            |runtime| lock(&runtime.view).clone(),
        )
    }

    fn tray_status(&self) -> OfficeTrayStatus {
        self.current().map_or(OfficeTrayStatus::Idle, |runtime| {
            lock(&runtime.view).tray_status()
        })
    }
}

pub fn shutdown(app: &AppHandle) {
    if let Some(state) = app.try_state::<OfficeState>() {
        if let Some(runtime) = lock(&state.active).take() {
            runtime.stop();
        }
    }
}

impl Drop for OfficeState {
    fn drop(&mut self) {
        if let Some(runtime) = lock(&self.active).take() {
            runtime.stop();
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Option<T> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

fn write_json(path: &Path, value: &impl Serialize) -> Result<(), String> {
    let saving = |e: &dyn std::fmt::Display| format!("整理文件的设置没保存上：{e}");
    fs::create_dir_all(path.parent().ok_or("找不到保存设置的文件夹，请重启小黑再试")?).map_err(|e| saving(&e))?;
    let temp = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
    fs::write(&temp, serde_json::to_vec(value).map_err(|e| saving(&e))?).map_err(|e| saving(&e))?;
    fs::rename(&temp, path).map_err(|e| {
        let _ = fs::remove_file(temp);
        saving(&e)
    })
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProviderProfile {
    shared: bool,
    base_url: String,
    model: String,
}

impl Default for ProviderProfile {
    fn default() -> Self {
        Self {
            shared: true,
            base_url: "https://api.deepseek.com/v1".into(),
            model: "deepseek-flash".into(),
        }
    }
}

impl ProviderProfile {
    /// 用户从网页复制的地址、模型 ID 常带首尾空格：Url::parse 会默默忽略，校验能过，
    /// 但原样写进办公助手配置后它连不上。存之前先修整。
    fn cleaned(shared: bool, base_url: &str, model: &str) -> Self {
        Self {
            shared,
            base_url: base_url.trim().trim_end_matches('/').to_owned(),
            model: model.trim().to_owned(),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderView {
    #[serde(flatten)]
    profile: ProviderProfile,
    has_key: bool,
}

fn shared_office_base_url(chat_base_url: &str) -> String {
    let trimmed = chat_base_url.trim().trim_end_matches('/');
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("https://api.deepseek.com") {
        ProviderProfile::default().base_url
    } else {
        trimmed.to_owned()
    }
}

fn provider_view(office: &OfficeState, cloud: &CloudState) -> ProviderView {
    let mut profile = lock(&office.profile).clone();
    let has_key = if profile.shared {
        if let Ok((model, base_url)) = shared_profile_info(cloud) {
            profile.model = model;
            profile.base_url = shared_office_base_url(&base_url);
        }
        shared_deepseek_credentials(cloud).is_ok()
    } else {
        load_credential(OFFICE_CREDENTIAL).ok().flatten().is_some()
    };
    ProviderView { profile, has_key }
}

fn validate_provider(profile: &ProviderProfile) -> Result<(), String> {
    if profile.shared {
        return Ok(());
    }
    let candidate =
        reqwest::Url::parse(&profile.base_url).map_err(|_| "接口地址的格式不对，请检查一下")?;
    let loopback = matches!(
        candidate.host_str(),
        Some("localhost" | "127.0.0.1" | "[::1]")
    );
    if (candidate.scheme() != "https" && !(candidate.scheme() == "http" && loopback))
        || candidate.host_str().is_none()
        || !candidate.username().is_empty()
        || candidate.password().is_some()
        || candidate.query().is_some()
        || candidate.fragment().is_some()
    {
        return Err("接口地址要以 https:// 开头（本机地址可以用 http://）".into());
    }
    if profile.model.is_empty()
        || profile.model.len() > 160
        || profile.model.chars().any(char::is_control)
    {
        return Err("请填写正确的模型名称".into());
    }
    Ok(())
}

fn provider_configuration(profile: &ProviderProfile, model: &str) -> Value {
    // DeepSeek 能装 1M、一次最多写 384K，而且思考也算在一次的字数里：
    // 只给 8192 的话，想久一点文件就会写到一半被掐断。别家接口不确定，保持保守的数。
    let deepseek = reqwest::Url::parse(&profile.base_url)
        .ok()
        .and_then(|url| url.host_str().map(str::to_owned))
        .is_some_and(|host| host == "deepseek.com" || host.ends_with(".deepseek.com"));
    let (window, reply) = if deepseek { (256_000, 32_768) } else { (64_000, 8_192) };
    let model_config = json!({
        "id": model, "name": model, "context_window": window, "default_max_tokens": reply
    });
    json!({
        "options": { "disabled_tools": HELPER_TOOLS },
        "providers": {
            "xiaohei": {
                "name": "Xiaohei", "type": "completions", "base_url": profile.base_url,
                "api_key": "$XIAOHEI_OFFICE_API_KEY", "models": [model_config]
            }
        },
        "models": {
            "large": {"provider": "xiaohei", "model": model},
            "small": {"provider": "xiaohei", "model": model}
        }
    })
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Trust {
    Plan,
    #[default]
    Ask,
    Full,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
struct OfficeSession {
    id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    updated_at: i64,
    #[serde(default)]
    parent_session_id: String,
    #[serde(default)]
    is_busy: bool,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeView {
    path: Option<String>,
    connected: bool,
    sessions: Vec<OfficeSession>,
    session: Option<String>,
    messages: Vec<DisplayMessage>,
    permissions: Vec<Value>,
    questions: Vec<Value>,
    trust: Trust,
    ambient_allowed: bool,
    busy: bool,
    #[serde(skip)]
    completed: bool,
    /// 上网查资料超过一分钟会转到后台：这里记着还有哪几份没查完。
    #[serde(skip)]
    research: Vec<String>,
    /// 手上的活停了，在等后台查完。查完 Crush 会自己接着做，那一轮没有我们给的编号。
    #[serde(skip)]
    awaiting_research: bool,
    problem: Option<String>,
    revision: u64,
    #[serde(default)]
    workspace_config_warning: bool,
}

impl OfficeView {
    fn tray_status(&self) -> OfficeTrayStatus {
        if !self.permissions.is_empty() || !self.questions.is_empty() {
            OfficeTrayStatus::Waiting
        } else if self.problem.is_some() {
            OfficeTrayStatus::Review
        } else if self.busy {
            OfficeTrayStatus::Working
        } else if self.completed {
            OfficeTrayStatus::Completed
        } else {
            OfficeTrayStatus::Idle
        }
    }

    fn finish_run(&mut self, run: &mut Option<String>, payload: &Value) -> Option<&'static str> {
        match payload["run_id"].as_str().filter(|id| !id.is_empty()) {
            Some(event_id) => {
                if run
                    .as_deref()
                    .map_or(!self.busy, |expected| expected != event_id)
                {
                    return None;
                }
            }
            None if self.awaiting_research => {}
            None => return None,
        }
        *run = None;
        let error = payload["error"].as_str().filter(|s| !s.is_empty());
        // 说到一半点停止时，Crush 报的是 Go 的 “context canceled”，cancelled 却不是 true
        let cancelled = payload["cancelled"].as_bool() == Some(true)
            || error.is_some_and(|text| text.contains("context canceled"));
        self.awaiting_research = !self.research.is_empty() && error.is_none() && !cancelled;
        if self.awaiting_research {
            // 资料还在后台查，查完它会自己接着写文件：这时不能说“做完了”
            return Some("");
        }
        self.research.clear();
        self.busy = false;
        self.permissions.clear();
        self.questions.clear();
        self.problem = error.filter(|_| !cancelled).map(str::to_owned);
        self.completed = self.problem.is_none() && !cancelled;
        Some(if self.completed {
            "completed"
        } else if self.problem.is_some() {
            "failed"
        } else {
            ""
        })
    }
}

struct OfficeRuntime {
    transport: Transport,
    child: Mutex<Child>,
    job: Mutex<Option<ProcessJob>>,
    closed: AtomicBool,
    path: String,
    data_dir: PathBuf,
    client: String,
    workspace: Mutex<String>,
    run: Mutex<Option<String>>,
    view: Mutex<OfficeView>,
    last_message_broadcast: Mutex<Option<Instant>>,
    /// 有一条消息更新因为节流还没推给办公窗口。
    message_pending: AtomicBool,
    /// 这次启动的日志，办公助手中途崩了要把最后几行带给用户。
    log_path: PathBuf,
}

impl OfficeRuntime {
    fn stop(&self) {
        self.closed.store(true, Ordering::Release);
        let _ = lock(&self.child).start_kill();
        let _ = lock(&self.job).take();
    }

    /// 这个文件夹上次选的是哪一档。
    fn trust_file(&self) -> PathBuf {
        self.data_dir.join("xiaohei-trust.json")
    }

    fn working(&self) -> bool {
        let view = lock(&self.view);
        view.busy || !view.permissions.is_empty() || !view.questions.is_empty()
    }

    fn route(&self, suffix: &str) -> String {
        format!("/v1/workspaces/{}{suffix}", lock(&self.workspace))
    }

    async fn attach_workspace(&self) -> Result<(), String> {
        let response = self
            .transport
            .json(
                Method::POST,
                "/v1/workspaces",
                Some(json!({
                    "path": self.path,
                    "client_id": self.client,
                    "data_dir": self.data_dir,
                    "permission_mode": "normal"
                })),
            )
            .await?;
        let id = response["id"].as_str().ok_or("整理文件那边没有回应，请点「重新连接」")?;
        *lock(&self.workspace) = identifier(id)?.to_owned();
        Ok(())
    }

    async fn subscribe(&self) -> Result<Incoming, String> {
        self.transport
            .request(
                Method::GET,
                &self.route(&format!("/events?client_id={}", self.client)),
                None,
                true,
            )
            .await
    }

    async fn read_sessions(&self) -> Result<Vec<OfficeSession>, String> {
        let result = self
            .transport
            .json(Method::GET, &self.route("/sessions"), None)
            .await?;
        let mut sessions = serde_json::from_value::<Option<Vec<OfficeSession>>>(result)
            .map_err(|_| "整理文件的对话列表读不出来，请点「重新连接」".to_string())?
            .unwrap_or_default();
        sessions.retain(|session| session.parent_session_id.is_empty());
        sessions.sort_by_key(|session| std::cmp::Reverse(session.updated_at));
        Ok(sessions)
    }

    async fn show_session(&self, session: Option<String>) -> Result<(), String> {
        let id = session.as_deref().unwrap_or_default();
        if !id.is_empty() {
            identifier(id)?;
        }
        let messages = if id.is_empty() {
            Vec::new()
        } else {
            let value = self
                .transport
                .json(
                    Method::GET,
                    &self.route(&format!("/sessions/{id}/messages")),
                    None,
                )
                .await;
            match value {
                Ok(value) => {
                    let mut messages: Vec<_> = value
                        .as_array()
                        .into_iter()
                        .flatten()
                        .rev()
                        .filter_map(display_message)
                        .take(HISTORY_LIMIT)
                        .collect();
                    messages.reverse();
                    messages
                }
                // 旧对话大到读不出来，不能让整个文件夹从此连不上：对话照样能接着说
                Err(e) if e == transport::TOO_LONG => vec![transport::unreadable_history()],
                Err(e) => return Err(e),
            }
        };
        {
            let mut view = lock(&self.view);
            if view.session != session {
                view.completed = false;
            }
            view.session = session.clone();
            view.messages = messages;
            view.permissions.clear();
            view.questions.clear();
            view.problem = None;
        }
        self.transport
            .json(
                Method::POST,
                &self.route(&format!("/current-session?client_id={}", self.client)),
                Some(json!({
                    "session_id": id
                })),
            )
            .await?;
        Ok(())
    }

    async fn restore(&self) -> Result<(), String> {
        let mut sessions = self.read_sessions().await?;
        let last = lock(&self.view)
            .session
            .clone()
            .or_else(|| read_json(&self.data_dir.join("xiaohei-session.json")));
        let mut selected = last
            .filter(|id| sessions.iter().any(|s| &s.id == id))
            .or_else(|| sessions.first().map(|s| s.id.clone()));
        if selected.is_none() {
            // 新接入空工作目录时自动创建首个默认会话，降低用户上手门槛
            if let Ok(created) = self
                .transport
                .json(
                    Method::POST,
                    &self.route("/sessions"),
                    Some(json!({ "title": "新任务" })),
                )
                .await
            {
                if let Some(created_id) = created["id"].as_str().map(str::to_owned) {
                    if let Ok(fresh) = self.read_sessions().await {
                        sessions = fresh;
                    }
                    selected = Some(created_id);
                }
            }
        }
        {
            let mut view = lock(&self.view);
            view.busy = sessions
                .iter()
                .any(|s| Some(&s.id) == selected.as_ref() && s.is_busy);
            if !view.busy {
                *lock(&self.run) = None;
                view.research.clear();
                view.awaiting_research = false;
            } else {
                view.completed = false;
            }
            view.sessions = sessions;
        }
        self.show_session(selected).await?;
        let _ = self.remember_session();
        lock(&self.view).connected = true;
        Ok(())
    }

    fn remember_session(&self) -> Result<(), String> {
        if let Some(session) = lock(&self.view).session.clone() {
            write_json(&self.data_dir.join("xiaohei-session.json"), &session)?;
        }
        Ok(())
    }
}

impl Drop for OfficeRuntime {
    fn drop(&mut self) {
        self.stop();
    }
}

fn notify_companion(app: &AppHandle, status: &str) {
    let _ = app.emit_to("main", "office-companion", json!({"status": status}));
}

fn refresh_tray(app: &AppHandle) {
    if let (Some(office), Some(tray)) =
        (app.try_state::<OfficeState>(), app.try_state::<TrayState>())
    {
        if tray.office_status() == office.tray_status() {
            return;
        }
        let handle = app.clone();
        // Read again on the menu thread so delayed updates cannot restore an older result.
        let _ = app.run_on_main_thread(move || {
            if let (Some(office), Some(tray)) = (
                handle.try_state::<OfficeState>(),
                handle.try_state::<TrayState>(),
            ) {
                let status = office.tray_status();
                tray.update_office(status);
                let _ = handle.emit_to("main", "evt_office_badge", status.code());
            }
        });
    }
}

/// 命令直接返回的画面也要领一个新编号，不然刚好在路上的旧推送会把它盖回去。
fn fresh_snapshot(runtime: &OfficeRuntime) -> OfficeView {
    let mut view = lock(&runtime.view);
    view.revision = next_revision();
    view.clone()
}

fn broadcast(app: &AppHandle, runtime: &OfficeRuntime) {
    runtime.message_pending.store(false, Ordering::Release);
    let snapshot = fresh_snapshot(runtime);
    let _ = app.emit_to("office", "office-update", snapshot);
    refresh_tray(app);
}

fn native_config(state: &OfficeState, cloud: &CloudState) -> Result<(PathBuf, String), String> {
    let mut profile = lock(&state.profile).clone();
    let (key, model) = if profile.shared {
        let (key, model, chat_base) = shared_deepseek_credentials(cloud)?;
        profile.base_url = shared_office_base_url(&chat_base);
        (key, model)
    } else {
        validate_provider(&profile)?;
        let key = load_credential(OFFICE_CREDENTIAL)?.ok_or("还没填 API Key，请先在「设置 → 模型」填好")?;
        (key, profile.model.clone())
    };
    let config = state.dir.join("crush-config");
    write_json(
        &config.join("crush.json"),
        &provider_configuration(&profile, &model),
    )?;
    Ok((config, key))
}

fn canonical_folder(input: &str) -> Result<String, String> {
    let path = Path::new(input)
        .canonicalize()
        .map_err(|e| format!("打不开这个文件夹：{e}"))?;
    if !path.is_dir() {
        return Err("请选一个文件夹".into());
    }
    let text = path.to_str().ok_or("这个文件夹的名字里有不支持的字符，请换一个文件夹")?;
    let text = if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else {
        text.strip_prefix(r"\\?\").unwrap_or(text).to_owned()
    };
    Ok(text)
}

fn workspace_data(dir: &Path, path: &str) -> Result<PathBuf, String> {
    let mut registry: std::collections::BTreeMap<String, String> =
        read_json(&dir.join("workspace-ids.json")).unwrap_or_default();
    let id = registry
        .entry(path.to_owned())
        .or_insert_with(|| Uuid::new_v4().to_string())
        .clone();
    identifier(&id)?;
    write_json(&dir.join("workspace-ids.json"), &registry)?;
    let result = dir.join("workspaces").join(id);
    fs::create_dir_all(&result).map_err(|e| format!("没能创建整理文件用的数据文件夹：{e}"))?;
    Ok(result)
}

#[cfg(windows)]
fn launch_crush(
    executable: &Path,
    dir: &Path,
    config: &Path,
    log: &Path,
    pipe_name: &str,
    key: &str,
) -> Result<Child, String> {
    let log = File::create(log).map_err(|e| format!("没能创建整理文件的日志：{e}"))?;
    let stderr = log
        .try_clone()
        .map_err(|e| format!("没能创建整理文件的日志：{e}"))?;
    Command::new(executable)
        .args(["server", "--host", &format!("npipe:////./pipe/{pipe_name}")])
        .current_dir(dir)
        .env("CRUSH_GLOBAL_CONFIG", config)
        .env("CRUSH_GLOBAL_DATA", dir)
        .env("CRUSH_PERMISSIONS_PIPED", "1")
        .env("XIAOHEI_OFFICE_API_KEY", key)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(stderr))
        .creation_flags(0x08000000)
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("整理文件功能没能启动：{e}"))
}

#[cfg(not(windows))]
fn launch_crush(
    _executable: &Path,
    _dir: &Path,
    _config: &Path,
    _log: &Path,
    _pipe_name: &str,
    _key: &str,
) -> Result<Child, String> {
    Err("整理文件目前只支持 Windows".into())
}

async fn connect_workspace(
    app: &AppHandle,
    state: &OfficeState,
    cloud: &CloudState,
    path: String,
) -> Result<OfficeView, String> {
    let _command = state.command.lock().await;
    let path = canonical_folder(&path)?;
    let previous = lock(&state.active).clone();
    if let Some(runtime) = &previous {
        if runtime.path == path && lock(&runtime.view).connected {
            return Ok(lock(&runtime.view).clone());
        }
        if runtime.working() {
            return Err("请等当前任务做完，或者先点「停止任务」".into());
        }
    }
    let executable = binary(app)?;
    let (config, key) = native_config(state, cloud)?;
    let data_dir = workspace_data(&state.dir, &path)?;
    let ambient_allowed = read_json(&data_dir.join("xiaohei-ambient.json")).unwrap_or(false);
    let old_runtime = lock(&state.active).take();
    if let Some(runtime) = old_runtime {
        runtime.stop();
        sleep(Duration::from_millis(80)).await;
    }
    refresh_tray(app);
    let config_warning = has_workspace_config(&path);
    let pipe_name = format!("xiaohei-crush-{}", Uuid::new_v4());
    let log_path = next_log_path(&state.dir);
    let child = launch_crush(
        &executable,
        &state.dir,
        &config,
        &log_path,
        &pipe_name,
        &key,
    )?;
    let job = ProcessJob::attach(&child);
    let runtime = Arc::new(OfficeRuntime {
        transport: Transport {
            pipe: format!(r"\\.\pipe\{pipe_name}"),
        },
        child: Mutex::new(child),
        job: Mutex::new(job),
        closed: AtomicBool::new(false),
        path: path.clone(),
        data_dir,
        client: Uuid::new_v4().to_string(),
        workspace: Mutex::new(String::new()),
        run: Mutex::new(None),
        view: Mutex::new(OfficeView {
            path: Some(path.clone()),
            ambient_allowed,
            workspace_config_warning: config_warning,
            revision: next_revision(),
            ..Default::default()
        }),
        last_message_broadcast: Mutex::new(None),
        message_pending: AtomicBool::new(false),
        log_path: log_path.clone(),
    });
    let mut ready = false;
    for _ in 0..200 {
        if runtime
            .transport
            .json(Method::GET, "/v1/health", None)
            .await
            .is_ok()
        {
            ready = true;
            break;
        }
        if lock(&runtime.child)
            .try_wait()
            .map_err(|e| e.to_string())?
            .is_some()
        {
            let tail = read_log_tail(&log_path, 4);
            return Err(if tail.is_empty() {
                "整理文件功能刚启动就停了，请检查「设置 → 模型」里的 API Key。".into()
            } else {
                format!("整理文件功能刚启动就停了：{tail}")
            });
        }
        sleep(Duration::from_millis(100)).await;
    }
    if !ready {
        return Err("整理文件功能 20 秒内没启动起来，请稍后再试".into());
    }
    let version = runtime
        .transport
        .json(Method::GET, "/v1/version", None)
        .await?;
    let returned_version = version["version"].as_str().unwrap_or_default();
    if returned_version.trim_start_matches('v') != CRUSH_VERSION {
        return Err(format!(
            "整理文件的组件版本不对（需要 {CRUSH_VERSION}，现在是 {returned_version}），请重新安装小黑"
        ));
    }
    runtime.attach_workspace().await?;
    let stream = runtime.subscribe().await?;
    runtime.restore().await?;
    let saved = read_json(&runtime.trust_file()).unwrap_or_default();
    apply_trust(&runtime, saved).await?;
    write_json(&state.dir.join("workspace.json"), &path)?;
    *lock(&state.last_workspace) = Some(path);
    *lock(&state.active) = Some(runtime.clone());
    refresh_tray(app);
    let event_runtime = runtime.clone();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        watch_events(app, event_runtime, stream).await;
    });
    let snapshot = lock(&runtime.view).clone();
    Ok(snapshot)
}

/// 让 Crush 真的进到这一档，界面跟着一起变。任务在做的时候 Crush 不让换“动手的人”，
/// 所以那时只能在「先问我」和「不用问我」之间换。
async fn apply_trust(runtime: &OfficeRuntime, trust: Trust) -> Result<(), String> {
    set_permission_mode(runtime, trust).await?;
    if !runtime.working() {
        let agent = if trust == Trust::Plan { "plan" } else { "coder" };
        runtime
            .transport
            .json(
                Method::POST,
                &runtime.route("/agent/main"),
                Some(json!({ "agent_id": agent })),
            )
            .await?;
    }
    lock(&runtime.view).trust = trust;
    Ok(())
}

async fn set_permission_mode(runtime: &OfficeRuntime, trust: Trust) -> Result<(), String> {
    let mode = if trust == Trust::Full { "sysadmin" } else { "normal" };
    runtime
        .transport
        .json(
            Method::POST,
            &runtime.route("/permissions/mode"),
            Some(json!({ "mode": mode })),
        )
        .await
        .map(|_| ())
}

/// 用户选了另一档。选好的档位按文件夹记住：以前每次重开小黑、换模型、换文件夹都会悄悄回到
/// 「先问我」，用户以为开着「不用问我」，改一点东西就被问一次。
async fn change_trust(runtime: &OfficeRuntime, trust: Trust) -> Result<(), String> {
    let old = lock(&runtime.view).trust;
    if runtime.working() && (trust == Trust::Plan) != (old == Trust::Plan) {
        return Err("等这个任务做完，再换成别的".into());
    }
    if let Err(error) = apply_trust(runtime, trust).await {
        if set_permission_mode(runtime, old).await.is_err() {
            // 说不清那边现在是哪一档，只能断开；断开后要能马上点「重新连接」
            disconnect(runtime, "整理文件那边没有回应，已经断开了。点「重新连接」可以接着之前的对话。");
        }
        return Err(error);
    }
    if trust == Trust::Full {
        // 正等着点头的那几步也不用再点了
        let waiting = lock(&runtime.view).permissions.clone();
        for permission in waiting {
            // 放不行的那张卡片还留着，照样能点
            let _ = allow_step(runtime, &permission).await;
        }
    }
    write_json(&runtime.trust_file(), &trust).map_err(|e| {
        // 没存上就把旧的也去掉：不能让收紧过的档位下次又悄悄放开
        let _ = fs::remove_file(runtime.trust_file());
        format!("已经改好了，但没能记住，下次打开要再选一次。{e}")
    })
}

/// 主动断开，并把界面收拾到能重新连接的样子：还留着“正在做”或没点的卡片，所有按钮都会是灰的。
fn disconnect(runtime: &OfficeRuntime, problem: &str) {
    runtime.stop();
    let mut view = lock(&runtime.view);
    *lock(&runtime.run) = None;
    view.connected = false;
    view.busy = false;
    view.completed = false;
    view.permissions.clear();
    view.questions.clear();
    view.problem = Some(problem.into());
}

/// 放行一步，并把它的卡片收起来。
async fn allow_step(runtime: &OfficeRuntime, permission: &Value) -> Result<(), String> {
    runtime
        .transport
        .json(
            Method::POST,
            &runtime.route("/permissions/grant"),
            Some(json!({"permission": permission, "action": "allow"})),
        )
        .await?;
    lock(&runtime.view)
        .permissions
        .retain(|request| request["id"] != permission["id"]);
    Ok(())
}

/// 「不用问我」时不该有审批卡。Crush 那边一般不会问，但换档那一刻已经排着队的几步还是会问过来，
/// 这里替用户放行，返回要放行的那一步。
fn step_to_allow(view: &OfficeView, event: &Value) -> Option<Value> {
    let payload = &event["payload"]["payload"];
    (view.trust == Trust::Full
        && event["type"] == "permission_request"
        && payload["id"].is_string()
        && payload["session_id"].as_str() == view.session.as_deref())
    .then(|| card_permission(payload))
}

async fn consume_stream(
    app: &AppHandle,
    runtime: &Arc<OfficeRuntime>,
    mut stream: Incoming,
) -> Result<(), String> {
    let mut frames = SseFrames::default();
    loop {
        // 消息按 60ms 节流推送；节流掉的最后一段要补推，不然工具跑起来之前那几个字会一直不显示。
        let next = if runtime.message_pending.load(Ordering::Acquire) {
            match tokio::time::timeout(MESSAGE_THROTTLE, stream.frame()).await {
                Ok(next) => next,
                Err(_) => {
                    if runtime.closed.load(Ordering::Acquire) {
                        return Ok(());
                    }
                    broadcast(app, runtime);
                    continue;
                }
            }
        } else {
            stream.frame().await
        };
        let Some(frame) = next else {
            break;
        };
        let frame = frame.map_err(|_| "整理文件那边连接断了，请重新发一次".to_string())?;
        if runtime.closed.load(Ordering::Acquire) {
            return Ok(());
        }
        if let Some(bytes) = frame.data_ref() {
            for event in frames.push(bytes)? {
                apply_event(app, runtime, &event);
            }
        }
    }
    Err("整理文件那边连接断了，请重新发一次".into())
}

async fn watch_events(app: AppHandle, runtime: Arc<OfficeRuntime>, mut stream: Incoming) {
    loop {
        let failure = consume_stream(&app, &runtime, stream).await.err();
        if runtime.closed.load(Ordering::Acquire) {
            return;
        }
        {
            let mut view = lock(&runtime.view);
            view.connected = false;
            view.problem = failure;
        }
        broadcast(&app, &runtime);
        let mut reconnected = None;
        let mut exited = false;
        let mut reattached = false;
        for _ in 0..8 {
            if runtime.closed.load(Ordering::Acquire) {
                return;
            }
            if !matches!(lock(&runtime.child).try_wait(), Ok(None)) {
                exited = true;
                break;
            }
            sleep(Duration::from_millis(250)).await;
            let candidate = match runtime.subscribe().await {
                Ok(body) => Ok(body),
                Err(_) => match runtime.attach_workspace().await {
                    Ok(()) => {
                        reattached = true;
                        runtime.subscribe().await
                    }
                    Err(err) => Err(err),
                },
            };
            if let Ok(body) = candidate {
                let trust = lock(&runtime.view).trust;
                // 重新接上的是一份新的工作区，档位要照原来的再设一遍，设好了才算连上
                if runtime.restore().await.is_ok()
                    && (!reattached || apply_trust(&runtime, trust).await.is_ok())
                {
                    reconnected = Some(body);
                    break;
                }
            }
        }
        if let Some(body) = reconnected {
            broadcast(&app, &runtime);
            stream = body;
        } else {
            {
                let mut view = lock(&runtime.view);
                view.connected = false;
                view.busy = false;
                view.completed = false;
                view.permissions.clear();
                view.questions.clear();
                view.problem = Some(crash_message(
                    exited.then(|| read_log_tail(&runtime.log_path, 4)).as_deref(),
                ));
            }
            broadcast(&app, &runtime);
            notify_companion(&app, "failed");
            return;
        }
    }
}

/// 把办公助手发来的一条事件记进界面状态。返回 None 表示和当前画面无关；
/// 返回的字是给桌宠徽章的新状态，空字符串表示只刷新画面。
fn record_event(
    view: &mut OfficeView,
    run: &mut Option<String>,
    event: &Value,
) -> Option<&'static str> {
    let payload = &event["payload"]["payload"];
    let is_current = payload["session_id"]
        .as_str()
        .zip(view.session.as_deref())
        .is_some_and(|(a, b)| a == b);
    let event_type = event["type"].as_str();
    match event_type {
        Some("message") if is_current => {
            transport::track_research(payload, &mut view.research);
            if let Some(message) = display_message(payload) {
                if let Some(current) = view.messages.iter_mut().find(|m| m.id == message.id) {
                    *current = message;
                } else {
                    view.messages.push(message);
                    if view.messages.len() > HISTORY_LIMIT {
                        view.messages.remove(0);
                    }
                }
            }
            Some("")
        }
        Some("session") => {
            let Ok(session) = serde_json::from_value::<OfficeSession>(payload.clone()) else {
                return None;
            };
            if !session.parent_session_id.is_empty() {
                return None;
            }
            if event["payload"]["type"] == "deleted" {
                view.sessions.retain(|entry| entry.id != session.id);
            } else if let Some(entry) = view.sessions.iter_mut().find(|s| s.id == session.id) {
                entry.title = session.title;
                entry.updated_at = session.updated_at;
            } else {
                view.sessions.insert(0, session);
            }
            Some("")
        }
        Some("permission_request") if is_current && payload["id"].is_string() => {
            view.permissions
                .retain(|request| request["id"] != payload["id"]);
            view.permissions.push(card_permission(payload));
            Some("waiting")
        }
        Some("permission_notification") if is_current => {
            view.permissions
                .retain(|request| request["tool_call_id"] != payload["tool_call_id"]);
            Some("")
        }
        Some("question_batch_request") if is_current && payload["id"].is_string() => {
            view.questions
                .retain(|request| request["id"] != payload["id"]);
            view.questions.push(payload.clone());
            Some("waiting")
        }
        Some("question_batch_notification") if is_current => {
            view.questions
                .retain(|request| request["id"] != payload["batch_id"]);
            Some("")
        }
        Some("run_complete") if is_current => view.finish_run(run, payload),
        Some(transport::OVERSIZED) if view.busy => {
            view.problem = Some(
                "有一步的内容太大，这里显示不出来。要是一直没动静，就点「停止任务」，让小黑分几次做。"
                    .into(),
            );
            Some("")
        }
        _ => None,
    }
}

/// Crush 说“做完了”，但最后停在一步工具上、小黑一句话都没说，其实是半路停了
/// （写太长被掐断，或者原地打转被它拦下）。这时改成一句说得清的话，不能让用户以为弄好了。
fn settle_run(view: &mut OfficeView) -> &'static str {
    if view.busy || !view.completed {
        return "";
    }
    match transport::stopped_halfway(&view.messages) {
        Some(problem) => {
            view.completed = false;
            view.problem = Some(problem.into());
            "failed"
        }
        None => "completed",
    }
}

fn apply_event(app: &AppHandle, runtime: &Arc<OfficeRuntime>, event: &Value) {
    let event_type = event["type"].as_str();
    let status = {
        // 看档位和记卡片要在同一把锁里：中间换了档，卡片会漏在界面上
        let mut view = lock(&runtime.view);
        if let Some(permission) = step_to_allow(&view, event) {
            drop(view);
            let (app, runtime) = (app.clone(), runtime.clone());
            tauri::async_runtime::spawn(async move {
                if allow_step(&runtime, &permission).await.is_err()
                    && !runtime.closed.load(Ordering::Acquire)
                {
                    // 没放行成功就老实弹卡片，不能让任务干等
                    lock(&runtime.view).permissions.push(permission);
                    broadcast(&app, &runtime);
                    notify_companion(&app, "waiting");
                }
            });
            return;
        }
        record_event(&mut view, &mut lock(&runtime.run), event)
    };
    if let Some(status) = status {
        if event_type == Some("message") {
            let mut last = lock(&runtime.last_message_broadcast);
            if last.is_some_and(|t| t.elapsed() < MESSAGE_THROTTLE) {
                runtime.message_pending.store(true, Ordering::Release);
                return;
            }
            *last = Some(Instant::now());
        }
        broadcast(app, runtime);
        let ended_on_tool = status == "completed"
            && transport::stopped_halfway(&lock(&runtime.view).messages).is_some();
        if ended_on_tool {
            // 小黑最后那句话可能比“做完了”晚一点点到，等一下再下结论
            let (app, runtime) = (app.clone(), runtime.clone());
            tauri::async_runtime::spawn(async move {
                sleep(LAST_WORDS).await;
                if runtime.closed.load(Ordering::Acquire) {
                    return;
                }
                let status = settle_run(&mut lock(&runtime.view));
                if !status.is_empty() {
                    broadcast(&app, &runtime);
                    notify_companion(&app, status);
                }
            });
        } else if !status.is_empty() {
            notify_companion(app, status);
        }
    }
}

/// 连接断了重连不上时给用户的话；办公助手进程自己退出了就附上日志最后几行，方便排查。
fn crash_message(log_tail: Option<&str>) -> String {
    match log_tail.map(str::trim).filter(|tail| !tail.is_empty()) {
        Some(tail) => format!("整理文件功能意外停了，点「重新连接」可以接着之前的对话。最后的日志：{tail}"),
        None => "整理文件那边连接断了，点「重新连接」可以接着之前的对话。".into(),
    }
}

fn office_only(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "office" {
        Ok(())
    } else {
        Err("请在整理文件窗口里操作".into())
    }
}

#[tauri::command]
pub async fn office_open(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    if !matches!(window.label(), "main" | "chat" | "office") {
        return Err("当前窗口无权打开整理文件窗口".into());
    }
    open_office(&app)
}

pub fn open_office(app: &AppHandle) -> Result<(), String> {
    if let Some(office) = app.get_webview_window("office") {
        office.show().map_err(|e| e.to_string())?;
        return office.set_focus().map_err(|e| e.to_string());
    }
    let office = WebviewWindowBuilder::new(
        app,
        "office",
        WebviewUrl::App("index.html?window=office".into()),
    )
    .title("小黑 · 整理文件")
    .inner_size(1020., 710.)
    .min_inner_size(720., 500.)
    .visible(false)
    .background_color(crate::ui_windows::window_backdrop(app))
    .build()
    .map_err(|e| e.to_string())?;
    let handle = office.clone();
    office.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = handle.hide();
        }
    });
    crate::ui_windows::fit_beside_pet(app, &office, (1020., 710.));
    office.show().map_err(|e| e.to_string())?;
    office.set_focus().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn office_pick_folder(window: WebviewWindow) -> Result<Option<String>, String> {
    office_only(&window)?;
    #[cfg(windows)]
    let owner = window.hwnd().map_err(|e| e.to_string())?.0 as isize;
    #[cfg(not(windows))]
    let owner = 0;
    tauri::async_runtime::spawn_blocking(move || pick_folder(owner))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(windows)]
fn pick_folder(owner: isize) -> Result<Option<String>, String> {
    use windows::Win32::{
        Foundation::HWND,
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
            COINIT_APARTMENTTHREADED,
        },
        UI::Shell::{
            FileOpenDialog, IFileDialog, FOS_FORCEFILESYSTEM, FOS_PATHMUSTEXIST, FOS_PICKFOLDERS,
            SIGDN_FILESYSPATH,
        },
    };
    // COM stays on this blocking thread for the lifetime of its native dialog.
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED)
            .ok()
            .map_err(|e| e.to_string())?;
        let result = (|| {
            let picker: IFileDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)
                .map_err(|e| e.to_string())?;
            let options = picker.GetOptions().map_err(|e| e.to_string())?;
            picker
                .SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST)
                .map_err(|e| e.to_string())?;
            if let Err(error) = picker.Show(HWND(owner as *mut _)) {
                return if error.code().0 as u32 == 0x800704c7 {
                    Ok(None)
                } else {
                    Err(error.to_string())
                };
            }
            let selected = picker.GetResult().map_err(|e| e.to_string())?;
            let value = selected
                .GetDisplayName(SIGDN_FILESYSPATH)
                .map_err(|e| e.to_string())?;
            let result = value.to_string().map(Some).map_err(|e| e.to_string());
            CoTaskMemFree(Some(value.0.cast()));
            result
        })();
        CoUninitialize();
        result
    }
}

#[cfg(not(windows))]
fn pick_folder(_owner: isize) -> Result<Option<String>, String> {
    Err("整理文件目前只支持 Windows".into())
}

#[tauri::command]
pub fn office_check_binary_status(
    window: WebviewWindow,
    app: AppHandle,
) -> Result<BinaryStatus, String> {
    office_only(&window)?;
    Ok(check_binary_status(&app))
}

#[tauri::command]
pub async fn office_test_provider(
    window: WebviewWindow,
    state: State<'_, OfficeState>,
    cloud: State<'_, CloudState>,
    shared: Option<bool>,
    base_url: Option<String>,
    model: Option<String>,
    key: Option<String>,
) -> Result<String, String> {
    office_only(&window)?;
    let use_shared = shared.unwrap_or_else(|| lock(&state.profile).shared);
    let (endpoint_base, secret) = if use_shared {
        let (k, _m, chat_base) = shared_deepseek_credentials(&cloud)?;
        (shared_office_base_url(&chat_base), k)
    } else {
        let current = lock(&state.profile).clone();
        let prof = ProviderProfile::cleaned(
            false,
            base_url.as_deref().unwrap_or(&current.base_url),
            model.as_deref().unwrap_or(&current.model),
        );
        validate_provider(&prof)?;
        let secret = match key.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(k) => k.to_owned(),
            None => load_credential(OFFICE_CREDENTIAL)?
                .ok_or_else(|| "还没填 API Key，请先在「设置 → 模型」填好".to_string())?,
        };
        (prof.base_url, secret)
    };
    let client = crate::cloud::follow_system_proxy(reqwest::Client::builder())
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "没能开始测试连接，请重启小黑再试".to_string())?;
    let url = format!("{}/models", endpoint_base.trim_end_matches('/'));
    let response = client
        .get(url)
        .bearer_auth(secret)
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                "连接模型超时了，请检查网络后再试".to_string()
            } else {
                "连不上模型，请检查网络和接口地址".to_string()
            }
        })?;
    let status = response.status();
    if status.is_success() {
        Ok("连接成功".into())
    } else {
        let code = status.as_u16();
        Err(match code {
            401 | 403 => "API Key 不对，或者用不了这个模型".into(),
            402 => "模型账户的余额不够了".into(),
            429 => "请求过于频繁，请稍后再试".into(),
            _ => format!("模型那边返回了错误（错误码 {code}）"),
        })
    }
}

#[tauri::command]
pub fn office_status(
    window: WebviewWindow,
    state: State<'_, OfficeState>,
) -> Result<OfficeView, String> {
    office_only(&window)?;
    Ok(state.status())
}

#[tauri::command]
pub fn office_get_provider(
    window: WebviewWindow,
    state: State<'_, OfficeState>,
    cloud: State<'_, CloudState>,
) -> Result<ProviderView, String> {
    office_only(&window)?;
    Ok(provider_view(&state, &cloud))
}

#[tauri::command]
pub async fn office_save_provider(
    window: WebviewWindow,
    state: State<'_, OfficeState>,
    cloud: State<'_, CloudState>,
    shared: bool,
    base_url: String,
    model: String,
    key: Option<String>,
) -> Result<ProviderView, String> {
    office_only(&window)?;
    let _command = state.command.lock().await;
    if state.current().is_ok_and(|runtime| runtime.working()) {
        return Err("等这个任务做完，再换模型".into());
    }
    let profile = ProviderProfile::cleaned(shared, &base_url, &model);
    validate_provider(&profile)?;
    if !shared {
        if let Some(raw_key) = key.as_deref().map(str::trim) {
            if raw_key.is_empty() {
                delete_credential(OFFICE_CREDENTIAL)?;
            } else if raw_key.len() > 2048 {
                return Err("API Key 太长了，请检查是不是多粘贴了内容".into());
            } else {
                save_credential(OFFICE_CREDENTIAL, raw_key)?;
            }
        }
    }
    write_json(&state.dir.join("provider.json"), &profile)?;
    *lock(&state.profile) = profile;
    if let Some(runtime) = lock(&state.active).take() {
        runtime.stop();
    }
    refresh_tray(window.app_handle());
    Ok(provider_view(&state, &cloud))
}

#[tauri::command]
pub async fn office_connect(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, OfficeState>,
    cloud: State<'_, CloudState>,
    path: String,
) -> Result<OfficeView, String> {
    office_only(&window)?;
    connect_workspace(&app, &state, &cloud, path).await
}

#[tauri::command]
pub async fn office_create_session(
    window: WebviewWindow,
    state: State<'_, OfficeState>,
) -> Result<OfficeView, String> {
    office_only(&window)?;
    let _command = state.command.lock().await;
    let runtime = state.current()?;
    if runtime.working() {
        return Err("请先处理完当前任务，或者点「停止任务」".into());
    }
    let response = runtime
        .transport
        .json(
            Method::POST,
            &runtime.route("/sessions"),
            Some(json!({
                "title": "新任务"
            })),
        )
        .await?;
    let selected = response["id"]
        .as_str()
        .ok_or("整理文件那边没有回应，请再试一次")?
        .to_owned();
    let sessions = runtime.read_sessions().await?;
    lock(&runtime.view).sessions = sessions;
    runtime.show_session(Some(selected)).await?;
    refresh_tray(window.app_handle());
    runtime.remember_session()?;
    Ok(fresh_snapshot(&runtime))
}

#[tauri::command]
pub async fn office_view_session(
    window: WebviewWindow,
    state: State<'_, OfficeState>,
    id: String,
) -> Result<OfficeView, String> {
    office_only(&window)?;
    let _command = state.command.lock().await;
    let runtime = state.current()?;
    if runtime.working() {
        return Err("请先处理完当前任务，或者点「停止任务」".into());
    }
    if !lock(&runtime.view)
        .sessions
        .iter()
        .any(|session| session.id == id)
    {
        return Err("找不到这段对话".into());
    }
    runtime.show_session(Some(id)).await?;
    refresh_tray(window.app_handle());
    runtime.remember_session()?;
    Ok(fresh_snapshot(&runtime))
}

/// 界面先进入“正在做”，并记下这一次任务的编号；返回编号。
fn begin_run(runtime: &OfficeRuntime) -> String {
    let run = Uuid::new_v4().to_string();
    let mut view = lock(&runtime.view);
    *lock(&runtime.run) = Some(run.clone());
    view.busy = true;
    view.completed = false;
    view.research.clear();
    view.awaiting_research = false;
    view.problem = None;
    run
}

/// 把任务交给办公助手；没交出去就把界面从“正在做”退回来，并写明原因。
async fn submit_run(
    runtime: &OfficeRuntime,
    session: &str,
    run: &str,
    text: &str,
) -> Result<(), String> {
    let result = runtime
        .transport
        .json(
            Method::POST,
            &runtime.route("/agent"),
            Some(prompt_body(session, run, text)),
        )
        .await;
    if let Err(error) = &result {
        let mut view = lock(&runtime.view);
        *lock(&runtime.run) = None;
        view.busy = false;
        view.problem = Some(error.clone());
    }
    result.map(|_| ())
}

async fn send(app: &AppHandle, runtime: &OfficeRuntime, text: &str) -> Result<(), String> {
    if text.trim().is_empty() || text.len() > 80_000 {
        return Err("请写下要做的事，一次最多 80 KB（大约 2.6 万个汉字）".into());
    }
    let maybe_session = {
        let view = lock(&runtime.view);
        if !view.connected
            || view.busy
            || !view.permissions.is_empty()
            || !view.questions.is_empty()
        {
            return Err("整理文件那边正忙，或者正在重新连接，请稍等".into());
        }
        view.session.clone()
    };
    let session = match maybe_session {
        Some(existing) => existing,
        None => {
            // 若当前已连接但尚无选中会话，透明创建默认“新任务”会话后再发送
            let created = runtime
                .transport
                .json(
                    Method::POST,
                    &runtime.route("/sessions"),
                    Some(json!({ "title": "新任务" })),
                )
                .await?;
            let id = created["id"]
                .as_str()
                .ok_or("整理文件那边没有回应，请再试一次")?
                .to_owned();
            if let Ok(sessions) = runtime.read_sessions().await {
                lock(&runtime.view).sessions = sessions;
            }
            runtime.show_session(Some(id.clone())).await?;
            let _ = runtime.remember_session();
            refresh_tray(app);
            id
        }
    };
    let run = begin_run(runtime);
    broadcast(app, runtime);
    notify_companion(app, "working");
    if let Err(error) = submit_run(runtime, &session, &run, text).await {
        broadcast(app, runtime);
        notify_companion(app, "failed");
        return Err(error);
    }
    Ok(())
}

#[tauri::command]
pub async fn office_send(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, OfficeState>,
    text: String,
) -> Result<(), String> {
    office_only(&window)?;
    let _command = state.command.lock().await;
    let runtime = state.current()?;
    send(&app, &runtime, &text).await
}

pub fn direct_workspace(app: &AppHandle) -> Option<String> {
    let state = app.state::<OfficeState>();
    let runtime = state.current().ok()?;
    let view = lock(&runtime.view);
    if view.connected && view.ambient_allowed {
        view.path.clone()
    } else {
        None
    }
}

pub async fn delegate_direct_file_task(
    app: &AppHandle,
    workspace: &str,
    text: &str,
) -> Result<(), String> {
    let state = app.state::<OfficeState>();
    let _command = state.command.lock().await;
    let runtime = state.current()?;
    {
        let view = lock(&runtime.view);
        if !view.ambient_allowed || view.path.as_deref() != Some(workspace) {
            return Err("文件夹或权限换过了，请重新发送任务".into());
        }
    }
    send(app, &runtime, text).await
}

#[tauri::command]
pub async fn office_set_ambient(
    window: WebviewWindow,
    state: State<'_, OfficeState>,
    allowed: bool,
) -> Result<OfficeView, String> {
    office_only(&window)?;
    let _command = state.command.lock().await;
    let runtime = state.current()?;
    write_json(&runtime.data_dir.join("xiaohei-ambient.json"), &allowed)?;
    lock(&runtime.view).ambient_allowed = allowed;
    Ok(fresh_snapshot(&runtime))
}

#[tauri::command]
pub async fn office_set_trust(
    window: WebviewWindow,
    state: State<'_, OfficeState>,
    trust: Trust,
) -> Result<OfficeView, String> {
    office_only(&window)?;
    let _command = state.command.lock().await;
    let runtime = state.current()?;
    let result = change_trust(&runtime, trust).await;
    // 就算出了岔子，也把现在真正的样子推给窗口
    broadcast(window.app_handle(), &runtime);
    result?;
    Ok(fresh_snapshot(&runtime))
}

#[tauri::command]
pub async fn office_approve(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, OfficeState>,
    id: String,
    action: String,
) -> Result<(), String> {
    office_only(&window)?;
    if !matches!(action.as_str(), "allow" | "allow_session" | "deny") {
        return Err("这个选择无效，请重新点一次".into());
    }
    let _command = state.command.lock().await;
    let runtime = state.current()?;
    let permission = lock(&runtime.view)
        .permissions
        .iter()
        .find(|p| p["id"].as_str() == Some(&id))
        .cloned()
        .ok_or("这一步已经确认过了")?;
    if action == "allow_session"
        && (transport::dangerous_permission(&permission)
            || transport::outside_folder(&permission, &runtime.path))
    {
        return Err("这一步有风险，每次都要你单独确认".into());
    }
    runtime
        .transport
        .json(
            Method::POST,
            &runtime.route("/permissions/grant"),
            Some(json!({"permission": permission, "action": action})),
        )
        .await?;
    lock(&runtime.view)
        .permissions
        .retain(|request| request["id"].as_str() != Some(&id));
    broadcast(&app, &runtime);
    Ok(())
}

#[tauri::command]
pub async fn office_answer(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, OfficeState>,
    id: String,
    responses: Option<Vec<Value>>,
) -> Result<(), String> {
    office_only(&window)?;
    let _command = state.command.lock().await;
    let runtime = state.current()?;
    if !lock(&runtime.view)
        .questions
        .iter()
        .any(|question| question["id"].as_str() == Some(&id))
    {
        return Err("这个问题已经回答过了".into());
    }
    let (route, body) = match responses {
        Some(responses) => (
            "/questions/answer",
            json!({"batch_request_id": id, "responses": responses}),
        ),
        None => ("/questions/cancel", json!({"batch_request_id": id})),
    };
    runtime
        .transport
        .json(Method::POST, &runtime.route(route), Some(body))
        .await?;
    lock(&runtime.view)
        .questions
        .retain(|request| request["id"].as_str() != Some(&id));
    broadcast(&app, &runtime);
    Ok(())
}

#[tauri::command]
pub async fn office_cancel(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, OfficeState>,
) -> Result<(), String> {
    office_only(&window)?;
    let _command = state.command.lock().await;
    let runtime = state.current()?;
    let selected = lock(&runtime.view)
        .session
        .clone()
        .ok_or("还没选中对话")?;
    let id = identifier(&selected)?;
    // 先排好强制断开：那边卡死时，连“停止”这句话也送不到
    let stopping = lock(&runtime.run).clone();
    let stuck = runtime.clone();
    tauri::async_runtime::spawn(async move {
        sleep(STOP_PATIENCE).await;
        force_stop(&app, &stuck, stopping.as_deref());
    });
    runtime
        .transport
        .json(
            Method::POST,
            &runtime.route(&format!("/agent/sessions/{id}/cancel")),
            None,
        )
        .await
        .map(|_| ())
}

/// 点了停止却一直停不下来（比如命令卡死）：断开办公助手，别让用户只能重启小黑。
/// 期间已经停好、或者又开始了新任务，就什么都不做。
fn force_stop(app: &AppHandle, runtime: &OfficeRuntime, run: Option<&str>) {
    if runtime.closed.load(Ordering::Acquire) || !runtime.working() || lock(&runtime.run).as_deref() != run {
        return;
    }
    disconnect(
        runtime,
        "任务一直停不下来，已经强制断开了。点「重新连接」可以接着之前的对话。",
    );
    broadcast(app, runtime);
    notify_companion(app, "");
}

#[cfg(test)]
mod tray_tests {
    use super::*;

    #[test]
    fn tray_status_tracks_pending_questions_and_known_completion() {
        let mut view = OfficeView::default();
        assert_eq!(view.tray_status(), OfficeTrayStatus::Idle);
        assert!(view.finish_run(&mut None, &json!({"run_id":"1"})).is_none());
        assert_eq!(view.tray_status(), OfficeTrayStatus::Idle);

        view.busy = true;
        let mut run = Some("1".to_string());
        view.permissions.push(json!({"id":"permission"}));
        view.questions.push(json!({"id":"question"}));
        assert_eq!(view.tray_status(), OfficeTrayStatus::Waiting);
        view.permissions.clear();
        assert_eq!(view.tray_status(), OfficeTrayStatus::Waiting);
        view.questions.clear();
        assert_eq!(view.tray_status(), OfficeTrayStatus::Working);
        assert!(view
            .finish_run(&mut run, &json!({"run_id":"other"}))
            .is_none());
        assert_eq!(
            view.finish_run(&mut run, &json!({"run_id":"1"})),
            Some("completed")
        );
        assert_eq!(view.tray_status(), OfficeTrayStatus::Completed);
    }

    #[test]
    fn provider_address_and_model_are_trimmed_before_saving() {
        let profile = ProviderProfile::cleaned(false, "  https://api.example.com/v1/ \n", " gpt-x ");
        assert_eq!(profile.base_url, "https://api.example.com/v1");
        assert_eq!(profile.model, "gpt-x");
        assert!(validate_provider(&profile).is_ok());
    }

    #[test]
    fn deepseek_gets_room_to_think_and_write_long_files() {
        let limits = |base_url: &str| {
            let profile = ProviderProfile {
                shared: false,
                base_url: base_url.into(),
                model: "m".into(),
            };
            let config = provider_configuration(&profile, "m");
            let model = &config["providers"]["xiaohei"]["models"][0];
            (
                model["context_window"].as_u64().unwrap(),
                model["default_max_tokens"].as_u64().unwrap(),
            )
        };
        assert_eq!(limits("https://api.deepseek.com/v1"), (256_000, 32_768));
        assert_eq!(limits("https://deepseek.com.example.org/v1"), (64_000, 8_192));
        assert_eq!(limits("http://127.0.0.1:11434/v1"), (64_000, 8_192));
    }

    /// 审批卡事件，`id` 是哪一步。
    fn asks(id: &str) -> Value {
        json!({"type":"permission_request","payload":{"type":"created","payload":{
            "id":id,"session_id":"s1","tool_call_id":id,"tool_name":"bash","action":"execute",
            "params":{"command":"del a.txt"}}}})
    }

    #[test]
    fn only_full_trust_answers_for_the_user() {
        for (trust, answered) in [(Trust::Plan, false), (Trust::Ask, false), (Trust::Full, true)] {
            let mut view = OfficeView {
                session: Some("s1".into()),
                busy: true,
                trust,
                ..Default::default()
            };
            assert_eq!(step_to_allow(&view, &asks("p1")).is_some(), answered, "{trust:?}");
            // 问的问题不是审批，哪一档都要用户自己答
            let question = json!({"type":"question_batch_request","payload":{"payload":{"id":"q1","session_id":"s1"}}});
            assert!(step_to_allow(&view, &question).is_none());
            if !answered {
                assert_eq!(record_event(&mut view, &mut None, &asks("p1")), Some("waiting"));
                assert_eq!(view.permissions.len(), 1);
            }
        }
        // 别的对话里的不替它做主
        let elsewhere = OfficeView {
            session: Some("s2".into()),
            trust: Trust::Full,
            ..Default::default()
        };
        assert!(step_to_allow(&elsewhere, &asks("p1")).is_none());
    }

    #[test]
    fn trust_levels_survive_a_restart_and_broken_files_fall_back_to_asking() {
        let dir = std::env::temp_dir().join(format!("xiaohei-trust-{}", Uuid::new_v4()));
        let file = dir.join("xiaohei-trust.json");
        let saved = || read_json::<Trust>(&file).unwrap_or_default();
        assert_eq!(saved(), Trust::Ask);
        for trust in [Trust::Full, Trust::Plan, Trust::Ask] {
            write_json(&file, &trust).unwrap();
            assert_eq!(saved(), trust);
        }
        for broken in ["", "\"sysadmin\"", "{}", "\"ful"] {
            fs::write(&file, broken).unwrap();
            assert_eq!(saved(), Trust::Ask, "{broken}");
        }
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn background_research_keeps_the_task_running_until_it_is_written_up() {
        let tool = |id: &str, text: &str| json!({"type":"message","payload":{"payload":{
            "id":id,"session_id":"s1","role":"tool","parts":[{"type":"tool_result","data":{"content":text}}]}}});
        let notice = "Still working after 1m0s, so this subagent moved to the background as \"agentic_fetch-1\". Its report arrives";
        let report = json!({"type":"message","payload":{"payload":{
            "id":"m9","session_id":"s1","role":"user","parts":[{"type":"sub_agent_report","data":{"label":"agentic_fetch-1","output":"查到了"}}]}}});
        let done = |id: Option<&str>, error: &str| {
            json!({"type":"run_complete","payload":{"payload":{"session_id":"s1","run_id":id,"error":error}}})
        };
        let start = || OfficeView { session: Some("s1".into()), busy: true, ..Default::default() };

        let (mut view, mut run) = (start(), Some("r1".to_string()));
        record_event(&mut view, &mut run, &tool("m1", notice));
        record_event(&mut view, &mut run, &tool("m1", notice));
        assert_eq!(record_event(&mut view, &mut run, &done(Some("r1"), "")), Some(""));
        assert!(view.busy && !view.completed, "资料还没查完就说做完了");
        record_event(&mut view, &mut run, &report);
        assert_eq!(record_event(&mut view, &mut run, &done(None, "")), Some("completed"));
        assert!(!view.busy && view.completed);

        // 查完得早，赶在这一轮结束之前：照平常的算
        let (mut view, mut run) = (start(), Some("r1".to_string()));
        record_event(&mut view, &mut run, &tool("m1", notice));
        record_event(&mut view, &mut run, &report);
        assert_eq!(record_event(&mut view, &mut run, &done(Some("r1"), "")), Some("completed"));

        // 出错就是出错，不能一直等下去；平时没有编号的完成事件照旧不理
        let (mut view, mut run) = (start(), Some("r1".to_string()));
        record_event(&mut view, &mut run, &tool("m1", notice));
        assert_eq!(record_event(&mut view, &mut run, &done(None, "")), None);
        assert_eq!(record_event(&mut view, &mut run, &done(Some("r1"), "offline")), Some("failed"));
        assert!(!view.busy && view.research.is_empty());

        // 文件里碰巧写着这句话，不算
        let (mut view, mut run) = (start(), Some("r1".to_string()));
        record_event(&mut view, &mut run, &tool("m1", "日志：moved to the background as \"x\"."));
        assert_eq!(record_event(&mut view, &mut run, &done(Some("r1"), "")), Some("completed"));
    }

    #[test]
    fn crash_message_carries_the_log_tail_only_when_there_is_one() {
        assert!(crash_message(None).starts_with("整理文件那边连接断了"));
        assert!(crash_message(Some("  ")).starts_with("整理文件那边连接断了"));
        let message = crash_message(Some("panic: provider not found"));
        assert!(message.starts_with("整理文件功能意外停了"));
        assert!(message.ends_with("panic: provider not found"));
    }

    #[test]
    fn revisions_keep_growing_across_runtimes() {
        let first = next_revision();
        let second = next_revision();
        assert!(second > first);
    }

    #[test]
    fn tray_status_never_treats_a_cancelled_or_failed_run_as_completed() {
        let mut view = OfficeView {
            busy: true,
            ..Default::default()
        };
        let mut run = Some("1".to_string());
        assert_eq!(
            view.finish_run(&mut run, &json!({"run_id":"1","cancelled":true})),
            Some("")
        );
        assert_eq!(view.tray_status(), OfficeTrayStatus::Idle);

        // 说到一半点停止：Crush 只给一句英文报错，也得算“停了”，不能算失败
        view.busy = true;
        let mut run = Some("1b".to_string());
        assert_eq!(
            view.finish_run(
                &mut run,
                &json!({"run_id":"1b","error":"context canceled"})
            ),
            Some("")
        );
        assert!(view.problem.is_none());
        assert_eq!(view.tray_status(), OfficeTrayStatus::Idle);

        view.busy = true;
        let mut run = Some("2".to_string());
        assert_eq!(
            view.finish_run(&mut run, &json!({"run_id":"2","error":"offline"})),
            Some("failed")
        );
        assert_eq!(view.tray_status(), OfficeTrayStatus::Review);
    }
}
