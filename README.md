# Project Xiaohei（罗小黑桌面伴侣）

运行于 **Windows 10/11** 的轻量级 3D 人形桌面宠物与 AI 桌面伴侣，结合 **Tauri v2 (Rust)** 原生桌面物理与系统底座、**Three.js + `@pixiv/three-vrm`** 程序化动作渲染、**DeepSeek** 伴随式对话/陪看，以及内置 **Crush** 的本地授权目录轻办公能力。

---

## 核心特性

### 1. 原生桌面物理与透明小窗
- **真实桌面舞台**：Win32 后端实时扫描显示器工作区底部与普通可见窗口顶边（自动扣除被上层窗口遮挡的区间），支持桌面图标作为注视、指向或靠近目标。
- **物理动作与交互**：小黑可在桌面与窗沿间行走、跳跃、抓边攀爬、坐下休息（窗沿悬腿坐 / 地面召唤椅子 [xiaohei-chair.glb](public/models/xiaohei-chair.glb)），窗口移走后触发失撑坠落、摔倒与起身恢复；支持鼠标拖拽抛落、`Shift + 滚轮` 调节系统音量、右键菜单与托盘控制。
- **像素轮廓点穿**：`360×440` 逻辑像素透明置顶小窗跟随小黑移动，非交互像素区自动穿透鼠标点击；全屏应用下支持「自动隐藏 / 缩到角落 / 保持显示」三种策略。

### 2. 纯人形 VRM 外观与动态编排
- **黑发 / 白发双形态**：支持在设置面板与系统托盘随时切换黑发小黑（[xiaohei-black.vrm](public/models/xiaohei-black.vrm)）与白发小黑（[xiaohei-white.vrm](public/models/xiaohei-white.vrm)）。
- **程序化动作引擎**：针对零内置动画的 VRM 模型构建程序化骨骼动作库（待机、行走、坐姿、睡觉、伸懒腰、跳跃、攀爬、坠落、摔倒起身、手势、弹簧物理耳尾与口型开合）及黑咻传送门特效。
- **多轨时间轴编排（MotionPlanV2）**：支持 AI 返回可重叠的多轨道动作与位移指令，经前端关节安全限位和原生可行性校验后连贯演出。

### 3. 快脑伴随式聊天与桌面陪看
- **DeepSeek 流式对话**：直连 `deepseek-flash`（可选 `deepseek-v4-pro`），支持流式输出、当轮深思、停止/重试、多会话与 SQLite 长期记忆（支持撤销/编辑记忆）。API Key 加密托管于 **Windows 凭据管理器**。
- **剪贴板与框选截图**：`Alt+X` 将剪贴板文字放入聊天草稿，`Alt+A` 在光标所在显示器透明框选截屏并附入草稿；支持按当轮视觉信息让小黑注视或指向画面中的位置。
- **智能感知与主动陪看**：采集当前前台应用/窗口标题、Windows SMTC 音乐播放状态、电源/电量与键鼠闲置时间，支持按「窗口 / 应用 / 前台」范围控制陪看、黑帧/静态帧去重过滤、自动专注状态与老板键/锁屏自动暂停。

### 4. 慢脑轻办公（Crush 集成）
- **独立命名管道集成**：捆绑经 SHA-256 校验的官方 **Crush v0.102.0**，后台无黑框（`CREATE_NO_WINDOW`）通过 Windows 命名管道接入原生服务。
- **授权与三档信任**：选定工作目录即可在办公窗口内建立会话、查看工具调用与流式执行结果；支持 **询问（默认）/ 计划 / 完全信任** 三档模式，关闭办公窗口后当前任务继续在后台运行，支持从托盘恢复查看。

---

## 全局快捷键（默认）

| 功能 | 首选快捷键 | 占用回退组合 | 说明 |
| :--- | :--- | :--- | :--- |
| 老板键隐身 / 恢复 | `Alt+H` | `Ctrl+Alt+H` | 隐藏或唤回桌宠，同时暂停陪看 |
| 剪贴板入草稿 | `Alt+X` | `Ctrl+Alt+X` | 读取剪贴板文本并打开聊天窗口 |
| 框选截图问小黑 | `Alt+A` | `Ctrl+Alt+A` | 在当前显示器框选区域截图入草稿 |
| 暂停 / 恢复陪看 | `Ctrl+Alt+P` | `Ctrl+Alt+Shift+P` | 快速控制主动陪看开关 |

