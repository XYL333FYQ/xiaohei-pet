# Project Xiaohei (罗小黑灵宠桌宠) — AI 工程执行规格书 (SPEC.md)

> **致 AI 编程助手（Codex / Antigravity）的系统级指令**：
> 本文件是本项目的**唯一事实来源（Single Source of Truth）**。在生成或修改任何代码前，必须严格遵守本文档的架构边界、数据结构契约、防坑规则与阶段验收标准。禁止擅自引入重型框架，禁止破坏已验收的物理手感与鼠标穿透逻辑。

---

## 1. 项目核心目标与全局架构约束

### 1.1 产品形态
一款运行于 **Windows 10/11** 的轻量化个人桌面宠物，融合：
1. **3D 三渲二（Toon Shading）罗小黑表现层**：加载标准 `.glb` 猫形态模型，渲染为 2D 番剧纯平黑块 + 深棕外扩描边画风；支持基础动作库与大模型实时骨骼参数自由组合。
2. **Tauri v2 (Rust) 系统底座**：全屏无边框透明置顶窗口 + 动态鼠标穿透 + 窗口顶栏吸附 + 全屏防打扰策略 + Windows 原生感知（SMTC 音乐、电池电量、打字频率）。
3. **双脑 AI 路由**：
   - **快脑（直连 DeepSeek Flash）**：日常陪聊、情绪安抚、剪贴板快捷键魔法、框选截图识别、手动开启的“陪看电影模式”，返回结构化 JSON（台词 + 骨骼姿态指令 + 黑咻动作）。
   - **慢脑（独立 `crush` CLI）**：在授权目录白名单内执行本地文件整理/重命名/检索，后台无黑框运行，通过 Hook 同步黑咻举牌进度，写/删操作触发前端审批气泡。

### 1.2 性能与体验红线（强制约束）
- **常驻内存预算**：正常待机与轻交互控制在 **120MB ~ 220MB**，严禁内存泄漏。
- **渲染动态降帧**：用户交互或播放动作时 `60 FPS`；无交互进入待机超过 `10s` 后自动降为 `24 FPS`；全屏隐藏状态下暂停 WebGL `requestAnimationFrame` 渲染循环（`0%` GPU 占用）。
- **零黑框与透明穿透**：调用任何 CLI 子进程在 Windows 下必须附加 `CREATE_NO_WINDOW (0x08000000)`；非交互透明区域必须 100% 穿透点击底层窗口。
- **权限处理原则**：调用系统级权限或更新 `crush.exe` 时，允许正常触发 Windows UAC 弹窗由用户点击确认，禁止编写绕过 UAC 的复杂黑客逻辑。

---

## 2. 技术栈与标准目录结构

### 2.1 技术选型
- **桌面壳与系统层**：Tauri v2 (Rust) + `windows` crate (Win32 API / SMTC / 电池 / 全局鼠标) + `rusqlite` (本地存储)
- **前端与 3D 渲染**：TypeScript + Vite + `three` (Three.js) + `@pixiv/three-vrm` + 轻量原生 DOM/CSS 或 Preact/React（避免重型 UI 库）
- **模型格式**：标准 `glTF 2.0 (.glb)` 与 `VRM 0.x (.vrm)`，存放于 `public/models/xiaohei-cat.glb`、`public/models/xiaohei-black.vrm`、`public/models/xiaohei-white.vrm`（需内置几何体兜底程序化占位模型，确保在模型未放入前工程仍可直接运行调试）

