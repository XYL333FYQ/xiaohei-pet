# Project Xiaohei 前端 v2 重构施工说明书（已落地 / 同步实装架构）

> **重构状态**：**已完成落地**。前端 v2 与安全隔离改造已全面交付，当前仓库模块与真实 IPC 契约以下方更新清单为准。

---

## 1. 核心产品决策（已定稿）

| 决策项 | 定稿方案 | 说明 |
| :--- | :--- | :--- |
| **功能盘子** | **核心陪伴 + 陪看为主，Crush 办公按需保留** | 主界面聚焦 3D 桌宠、流式聊天、截屏/剪贴板与陪看；Crush 办公完整保留后端与托盘/二级入口，按需加载不抢主界面注意力 |
| **桌面活泼度** | **适度探索** | 保留爬窗口、坐窗沿、召唤椅子（`xiaohei-chair.glb`），将自主巡逻频率大幅放慢至不打扰工作的节奏 |
| **UI 视觉风格** | **Apple / macOS 极简风** | 自动跟随 Windows 系统浅色 / 深色模式（`prefers-color-scheme`），柔和圆角、半透明磨砂层级、克制留白与轻量过渡动效 |
| **历史清理** | **移除死代码与旧文档干扰** | 删掉桌面端废弃的 `SettingsModal.tsx` 与 `PetFSM.ts` 残留的浏览器物理代码；在 `docs/superpowers/` 旧版“猫+人双形态”文档顶部标明已归档 |

---

## 2. 技术栈与多窗口分层架构

保持“轻重分离”原则，确保待机内存低、UI 开发上限高：

1. **`main` 透明桌宠窗（`360×440`，动态路由零 React 负载）**
   - **入口拆分**：[src/main.ts](../src/main.ts) 仅做 40 行轻量动态路由分发；`main` 窗动态按需加载 [src/petBootstrap.ts](../src/petBootstrap.ts)（Three.js + `@pixiv/three-vrm` + `@pixiv/three-vrm-animation` + `CompanionTimer` + 可选默认关闭 `tts.ts` + 拖放/轮廓点穿/WebGL 上下文恢复），不与 React / Marked 混包。
2. **`chat` / `office` / `capture` 独立窗口（按需动态分包）**
   - **技术栈**：React 19 + Tailwind CSS + `marked`（严格纯文本逃逸 HTML、白名单外链经 `cmd_open_external_url` 打开）+ `lucide-react`。
   - **面板与工具**：`chat` 拆分为 `src/ui/panels/{HistoryDrawer,WatchSheet,SettingsSheet,OnboardingSheet}.tsx`；`office` 集成原生轻办公面板 `src/ui/office/QuickToolsPanel.tsx` 与 Crush 会话/审批视图。
3. **`src-tauri/` 安全加固与双轨轻办公**
   - Capabilities 隔离为 `main.json` / `chat.json` / `office.json` / `capture.json` 四份最小权限配置，配合 `window.label()` 鉴权、`is_sensitive_window` 隐私屏蔽、`cloud/{db,memory,prompt}.rs` 300 条 LRU 记忆与对话检索、`office/{process,local_tools}.rs` Job Object 托管和原生工作区工具。

---

## 3. 四条不可妥协的体验红线（Hard Contracts）

施工时必须严格满足以下 4 条底线，不得为图省事绕过：

### 红线 1：高清渲染与离屏点穿彻底分离
- **主画面高清**：桌面端开启 `antialias: true`，并设置 `renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))`，解决 125% / 150% / 200% 高分屏发糊与边缘锯齿。
- **离屏低分辨率点穿**：严禁为了简化坐标换算而把主画布锁死在 `1x`。改为用独立低分辨率 `WebGLRenderTarget`（如主画布 `1/4` 尺寸，约 `90×110`）渲染纯 Alpha 剪影后做 PBO 异步回读，按 `2~4px` 步长合并矩形再等比映射回逻辑像素；空闲无位移且降帧至 `24 FPS` 时，将轮廓采样降至 `2~4Hz`。

### 红线 2：自然直观的鼠标与气泡交互
- **双击开聊天**：双击小黑直接唤起并聚焦 `chat` 窗口。
- **任意部位可拖拽**：取消“上半身 42% 禁拖”的限制；任意部位按下并移动超过 `5px` 即触发拎起拖拽；拖拽期间播放自然的“被拎起悬空”姿态，而非坠落挣扎。
- **摸头不与拖拽冲突**：鼠标未按下时在头部区域轻滑擦动（或轻按不拖动并小幅来回摩挲）触发摸头眯眼 + 抖耳反馈。
- **头顶气泡升级**：取消 `112px` 固定高度静默截断（`overflow: hidden`），改为自适应内容高度（超出一定字数显示省略号并支持**点击气泡直接打开 `chat` 窗口看完整回复**）。
- **轻量音效（可开关）**：为传送门、打招呼、摸头提供极轻、克制的短音效，默认可在设置中一键静音。

