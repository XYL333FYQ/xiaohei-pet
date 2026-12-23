# Project Xiaohei（罗小黑桌面伴侣）

运行于 **Windows 10/11** 的轻量级 3D 人形桌面宠物与 AI 桌面伴侣，结合 **Tauri v2 (Rust)** 原生桌面物理与安全底座、**Three.js + `@pixiv/three-vrm` / `@pixiv/three-vrm-animation`** VRMA 动捕与程序化动作引擎、**兼容 OpenAI / DeepSeek** 流式对话与隐私保护陪看，以及**原生沙盒轻办公工具 + Crush** 协同办公能力。

---

## 核心特性

### 1. 原生桌面物理与透明穿透底座
- **真实多屏桌面舞台**：Win32 后端按 `(left, monitor_top)` 精准匹配显示器工作区与窗口顶边（自动过滤隐身窗口 `DWMWA_CLOAKED`、纯穿透窗 `WS_EX_TRANSPARENT` 与上层遮挡区间），支持桌面图标作为注视、指向或靠近目标。
- **物理动作与交互**：小黑可在桌面与窗沿间行走、抛物线跳跃、抓边攀爬、悬腿坐下或召唤椅子（[xiaohei-chair.glb](public/models/xiaohei-chair.glb)）；低于 `60px` 轻落稳站不摔倒，高位失撑触发坠落与恢复；支持任意部位拖起抛落（拖动时身体绕抓住的点随速度摆动，松手按甩出速度飞出，撞屏幕边回弹、碰顶截停、侧向落地会踉跄）、`Alt+滚轮` / `Shift+滚轮` 调音穿透、`0.44s` 黑咻传送门同步、全屏三策略及系统托盘控制。
- **高分屏与轮廓点穿**：主画布自适应设备像素比与 WebGL 上下文恢复；以 1/4 分辨率离屏剪影（`90×110`）合成精确命中区域并缓存交互气泡/徽章 Hitbox，非交互区域完全鼠标穿透；路由入口与 React/UI 代码动态拆包分离，桌宠主窗口首屏包极轻量化。

### 2. 人形 VRM 双形态与 VRMA 分层动作引擎
- **黑发 / 白发双形态**：支持设置面板与系统托盘即时切换黑发（[xiaohei-black.vrm](public/models/xiaohei-black.vrm)）与白发（[xiaohei-white.vrm](public/models/xiaohei-white.vrm)）形态，支持自定义 `.vrma` 动作热扫描与实时点击试跳预览。
- **分层动捕混合**：`vrmaQuats`、`proceduralQuats` 与自然站立兜底姿态分层融合，异步切动作不中断现有片段、消除半身片段导致的 T-pose 瞬闪与停步僵直；顶层安全叠加眨眼、口型、双目视线追踪与猫耳/尾巴物理弹簧。
- **可选实验性本地语音朗读**：气泡发言默认静音文字呈现，可在设置面板开启浏览器本地 Web Speech TTS（默认关闭），朗读时同步输出口型波动权重，并在勿扰/切静默或关闭气泡时自动打断。

### 3. AI 伴随式对话、记忆与隐私保护陪看
- **流式对话与安全渲染**：兼容 DeepSeek 与第三方 OpenAI 协议自定义端点及模型（仅对 DeepSeek 端点/模型下发 `thinking`）；支持 `Ctrl+V` 粘图、本地选图、`Ctrl+Alt+Shift+X` 剪贴板入草稿、`Ctrl+Alt+Shift+A` 框选截屏、代码高亮复制、安全外链校验（`cmd_open_external_url`）与防 XSS 渲染；API Key 加密存放在 **Windows 凭据管理器**。
- **记忆检索与对话管理**：SQLite WAL 持久化记忆（上限 `300` 条，基于重要度与 LRU 自动淘汰）配合中文停用词过滤与 2-gram TF 相关性召回；对话历史抽屉支持全文搜索、内联重命名与二次确认删除。
- **可观测与健壮性**：重复启动时不再多开桌宠，而是唤出已运行实例的聊天窗口；panic 会写入应用数据目录下的 `crash.log`，设置页提供「打开日志目录」入口（含 Crush 日志），便于反馈问题。
- **隐私护栏、陪伴计时与文件落宠**：前台采集与陪看选窗内置 `is_sensitive_window` 过滤密码管理器、无痕/私密浏览器和网银界面；`Focus::Auto` 尊重正在进行的陪看而不误中止；前端内置零 Token 番茄钟（含托盘入口）、轻量提醒与尊重静默的久坐/深夜轻关怀；直接把图片或文档拖给桌面上的小黑，即可快速送入对话或建议发起办公整理。

### 4. 双轨轻办公：Rust 原生工具 + Crush 协同
- **开箱即用原生轻办公工具**：无需启动 Crush 即可在工作区内直接执行文件与大小概览、关键词检索、按扩展名整理预览、显式确认的防覆盖安全归档与本地定位打开，所有路径严格受工作区沙盒校验保护（拦截目录穿越与符号逃逸）。
- **Crush 生命周期与风险防护**：经 SHA-256 校验绑定的 **Crush v0.102.0** 运行于 Windows 独立命名管道，受 Win32 Job Object（`KILL_ON_JOB_CLOSE`）托管防孤儿残留，日志按次轮转并在崩溃时附带尾部日志诊断；检测到工作区 `.crush.json` 时主动提示非受信任配置风险，`Full` 档与高危工具卡片强制呈现风险警示并阻止静默“本会话自动放行”；信任档位按文件夹记住，重开、换模型、重连后照旧，任务进行中也能在「先问我」和「不用问我」之间切换；聊天中的 `office_suggestion` 仅生成建议预填卡片，须由用户在办公窗口主动确认执行，同时任务状态实时同步回桌宠冒泡微徽章。