### 2.2 仓库目录规范
```text
xiaohei-pet/
├─ SPEC.md                         # 本规格书
├─ public/
│  └─ models/
│     ├─ xiaohei-cat.glb           # 猫形态运行时 3D 模型（带骨骼，瘦身目标 1~3 MB）
│     ├─ xiaohei-black.vrm         # 黑发长大人形态 3D 模型（VRM 0.x，贴图压缩版）
│     └─ xiaohei-white.vrm         # 白发长大人形态 3D 模型（VRM 0.x，贴图压缩版）
├─ src/
│  ├─ types/
│  │  └─ protocol.ts               # 前后端 IPC 事件与 AI 动作 JSON 唯一类型定义
│  ├─ scene/
│  │  ├─ toonMaterial.ts           # 三渲二无光纯色材质 + 背面法线外扩描边 Shader
│  │  ├─ modelLoader.ts            # .glb / .vrm 加载、字节解析、骨骼映射 & 缺失模型占位兜底
│  │  ├─ rigAdapter.ts             # 双形态统一骨骼/表情适配器接口与规范化控制层
│  │  ├─ catRig.ts                 # 猫形态（.glb 40 骨 + faceOverlay）适配器实现
│  │  ├─ vrmRig.ts                 # 长大人形态（.vrm 113 骨 + Blink/A + SpringBone）适配器实现
│  │  ├─ formCoordinator.ts        # 双形态流转、预拉取字节、先卸后载与显存回收协调器
│  │  ├─ boneController.ts         # 双层骨骼混合器（Base 动画 + 程序化阻尼覆盖 + 安全限位）
│  │  ├─ faceOverlay.ts            # 眼眶动态 2D 表情层（追鼠标瞳孔、眯眼、星星眼、蚊香眼）
│  │  ├─ heixiuEffect.ts           # 黑咻分身粒子、头顶状态牌与空间传送门特效
│  │  └─ petFSM.ts                 # 本地行为状态机与优先级仲裁（拎起 > 抚摸 > AI 剧本 > 自主巡逻）
│  ├─ ui/
│  │  ├─ ChatBubble.tsx            # 隐藏式气泡（聊天、秒算账/汇率、抓阄、快捷入口）
│  │  ├─ ApprovalCard.tsx          # Crush 写/删操作审批气泡（准了 / 不行）
│  │  ├─ DropPocket.tsx            # 黑咻文件临时收纳袋 & 本地文件秒转（webp转png/合PDF）
│  │  └─ SettingsModal.tsx         # 全屏策略、DPI/缩放、DeepSeek Key、授权目录、Crush 检测与更新
│  ├─ bridge/
│  │  └─ tauriBridge.ts            # Tauri invoke 与 listen 封装
│  └─ main.ts                      # 前端入口与交互 Hitbox 坐标上报
└─ src-tauri/
   ├─ tauri.conf.json              # transparent: true, decorations: false, alwaysOnTop: true
   └─ src/
      ├─ main.rs                   # 程序入口（支持正常 GUI 启动 & `--crush-hook` 子命令路由）
      ├─ win_platform.rs           # 全局鼠标轮询穿透(含DPI换算)、全屏检测、老板键、窗口顶栏吸附
      ├─ sys_sensors.rs            # Windows SMTC 听歌状态、电池电量/充电、键盘敲击频率(不记键值)
      ├─ brain_fast.rs             # 直连 DeepSeek API（对话、剪贴板、框选截图、低频陪看抽帧）
      ├─ crush_bridge.rs           # Crush 环境检测/自动安装、无黑框调用、本地 HTTP 审批桥、版本更新
      ├─ local_tools.rs            # 纯本地图片格式转换(webp->png/压缩/合PDF)、闪电倒计时
      └─ storage.rs                # SQLite 持久化（长期记忆、今日陪伴计数、设置项）
```

---

## 3. 前后端核心接口契约（严格对齐）

### 3.1 大模型动作剧本 JSON 协议（DeepSeek 返回格式）
快脑每次回复必须输出合法 JSON（或通过 Function Calling / `json_object` 约束），前端直接解析驱动骨骼与黑咻：