### 红线 3：动作引擎升级（`.vrma` 真人动捕 + 分层叠加 + 思考态）
- **引入 `.vrma` 动捕库**：接入 `@pixiv/three-vrm-animation`，在 `public/animations/` 下维护第一批 10~15 个真人动捕 `.vrma` 片段：
  - 基础日常：自然待机呼吸、转身行走、坐下/起身、伸懒腰、打招呼、点头回应、托腮思考；
  - 趣味表演：2~3 段节奏感强的流行舞步（如摇摆舞、开心转圈、律动拍手）。
- **分层混合架构**：
  - **底层**：`THREE.AnimationMixer` 播放 `.vrma` 片段，切动作统一使用 `0.25s ~ 0.4s` Cross-fade 平滑过渡；
  - **顶层叠加**：保留现有 VRM 实测安全约束——仅驱动有效的 `Blink` 与 `Aa/A` 嘴型（严禁触碰空绑定的 `Joy/Angry/I/U/E/O/Blink_R`），保留 `eye.L` + 手动配对 `eye.R` 的双眼视线追踪、猫耳与尾巴 SpringBone 惯性，以及窗沿坐姿深度遮罩（`window-seat-occlusion`）与地面椅子（`xiaohei-chair.glb`）。
- **修复行走“螃蟹滑步”**：行走时模型转向行进方向（约 `±75° ~ 85°`，而非当前的 `±33°`），步频严格同步原生位移速度。
- **专属“思考 / 编舞中”状态**：前端收到 `evt_chat_ack` 后立即切入持续循环的“托腮思考”动捕姿态 + 黑咻轻呼吸/思考提示，直到收到最终回复或取消，消除深思等待期间的“僵死感”。
- **DeepSeek 角色定位**：大模型只做“动作导演”（从已注册的 `.vrma` 动作 ID 库中挑选片段、串联顺序并叠加表情/眼神/黑咻），不再要求语言模型手写全身骨骼欧拉角。

### 红线 4：Apple 极简风 UI 重建
- **主题与质感**：
  - 使用语义化 CSS 变量 + `prefers-color-scheme`，自动适配 Windows 浅色与深色模式；
  - 采用 macOS 风格视觉层级：柔和圆角（`12px ~ 16px`）、细腻 1px 半透明边框、半透明磨砂顶栏、充足留白、`150ms ~ 200ms` 顺滑过渡动效，彻底去除老式原生表单观感。
- **`chat` 窗口核心体验**：
  - 聊天回复接入 **Markdown 渲染**（标题、加粗、列表、表格、代码块及一键复制按钮）；
  - “深思”推理过程做成可平滑展开/收起的独立弱化卡片；
  - 顶部极简导航：对话历史（抽屉式侧栏或弹层）、陪看状态胶囊（一目了然显示陪看中/已暂停/目标窗口）、设置；
  - 底部悬浮感输入区：无缝整合剪贴板、截取活动窗口、框选截图、深思开关、停止/重试。
- **`office` 窗口核心体验**：
  - 复用同一套 React + Tailwind 组件库与主题变量；
  - 突出工作目录状态、信任档位（计划 / 询问 / 完全信任，按文件夹记住；没选过的文件夹从“询问”开始）与高辨识度的工具审批卡片，保证交互清晰不压抑。

---

## 4. 保留的 Rust IPC 契约清单（前端直接对接）

前端重构期间保持以下现有 Rust 命令与事件签名兼容，避免破坏后端稳定性：

- **桌宠与设置**：`cmd_get_settings`、`cmd_save_settings`、`cmd_set_variant`、`cmd_overlay_ready`、`cmd_update_hitboxes`、`cmd_begin_window_drag`、`cmd_adjust_system_volume`、`cmd_forward_wheel`、`cmd_pet_menu`、`cmd_open_external_url`
- **桌面物理**：`cmd_desktop_scene`、`cmd_desktop_action`、`cmd_desktop_cancel`、`cmd_desktop_pause`、`cmd_desktop_autonomy`、`evt_desktop_motion`
- **聊天、记忆与云端**：`cmd_cloud_status`、`cmd_cloud_configure`、`cmd_cloud_test_connection`、`cmd_chat_send`、`cmd_chat_cancel`、`cmd_chat_execute_intent`、`cmd_chat_history`、`cmd_chat_conversations`、`cmd_search_chat_conversations`、`cmd_rename_chat_conversation`、`cmd_delete_chat_conversation`、`cmd_chat_memories`、`cmd_save_chat_memory`、`cmd_delete_chat_memory`、`cmd_ambient_plan`、`evt_chat_ack`、`evt_chat_stream`、`evt_chat_cancelled`、`evt_cloud_pet_reply`、`evt_preview_animation`
- **陪看、截屏与系统**：`cmd_presence_status`、`cmd_set_focus`、`cmd_watch_targets`、`cmd_watch_control`、`cmd_watch_frame`、`cmd_watch_comment`、`cmd_capture_desktop`、`cmd_open_chat`、`cmd_open_capture`、`cmd_take_chat_input`、`cmd_shortcut_status`、`cmd_set_shortcut`、`cmd_get_autostart`、`cmd_set_autostart`、`evt_presence_changed`、`evt_system_state`、`evt_boss_toggle`、`evt_variant_changed`、`evt_close_pet_menu`、`evt_shortcuts_updated`
- **办公（Crush + 原生轻办公）**：`office_open`、`office_pick_folder`、`office_status`、`office_check_binary_status`、`office_get_provider`、`office_test_provider`、`office_save_provider`、`office_connect`、`office_create_session`、`office_view_session`、`office_send`、`office_set_trust`、`office_set_ambient`、`office_approve`、`office_answer`、`office_cancel`、`office_local_overview`、`office_local_search`、`office_local_organize_preview`、`office_local_organize_apply`、`office_local_organize_undo_info`、`office_local_organize_undo`、`office_open_workspace_item`、`office-update`

