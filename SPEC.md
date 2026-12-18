# Project Xiaohei 工程规格

## 产品

Windows 人形桌宠与 AI 桌面伴侣。默认黑发形态，可在设置与系统托盘切到白发形态。原始 VRM 只读，运行时贴图优化文件由 `pnpm.cmd run optimize:models` 生成。桌面陪伴、流式聊天、原生轻办公工具与 Crush 协同均独立可用。

## 原生桌面与动作

- 原生 Win32 在桌面物理像素中维护小黑的脚底、动作阶段和挂靠表面，并按 `(left, monitor_top)` 精准匹配多显示器的独立 DPI 与任务栏工作区。普通可见窗口的顶边提供落脚点，自动过滤系统外壳、隐身斗篷窗（`DWMWA_CLOAKED`）、纯点击穿透窗（`WS_EX_TRANSPARENT`）及本应用自身窗口，扣除被更上层窗口遮挡的区间。
- 平时沿真实窗口与地面探索（35~75 秒随机间隔巡逻），减速观察、攀扶和坐下休息。自动专注结合前台停留与近期键鼠活动，**且进入或退出自动专注时绝不会打断用户主动开启的陪看**。
- 物理与状态机统一约束：低于 `60px` 的轻落直接站稳不触发摔倒僵直；跳跃带水平速度实现自然抛物线轨迹；传送门（`Action::Portal`）总时长与前端 `0.44s` 特效严格同步并在中点切换坐标；拖拽松手时按帧平滑估计的指针速度超过 `320px/s` 即保留 80% 作为抛出初速度（水平带空气阻力、撞屏幕左右可站立边界以 35% 回弹、抛高不超过屏幕顶），低于阈值仍原地下落；横向速度超过 `350px/s` 落地时即使落差不足 `60px` 也踉跄一下卸力；拖拽中身体按水平速度 `drift` 往反方向摆（脚落在指针后方）；落地冲击达到 `0.8`（高处坠落或被狠甩）时晕 `1.4s`：漫符星星绕头、耳朵耷拉，并播放可静音的轻“咚”音效，思考或表演中不打断；被拖起时吃惊 `0.8s`（头上“！？”、耳朵竖起，`6s` 内反复拖不重复）；云端编排里 `say` 气泡和小黑咻举牌的停留时间至少按字数留够阅读（每字 `0.075s`，`1.8～8s`），演出等话说完再收尾；鼠标滚轮与 `Alt+滚轮` / `Shift+滚轮` 音量控制自动穿透至目标窗口。
- 动作引擎采用 `@pixiv/three-vrm-animation`（VRMA）+ 分层骨架叠加：底层的 `proceduralQuats`、`vrmaQuats` 与兜底自然站姿 `idleRestQuats` 各自独立计算后再融合，异步切动作期间保留前一动作连续播放，防止出现半身动画暴露 T-pose 或行走瞬时冻结；上层继续安全驱动眨眼、口型、双目视线跟踪、猫耳尾 SpringBone、地面椅子（`xiaohei-chair.glb`）和窗沿深度遮罩。
- 透明 WebView 保持 `360 × 440` 逻辑像素并跟随小黑，基于离屏 1/4 分辨率（`90×110`）像素剪影提取实时合并 Hitbox（含冒泡/办公徽章/拖拽提示卡缓存）；空闲无动作时仅保留必要的低频轮廓校对；监听 `webglcontextlost`/`webglcontextrestored` 自动重建资源；非交互区彻底穿透。

## 云端陪伴、记忆与普通聊天