```typescript
export type BaseAnimType = 'idle' | 'walk' | 'sit' | 'sleep' | 'stretch' | 'peek_edge';
export type EyeStyleType = 'normal' | 'happy_squint' | 'star' | 'half_lidded' | 'shock' | 'dizzy' | 'sleepy';
export type EarPresetType = 'neutral' | 'alert' | 'droop' | 'airplane_angry' | 'twitch';
export type AccessoryType = 'none' | 'red_scarf' | 'sunglasses' | 'yellow_umbrella' | 'headphones' | 'blanket';

export interface PetActionPayload {
  speech?: string;                 // 气泡台词（为空则只做动作不说话）
  base_anim?: BaseAnimType;        // 底层循环动作
  pose?: {
    head_yaw?: number;             // 左右转头角度，硬限位 [-45, 45]
    head_pitch?: number;           // 抬头低头角度，硬限位 [-30, 35]
    head_roll?: number;            // 歪头角度，硬限位 [-30, 30]
    ears?: EarPresetType;          // 双耳姿态预设
    spine_arch?: number;           // 脊柱弓起/下压 [-1.0, 1.0]
    tail_speed?: number;           // 尾巴摆动频率倍率 [0.0, 3.0]
    eye?: EyeStyleType;            // 眼部表情贴层
  };
  heixiu?: {
    count: number;                 // 召唤黑咻数量 [0, 3]
    sign_text?: string;            // 黑咻头顶举牌文字（如 "正在整理桌面..."）
    portal_move?: boolean;         // 是否触发空间传送门位移
  };
}
```

### 3.2 前后端 Tauri IPC 通信事件表

| 方向 | 事件名 / Command | Payload 结构 | 说明 |
| :--- | :--- | :--- | :--- |
| Frontend -> Rust | `cmd_update_hitboxes` | `{ boxes: Array<{ id: string; x: number; y: number; w: number; h: number }> }` | 前端每当宠物位置或气泡尺寸变化时上报**逻辑像素包围盒** |
| Rust -> Frontend | `evt_cursor_global` | `{ x: number; y: number; is_over_pet: boolean }` | 全局鼠标逻辑坐标（供 3D 眼球/头部追踪） |
| Rust -> Frontend | `evt_system_state` | `{ is_fullscreen: boolean; battery_pct: number; is_charging: boolean; typing_cpm: number }` | 系统状态与全屏策略触发 |
| Rust -> Frontend | `evt_media_playing` | `{ is_playing: boolean; title: string; artist: string }` | Windows SMTC 音乐状态（自动触发戴耳机） |
| Rust -> Frontend | `evt_active_window_rect` | `{ title: string; x: number; y: number; width: number } \| null` | 前台普通窗口顶栏坐标（供小黑跳上窗口坐着） |
| Rust -> Frontend | `evt_crush_approval` | `{ request_id: string; tool_name: string; target_path: string; summary: string }` | Crush 写/删文件挂起审批请求 |
| Frontend -> Rust | `cmd_resolve_approval` | `{ request_id: string; approved: boolean }` | 用户点击“准了/不行”回传给 Hook 桥 |
| Frontend -> Rust | `cmd_get_settings` | `void` | 读取 SQLite 持久化设置（含 `form_mode`、`humanoid_variant`、`auto_return_delay_sec` 等） |
| Frontend -> Rust | `cmd_save_settings` | `PetSettings`（含 `form_mode?: 'auto' \| 'cat_only' \| 'humanoid_only'`、`humanoid_variant?: 'black' \| 'white'`、`auto_return_delay_sec?: number` 等） | 保存并持久化用户配置到 SQLite |
| Frontend -> Rust | `cmd_set_form` | `{ form_mode: 'auto' \| 'cat_only' \| 'humanoid_only'; humanoid_variant?: 'black' \| 'white' }` | 手动或通过托盘切换形态模式与人形态发色 |
| Rust -> Frontend | `evt_form_changed` | `{ form_mode: 'auto' \| 'cat_only' \| 'humanoid_only'; humanoid_variant: 'black' \| 'white' }` | 托盘或后端触发形态/发色切换后广播给前端 |

---

## 4. 关键模块实现规范与防坑铁律