---

## 全局快捷键（默认）

| 功能 | 默认快捷键 | 说明 |
| :--- | :--- | :--- |
| 隐藏 / 显示小黑 | `Ctrl+Alt+Shift+H` | 隐藏或唤回桌宠，同时暂停陪看 |
| 打开聊天 | `Ctrl+Alt+Shift+C` | 唤出聊天窗口（双击桌宠同样可以） |
| 剪贴板入草稿 | `Ctrl+Alt+Shift+X` | 读取剪贴板文本并打开聊天窗口 |
| 框选截图问小黑 | `Ctrl+Alt+Shift+A` | 在当前显示器框选区域截图入草稿 |
| 暂停 / 继续陪看 | `Ctrl+Alt+Shift+P` | 快速控制主动陪看开关 |

默认全部用 `Ctrl+Alt+Shift` 组合：`Alt+字母` 是 Office、浏览器的菜单键，`Alt+A` 是微信截图，`Ctrl+Alt+A` 是 QQ 截图。旧版本存下来的 `Alt+…` 默认键会在升级后自动换成新的。

> 所有快捷键都能在设置里改；默认键被别的软件占用时，设置里会直接说明。

---

## 技术栈与仓库结构

- **桌面底座与安全隔离**：Tauri v2、Rust、`windows` crate、`rusqlite`（SQLite WAL）、`tokio`、`hyper`、`reqwest`、`ProcessJob`（Job Object）
- **前端与 3D 渲染**：TypeScript、React 19、Tailwind CSS、Vite（多窗口按需动态分包）、Three.js、`@pixiv/three-vrm`、`@pixiv/three-vrm-animation`、`marked`、`lucide-react`

```text
xiaohei-pet/
├─ SPEC.md                             # 工程规格与验收基准
├─ THIRD_PARTY_LICENSES.md             # VRM、VRMA 与 Crush 第三方许可证声明
├─ .github/workflows/ci.yml            # Windows CI 全流程检查（TS/Vitest/Vite/Clippy/Cargo）
├─ public/
│  ├─ models/                          # 运行时贴图压缩后的 VRM 模型与椅子 GLB
│  └─ animations/                      # 内置 VRMA 动捕片段与 CREDITS.md
├─ src/
│  ├─ main.ts                          # 多窗口按需动态路由入口
│  ├─ petBootstrap.ts                  # 桌宠主渲染与拖拽/物理/特效协调入口
│  ├─ bridge/                          # Tauri IPC、桌面物理与外链桥接
│  ├─ scene/                           # VRM 适配/表情/椅罩、VRMA 混合、FSM、TTS 与番茄钟
│  ├─ ui/
│  │  ├─ panels/                       # 拆分后的历史/陪看/设置/引导面板
│  │  ├─ office/                       # 办公快速原生工具面板（QuickToolsPanel）
│  │  └─ components/                   # Apple 极简组件与安全 Markdown 渲染
│  └─ types/                           # 前后端共享协议类型
├─ src-tauri/
│  ├─ capabilities/                    # 最小权限窗口隔离（main / chat / office / capture）
│  └─ src/
│     ├─ cloud.rs + cloud/             # db、300条LRU记忆、prompt、SSE 流、意图与凭据
│     ├─ office.rs + office/           # Crush Job/日志管控与原生沙盒工具（local_tools）
│     ├─ desktop_world.rs / runtime.rs # 原生桌面物理与窗口/遮挡计算
│     ├─ sensors.rs / presence.rs      # 敏感窗口脱敏、SMTC/电量与陪看控制
│     └─ win_platform.rs / shortcuts.rs / tray.rs / capture.rs / storage.rs
└─ tests/                              # Vitest 前端测试集
```

---

## 开发、测试与打包（Windows）

> 若本机 PowerShell 执行策略禁止运行 `.ps1` 脚本，请统一使用 `pnpm.cmd`。

### 1. 安装依赖与准备资产
```powershell
pnpm.cmd install --frozen-lockfile
pnpm.cmd run prepare:crush
```

可选：从 `assets/models/humanoid-vrm/` 重新生成 `public/models/` 运行时模型：
```powershell
pnpm.cmd run optimize:models
```

### 2. 开发调试
```powershell
# 仅浏览器 3D 预览调试
pnpm.cmd run dev

# 完整 Tauri 桌面端联调
pnpm.cmd exec tauri dev
```

### 3. 全量验证与静态检查
```powershell
pnpm.cmd exec tsc --noEmit
pnpm.cmd test
pnpm.cmd run build
cargo clippy --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --locked --manifest-path src-tauri/Cargo.toml
cargo test --locked --manifest-path src-tauri/Cargo.toml office::sidecar_tests -- --ignored
```

### 4. 构建 Windows x64 安装包
```powershell
pnpm.cmd run build:desktop
```

---

## 模型与第三方组件授权边界

请查阅仓库根目录 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) 了解完整明细：
1. **VRM 人物模型资产**（`assets/models/humanoid-vrm/` 与 `public/models/xiaohei-*.vrm`）原作者为 **咚咚猜不懂**（模型原始内嵌元数据为 `Redistribution_Prohibited` / `OnlyAuthor` / `Disallow`），本项目已获作者授权随仓库与安装包非商业分发，请勿脱离本项目二次提取或用于商业用途。
2. **VRMA 动画资产**：内置动作及开源来源清单记录于 [public/animations/CREDITS.md](public/animations/CREDITS.md)。
3. **Crush Sidecar**：集成 [charmbracelet/crush](https://github.com/charmbracelet/crush) `v0.102.0`（FSL-1.1-MIT 协议），随构建分发并包含原始许可证文件。
4. 详细规格与验收清单见 [SPEC.md](SPEC.md)。