- 支持 DeepSeek 官方预设及任意兼容 OpenAI 协议的自定义 `Base URL` 与模型 ID，仅对 DeepSeek 端点或模型按需下发 `thinking` 参数；流式 SSE 读取内置深度追踪（仅抽取顶层 `speech`）与截断文本抢救，支持剥离 JSON 代码围栏与完整 HTTP 错误摘要。API Key 加密托管于 **Windows 凭据管理器**。
- 记忆与会话：`memories` 表内置 `300` 条容量上限与重要度+LRU（`importance`、`last_used_at`、`hit_count`）自动淘汰机制，结合中文停用词过滤和 2-gram TF 相关性检索；`conversations` 支持关键词搜索（标题及历史消息）、内联重命名与二次确认级联删除。
- 桌面交互与隐私边界：支持 `Ctrl+Alt+Shift+X` 剪贴板入草稿、`Ctrl+Alt+Shift+A` 框选截屏、`Ctrl+V` 贴图与本地图片选择、单条消息复制、流式生成不锁输入、陪看「在对话中继续聊」衔接以及桌宠文件/图片拖拽直接触发聊/办公草稿；所有前缀与陪看窗口采集中均经过 `is_sensitive_window` 过滤密码管理器（如 1Password/Bitwarden/KeePass）、隐私/无痕浏览器与网银窗口。
- 陪伴模式与零开销定时器：前端提供本地零 Token 的 `CompanionTimer`（番茄钟 25/5 分钟、自定义提醒、尊重 `quiet` 静默的久坐与深夜轻量关怀）；文字优先在头顶气泡展示，且可在通用设置中开启默认关闭的实验性 Web Speech 语音朗读与动态口型驱动（`xiaohei.tts.enabled`），朗读不念网址、链接地址和 emoji，开启时气泡等这句念完再收（最多多留 `20s`，被拖动等打断时立即停）；头顶气泡和小黑咻举牌只显示文字，不露 Markdown 符号。
- MotionPlanV2 编排与建议卡：大模型返回的多轨时间轴（最高 `35s`）需通过前端关节限位与 Rust 动作/目标白名单双重校验；AI 返回的 `office_suggestion` 仅作为聊天区内“交给小黑办公”建议确认卡预填草稿，**严禁不经人工确认自动触发工作区任务或写文件**。

## 办公与安全隔离

- **内置原生轻办公工具（零侧车可用）**：不启动 Crush 也可在办公窗口直接使用严格限定在已授权工作区路径内的 Rust 原生工具——目录与体积统计概览、文本内容快速检索、按类型分类预览、显式确认的带编号安全归档（不覆盖同名文件）及在资源管理器中安全打开目标。
- **Crush 命名管道集成**：绑定经 SHA-256 校验的 `Crush v0.102.0`，Windows 下通过 `ProcessJob` RAII（`CreateJobObjectW` + `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）与独立命名管道隔离管理，崩溃时保留最近日志尾部辅助排查，优雅停服附带句柄释放等待，按次生成唯一日志避免写入冲突。
- **权限与能力最小化**：Tauri capabilities 拆分为 `main`、`chat`、`office`、`capture` 四个独立文件并移除宽泛全局授权；所有跨窗口命令与后台指令均实施 `window.label()` 访问控制；检测工作区 `.crush.json`/`crush.json` 并展示非受信任配置提醒；`Full`（完全信任）档位及高危工具审批卡均强制展示风险警示并默认折叠禁用会话级持久放行；外链点击经由 `cmd_open_external_url` 做 `http`/`https` 白名单校验。

## 工程验证基准

1. TypeScript 零报错：`pnpm.cmd exec tsc --noEmit`
2. Vitest 前端测试全绿：`pnpm.cmd test`
3. Vite 生产构建正常且 `main` 窗入口保持轻量拆包：`pnpm.cmd run build`
4. Rust Clippy 零警告：`cargo clippy --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
5. Rust 核心与 Sidecar 集成全测试通过：`cargo test --locked --manifest-path src-tauri/Cargo.toml` 与 `cargo test --locked --manifest-path src-tauri/Cargo.toml office::sidecar_tests -- --ignored`
6. Windows 实机 GUI 验收项：真实多屏与 125%/150% DPI 下透明区点穿/拖拽手感、实际声卡驱动的 TTS 发音以及桌面真实文件拖放。