> 聊天、办公、专注等操作的快捷键均可在聊天窗口「设置」面板中查看或自定义修改。

---

## 技术栈与仓库结构

- **桌面底座与原生感知**：Tauri v2、Rust、`windows` crate、`rusqlite`（SQLite WAL）、`tokio`、`hyper`、`reqwest`
- **前端与 3D 渲染**：TypeScript、Vite、Three.js、`@pixiv/three-vrm`、`sharp`（模型贴图压缩）

```text
xiaohei-pet/
├─ SPEC.md                        # 工程规格与阶段验收基准
├─ package.json / tsconfig.json   # 前端工程与脚本配置
├─ public/models/                 # 运行时贴图压缩后的 VRM 模型与椅子 GLB
├─ assets/models/humanoid-vrm/    # 只读原始 VRM 资产归档
├─ scripts/
│  ├─ optimize-models.mjs         # VRM 贴图压缩生成脚本
│  └─ prepare-crush.mjs           # 官方 Crush v0.102.0 下载与 SHA-256 校验脚本
├─ src/
│  ├─ main.ts                     # 多窗口路由入口（桌宠 / chat / capture / office）
│  ├─ bridge/                     # Tauri IPC 与桌面物理动作桥接
│  ├─ scene/                      # Three.js VRM 适配、程序化骨骼、状态机与多轨编排
│  ├─ ui/                         # 聊天、截图、办公与设置面板
│  └─ types/                      # 前后端共享协议类型
├─ src-tauri/
│  ├─ src/
│  │  ├─ main.rs                  # Tauri 装配与命令注册
│  │  ├─ desktop_world.rs         # 原生桌面物理状态机
│  │  ├─ desktop_runtime.rs       # 窗口/工作区/遮挡计算与物理步进
│  │  ├─ desktop_icons.rs         # Windows 桌面图标采集
│  │  ├─ win_platform.rs          # DPI 换算、穿透防抖、全屏与老板键
│  │  ├─ cloud.rs + cloud/        # DeepSeek 流式对话、记忆、意图裁决与凭据管理
│  │  ├─ office.rs + office/      # Crush 命名管道进程管理与会话/权限桥
│  │  ├─ sensors.rs / presence.rs / capture.rs  # SMTC/电量/陪看抽帧/截屏
│  │  └─ storage.rs / tray.rs / shortcuts.rs    # SQLite 配置、托盘与快捷键
│  └─ tauri.conf.json / tauri.office.conf.json
└─ tests/                         # Vitest 前端单元测试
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

### 3. 测试与静态检查
```powershell
pnpm.cmd test
pnpm.cmd run build
cargo clippy --locked --manifest-path src-tauri/Cargo.toml -- -D warnings
cargo test --locked --manifest-path src-tauri/Cargo.toml
cargo test --locked --manifest-path src-tauri/Cargo.toml office::sidecar_tests -- --ignored
```

### 4. 构建 Windows x64 安装包
```powershell
pnpm.cmd run build:desktop
```
该命令会自动拉取/校验官方 `Crush v0.102.0`，最终在 `src-tauri/target/release/bundle/nsis/` 下输出包含 Crush 与许可证文件的 NSIS 安装包。

---

## 模型与第三方组件版权说明

1. **VRM 人物模型资产**（位于 `assets/models/humanoid-vrm/` 与 `public/models/xiaohei-*.vrm`）
   - 原作者：**咚咚猜不懂**
   - 模型内置 VRM 元数据声明：`licenseName: Redistribution_Prohibited`、`allowedUserName: OnlyAuthor`、`commercialUssageName: Disallow`。
   - **版权与使用边界**：相关模型版权及最终解释权归原作者所有，本项目仓库仅作个人技术学习与存档展示，**严禁将上述模型用于任何商业用途或进行二次提取、打包与再分发**。
2. **Crush**：集成了 [charmbracelet/crush](https://github.com/charmbracelet/crush)（`v0.102.0`），发布安装包内附带其原始许可证文件 `Crush-LICENSE.md`。
3. 工程详细行为边界与验收条目见 [SPEC.md](SPEC.md)。