---

## 5. Rust 后端 5 处精准微调清单（不重写）

| 模块 | 微调内容 | 解决的问题 |
| :--- | :--- | :--- |
| `src-tauri/src/desktop_world.rs` | 将 `next_visit` 巡逻间隔从 `4~13s` 调为 `35~75s` | 解决小黑多动症、频繁打断视线 |
| `src-tauri/src/tray.rs` & `ui_windows.rs` | 新增 `Input::Watch`，托盘“陪看设置”直达陪看面板；取消首次启动自动弹大窗（改为小黑轻气泡提示） | 修复托盘跳错页 Bug，消除首启弹窗糊脸 |
| `src-tauri/src/win_platform.rs` | 缓存上一帧 `(x, y, is_over_pet)`，仅状态变化时发射 `evt_cursor_global` | 消除空闲 30Hz 无效跨进程 IPC 唤醒与耗电 |
| `src-tauri/src/cloud.rs` | 聊天模型支持自定义 Base URL 与模型 ID（默认保留 DeepSeek 预设） | 解除硬编码，防止上游模型名变更导致不可用 |
| `src-tauri/src/shortcuts.rs` & 清理 | 为 `chat` 增加默认快捷键（如 `Alt+C` / `Ctrl+Alt+C`）；移除 `desktop_runtime.rs` 未注册的 `#[tauri::command]` 标注 | 随时一键呼出聊天，清理无效代码 |

---

## 6. 分阶段施工顺序与验收标准

建议严格按 4 个独立可运行的里程碑推进，每个里程碑跑通 `pnpm.cmd test && pnpm.cmd run build && cargo test` 再进入下一个：

### Milestone 1：清债 + Rust 5 处微调 + React/Tailwind 底座
- 安装 `react`、`react-dom`、`tailwindcss`、`marked`、`lucide-react`、`@pixiv/three-vrm-animation`；
- 完成第 5 节的 5 处 Rust 小手术；
- 移除桌面端无用的 `SettingsModal.tsx` 与 `PetFSM.ts` 里的浏览器物理死代码，并在 `docs/superpowers/` 旧文档顶部标注已归档。
- **验收**：现有功能全部正常启动，托盘“陪看设置”直达陪看，空闲 CPU 唤醒显著下降。

### Milestone 2：`main` 窗高清化与交互手感重做
- 开启高分屏 DPI 适配与抗锯齿，实现低分辨率离屏剪影点穿；
- 落地双击开聊天、全身任意位置可拖拽、非冲突摸头、自适应可点击头顶气泡与可选轻音效。
- **验收**：在 125%/150% 缩放屏下小黑边缘清晰无锯齿，透明区点穿精准，拖动与摸头零打架。

### Milestone 3：`.vrma` 动捕引擎与思考态落地
- 接入 `@pixiv/three-vrm-animation`，装入第一批 `.vrma` 动捕片段（日常 + 思考 + 2~3 段舞步）；
- 实现 Cross-fade 混合 + 上层眼神/表情/耳尾叠加，修复走路侧滑步；
- 对接 `evt_chat_ack` 思考态，更新 `cloud.rs` 系统提示词让 DeepSeek 通过片段 ID 编排动作与舞蹈。
- **验收**：点播舞蹈流畅自然、无鬼畜穿模，深思等待期间小黑持续保持生动的思考姿态。

### Milestone 4：`chat` / `office` 苹果极简风 UI 重建
- 用 React + Tailwind 重建 `ChatWindow`、`ChatPanels`（设置/历史/陪看/记忆）与 `OfficeWindow`；
- 接入 Markdown 渲染与代码复制、平滑动画、自动跟随系统浅/深色模式、聊天自定义模型配置。
- **验收**：界面清爽统一无表单割裂感，浅/深色切换正常，聊天流式输出、截图、陪看、办公审批全链路实机通过。