### 4.1 3D 三渲二与骨骼安全（`src/scene/*`）
1. **三渲二材质（`toonMaterial.ts`）**：
   - 遍历 `.glb` 所有 `THREE.Mesh`，主体材质替换为 `THREE.MeshBasicMaterial`（或两阶 `THREE.MeshToonMaterial` + 关闭环境高光），彻底消除 3D 塑料感。
   - 描边实现：为每个 Mesh 生成背面外扩克隆体（`side: THREE.BackSide`，顶点沿法线外扩 `0.015 ~ 0.025`，颜色 `#231815` 深棕黑），实现稳定卡通描边。
2. **骨骼安全限位器（`boneController.ts`）**：
   - 所有外部（包括大模型 JSON）传入的骨骼角度，在应用前**必须经过 `MathUtils.clamp` 硬限位**，并通过二阶弹簧阻尼（Spring Damping）逐帧逼近目标值，严禁直接赋值突变。
3. **未导入 `.glb` 时的兜底**：
   - 若 `public/models/xiaohei-cat.glb` 加载 404，自动生成一个由胶囊体+双耳锥体+链式尾节组成的临时三渲二黑猫骨架，保证工程随时可编译运行、交互可测；人形态 `.vrm` 保留原生 `VRM/MToon` 材质并在加载失败时维持/回退猫形态。

### 4.2 Windows 动态鼠标穿透与 DPI 对齐（`src-tauri/src/win_platform.rs`）
1. **DPI 换算铁律**：Win32 `GetCursorPos` 返回的是物理像素坐标，必须除以主显示器 `scale_factor` 转换为与前端 CSS 一致的逻辑像素后再与 `hitboxes` 碰撞检测。
2. **穿透切换防抖**：Rust 侧以 `30Hz` 轮询鼠标坐标。只有当 `is_inside_any_hitbox` 状态发生布尔翻转时，才调用 `window.set_ignore_cursor_events(!inside)`，避免每帧重复调用系统 API。
3. **全屏策略执行**：检测到前台窗口全屏时，读取用户配置 `fullscreen_mode`（`'hide' | 'corner_mini' | 'keep'`）通知前端执行对应形态切换。

### 4.3 独立 Crush CLI 集成与单二进制 Hook（`src-tauri/src/crush_bridge.rs`）
1. **环境检测与更新**：启动时异步执行 `crush --version`。未检测到则弹窗提示并触发自动安装；检测到远端版本更高时，发送事件让前端弹出“发现新技能包”气泡，用户确认后下载覆盖（允许正常弹出系统 UAC 授权框）。
2. **免脚本 Hook 路由**：在自动生成的 `crushrc` 中，将 `PreToolUse` 与 `PostToolUse` 钩子指向桌宠自身可执行文件：`"<path_to_xiaohei.exe>" --crush-hook <EventName>`。
   - Read/Search 类只读工具：直接放行并推送黑咻举牌状态。
   - Write/Edit/Delete/Shell 类修改工具：向本地 `127.0.0.1` 审批端口发请求挂起，等待前端 `cmd_resolve_approval` 结果后再输出 `{"decision":"allow"}` 或 `{"decision":"deny"}`（超时 `180s` 默认 `deny`）。

---

## 5. 分阶段开发任务与验收标准（DoD）

AI 必须按以下顺序逐阶段交付，**当前阶段未通过验收前，严禁跨阶段堆砌后续功能**：

### 阶段 1（M1）：透明桌面壳 + 三渲二罗小黑物理原型
- **交付内容**：
  1. Tauri v2 全屏透明置顶窗口 + 动态鼠标穿透 + 系统托盘 + 老板键（`Alt+H` 一键钻空间门隐身）+ 全屏策略设置。
  2. Three.js 渲染器 + 三渲二材质描边 + 多形态加载器（`xiaohei-cat.glb` / `xiaohei-black.vrm` / `xiaohei-white.vrm`，含猫占位骨架与先卸后载切换协调）+ 动态表情眼部层。
  3. 完整物理交互：猫形态实现鼠标眼神/转头追踪、头顶抚摸眯眼、连戳炸毛、拖拽拎起重力摆动与落回任务栏回弹、推至屏幕边缘扒框偷看、红点逗猫、滚轮悬停调系统音量；人形态实现自然站立/坐姿、呼吸眨眼、耳尾微动、追鼠标、摸头闭眼笑、戳击反应、拖拽回弹与滚轮调音量，其中双足 `walk` 位移由黑咻空间传送门短距瞬移替代（扒框偷看与追红点专属于猫形态）。
- **验收标准（DoD）**：
  - 125% / 150% DPI 缩放下，鼠标划过宠物（含猫形态与人形态）100% 可交互，划出轮廓外立即点穿操作底层窗口。
  - M1 阶段 `'auto'` 默认维持猫形态待机，人形态通过**设置面板或系统托盘快捷切换**直接验收（不提前引入 M2 对话气泡与快捷键）。
  - 日常猫形态挂机 30 分钟内存稳定在 `220MB` 以内，空闲降帧正常；人形态切回猫形态后彻底释放 VRM 显存，无内存泄漏。

### 阶段 2（M2）：系统感知 + DeepSeek 快脑与自由动作联动
- **交付内容**：
  1. Windows SMTC 音乐监听（播放自动戴小耳机晃动）、电池电量反应、键盘敲击频率统计、前台窗口顶栏吸附。
  2. 隐藏式聊天气泡接入 DeepSeek Flash，解析 `PetActionPayload` JSON 驱动骨骼自由组合新姿态与黑咻举牌。
  3. SQLite 本地长期记忆 + 剪贴板快捷键（`Alt+X`）+ 框选截图问小黑（`Alt+A`）+ 手动开关“陪看电影模式”。
- **验收标准（DoD）**：
  - 每次聊天回复均能平滑过渡到不同的骨骼组合姿态，无穿模与卡顿；播歌/插拔电源能在 `2s` 内触发对应动画。

### 阶段 3（M3）：独立 Crush CLI 轻办公 + 实用小工具 + 浪漫彩蛋
- **交付内容**：
  1. Crush 自动检测安装、授权目录配置、无黑框 `crush run` 调用、单二进制 `--crush-hook` 审批气泡闭环、版本检测更新提示。
  2. 本地顺手小工具：黑咻文件临时收纳袋、本地图片转 PNG/压缩/合 PDF、黑咻闪电倒计时、气泡秒算账/汇率。
  3. 浪漫彩蛋：Cloudflare Worker 双向悄悄话空投、睡前陪伴小账单、天气/纪念日挂件。
- **验收标准（DoD）**：
  - 整理授权文件夹时全程零黑框，修改文件必弹审批气泡且点拒绝能阻断写入；文件拖入收纳袋可顺利再拖入微信发送。

---

## 6. 给用户的 AI 召唤话术模板（直接复制使用）

每次开启新任务时，将以下对应指令发给 **Codex** 或 **Antigravity**：

- **启动阶段 1（M1）指令**：
  > 请仔细阅读项目根目录的 `SPEC.md`，严格按照 **第 2、3、4 节规范**，执行 **阶段 1（M1）** 的全部代码实现。确保先内置占位三渲二骨架以防 `xiaohei.glb` 尚未放入，重点保证 Windows DPI 换算下的动态鼠标穿透精度与动态降帧策略。完成后列出运行与验收自测步骤。

- **启动阶段 2（M2）指令**：
  > 请阅读 `SPEC.md`，在 **阶段 1** 已验收代码的基础上（严禁破坏现有鼠标穿透与骨骼限位逻辑），实现 **阶段 2（M2）** 的 Windows SMTC/电量/窗口顶栏感知，以及直连 DeepSeek Flash 的 `PetActionPayload` 动作编排、剪贴板快捷键与框选截图功能。

- **启动阶段 3（M3）指令**：
  > 请阅读 `SPEC.md`，实现 **阶段 3（M3）** 的独立 `crush` CLI 检测安装/更新、无黑框子进程调用与 `--crush-hook` 本地审批闭环，并补齐黑咻文件收纳袋、本地格式转换与双向悄悄话空投模块。