> [!WARNING]
> **本文档已归档（旧版“猫+人双形态”施工计划）**，请以 [docs/xiaohei_frontend_v2_spec.md](../../xiaohei_frontend_v2_spec.md) 为唯一权威基准。

# Project Xiaohei Stage 0 & Stage 1 (M1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 完成 Stage 0 模型瘦身与三渲二/VRM 浏览器实机预览验收，并交付 Stage 1 (M1) Windows 10/11 透明置顶双形态（猫 `.glb` + 黑/白发 `.vrm`）桌宠核心底座与完整物理交互。

**Architecture:** 前端基于 Vite + TypeScript + Three.js（配合 `@pixiv/three-vrm`），通过统一的 `PetRigAdapter` 抽象屏蔽 `.glb` 四足猫骨与 `.vrm` 113 骨差异，并由 `FormCoordinator` 实行“先异步拉取字节 -> 传送门合拢遮罩 -> `dispose()` 彻底卸载旧模型 -> 解析加载新模型”的单活切换；后端采用 Tauri v2 (Rust) + `windows` crate + `rusqlite`，提供 DPI 换算防抖的 `30Hz` 鼠标穿透、全屏检测、老板键、托盘切形态与配置持久化。（M2 DeepSeek/SMTC 与 M3 Crush CLI 在 M1 通过 DoD 验收后各自独立规划实施。）

**Tech Stack:** Node.js `v26+` (`pnpm.cmd` / `npm.cmd`), TypeScript, Vite, Vitest, Three.js, `@pixiv/three-vrm`, `sharp`, Tauri v2 (Rust, `windows` crate, `rusqlite`, `tauri-plugin-global-shortcut`).

**Spec:**
- 基线规格：[SPEC.md](../../../SPEC.md)
- 双形态扩展设计：[2026-11-25-dual-form-xiaohei-design.md](../specs/2026-11-25-dual-form-xiaohei-design.md)

---

## Global Constraints

- **内存红线**：日常猫形态待机整进程（Tauri + WebView2）控制在 `120MB ~ 220MB`，严禁切换形态造成 WebGL 资源泄漏。
- **动态降帧**：交互或动画播放时 `60 FPS`；空闲无交互超过 `10s` 降为 `24 FPS`；全屏隐藏态暂停 `requestAnimationFrame`（`0%` GPU）。
- **单活零重叠**：`FormCoordinator` 禁止猫与 VRM 或黑白发 VRM 同时驻留 GPU 显存，必须先卸旧模型再装配新模型，并用递增 `switchToken` 取消过期请求。
- **骨骼硬限位与阻尼**：`head_yaw ∈ [-45, 45]`、`head_pitch ∈ [-30, 35]`、`head_roll ∈ [-30, 30]`、`spine_arch ∈ [-1.0, 1.0]`、`tail_speed ∈ [0.0, 3.0]`，经二阶弹簧阻尼逐帧逼近。
- **VRM 实测约束**：两套 `.vrm` 仅 `Blink` 与 `A` 具备真实网格变形，`eye.R` 需按节点名手动配对 `eye.L`，禁止调用空绑定的 `Joy/Angry/Sorrow/Fun/I/U/E/O/Blink_R` 预设。
- **Windows DPI 与黑框约束**：`GetCursorPos` 物理坐标必须除以显示器 `scale_factor` 再做 hitbox 碰撞；仅在 `is_inside_any_hitbox` 布尔翻转时调用 `set_ignore_cursor_events`；所有子进程附加 `CREATE_NO_WINDOW (0x08000000)`。
- **PowerShell 脚本策略**：本机禁止执行 `.ps1` 脚本，所有包管理命令在 PowerShell 中统一调用 `pnpm.cmd` 或 `npm.cmd`。

## Review Focus

1. **模型缺失或 VRM 文件损坏降级**：`public/models/xiaohei-cat.glb` 缺失时必须自动启用程序化胶囊黑猫兜底；`.vrm` 解析抛错时必须回退猫形态并释放临时缓冲，不可黑屏或卡死状态机。
2. **快速连切竞态（`switchToken` 取消）**：`cat -> black -> white -> cat` 在异步加载未完成前连续触发时，过期 `ArrayBuffer` 必须被丢弃且不触发错乱卸载。
3. **非 100% DPI 缩放与防抖边界**：`125%` / `150%` 缩放下物理像素换算逻辑像素精度误差 `< 1px`；指针停留在 hitbox 内外移动时不得每帧重复调用 `set_ignore_cursor_events`。
4. **越界骨骼角度与 VRM 空变形保护**：`head_yaw: 999` 必须被 clamp 到 `45`；VRM 表情驱动调用未知或空表情时安全映射为姿势/无操作而不抛错。
5. **全屏隐藏恢复与帧时间尖峰保护**：从 `0 FPS` 全屏隐藏恢复渲染时，`dt` 必须 clamp 到 `<= 0.1s`，防止弹簧骨与物理摆动瞬间炸飞。

---

## File Structure

- `package.json`, `tsconfig.json`, `vite.config.ts`, `vitest.config.ts`, `index.html`, `.gitignore` — 前端工程与测试底座
- `SPEC.md` — 同步双形态路径、配置字段、IPC 与 M1 验收边界
- `scripts/optimize-models.mjs` — Stage 0 GLB/VRM 二进制分块瘦身脚本（不破环 VRM0 扩展与形态键）
- `public/models/xiaohei-cat.glb`, `public/models/xiaohei-black.vrm`, `public/models/xiaohei-white.vrm` — 运行时模型资产
- `src/types/protocol.ts` — 前后端共享协议类型与配置常量
- `src/scene/boneController.ts` — 角度硬限位、二阶弹簧阻尼器与通道混合
- `src/scene/toonMaterial.ts` — 三渲二纯色 + `#231815` 背面外扩描边与统一平光场景配置
- `src/scene/rigAdapter.ts` — `PetRigAdapter` 统一抽象、`Box3` 接地归一化与 WebGL 递归释放工具
- `src/scene/faceOverlay.ts` — 猫形态 2D 动态瞳孔与 7 种眼部表情贴片
- `src/scene/catRig.ts` — 猫 `.glb` 装载、40 骨映射与程序化胶囊黑猫兜底模型
- `src/scene/vrmRig.ts` — `@pixiv/three-vrm` 装载、`eye.R` 配对、`Blink`/`A` 安全表情、人型程序化基础姿态
- `src/scene/heixiuEffect.ts` — 黑咻粒子、头顶提示牌与空间传送门变身/瞬移遮罩
- `src/scene/formCoordinator.ts` — 单活形态状态机、字节预拉取、先卸后载与 `switchToken` 竞态保护
- `src/scene/petFSM.ts` — 交互优先级仲裁（拖拽 > 摸/戳 > 靠边/红点 > AI > 巡逻）、动态降帧、屏幕包围盒投影
- `src/bridge/tauriBridge.ts` — Tauri invoke/listen 封装（附纯浏览器预览模式无报错降级桩）
- `src/ui/SettingsModal.tsx` — 轻量 DOM/Preact 设置弹窗（形态模式、发色、冷却时间、全屏策略、缩放）
- `src/main.ts` — 主入口：Stage 0 预览调试面板 + M1 交互事件与 Hitbox 上报循环
- `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`, `src-tauri/capabilities/default.json` — Tauri v2 配置
- `src-tauri/src/main.rs` — GUI 启动入口、全局快捷键与模块装配
- `src-tauri/src/storage.rs` — SQLite 设置表持久化与单测
- `src-tauri/src/win_platform.rs` — `30Hz` DPI 鼠标穿透、全屏检测、系统音量调节与单测
- `src-tauri/src/tray.rs` — 系统托盘与右键快速切形态菜单

---

### Task 1: 初始化 Git 与前端工程底座并同步 `SPEC.md`

**Files:**
- Create: `.gitignore`, `package.json`, `tsconfig.json`, `vite.config.ts`, `vitest.config.ts`, `index.html`
- Modify: `SPEC.md:34-152`

**Interfaces:**
- Produces: 可运行的 `pnpm.cmd test`、`pnpm.cmd run build`、`pnpm.cmd run dev` 基础工程；同步后的 `SPEC.md`。

- [ ] **Step 1: 初始化 Git 仓库与 `.gitignore`**
  运行 `git init` 并创建 `.gitignore`（忽略 `node_modules/`、`dist/`、`src-tauri/target/`、`*.log`、`.DS_Store`；保留 `assets/models/` 与 `public/models/` 的追踪规则由后续决定，暂不忽略 `public/models/` 或按需忽略大文件）。

- [ ] **Step 2: 写入 `package.json`、`tsconfig.json`、`vite.config.ts`、`vitest.config.ts` 与 `index.html`**
  安装核心依赖：`three`、`@types/three`、`@pixiv/three-vrm`、`@tauri-apps/api`、`@tauri-apps/plugin-global-shortcut`、`vite`、`typescript`、`vitest`、`jsdom`、`sharp`。注意 `tsconfig.json` 开启 `strict: true` 与 DOM/ES2022 目标。

- [ ] **Step 3: 同步更新 [SPEC.md](../../../SPEC.md) 的双形态补充条目**
  依据 [2026-11-25-dual-form-xiaohei-design.md](../specs/2026-11-25-dual-form-xiaohei-design.md)，更新第 2.2 节 `public/models/` 多形态文件列表与 `rigAdapter.ts` / `formCoordinator.ts` / `vrmRig.ts` / `catRig.ts` 目录项，在第 3.2 节补充 `cmd_set_form`、`cmd_get_settings`、`cmd_save_settings`、`evt_form_changed`，并在第 5 节 M1 验收中注明人形态由设置/托盘切换验收、双足 `walk` 由空间门短距瞬移替代。

- [ ] **Step 4: 安装依赖并验证空工程构建与 Vitest 运行正常**
  Run: `pnpm.cmd install && pnpm.cmd exec tsc --noEmit && pnpm.cmd exec vitest run`
  Expected: 依赖安装无报错，`tsc --noEmit` 退出码 `0`（若暂无测试文件可加一条 `--passWithNoTests` 确认 Vitest 可启动）。

- [ ] **Step 5: Commit**
  ```bash
  git add .gitignore package.json pnpm-lock.yaml tsconfig.json vite.config.ts vitest.config.ts index.html SPEC.md
  git commit -m "chore: bootstrap frontend toolchain and sync dual-form spec"
  ```

---

### Task 2: Stage 0 模型资产瘦身脚本与运行时模型产出

**Files:**
- Create: `scripts/optimize-models.mjs`
- Create: `tests/optimize-models.test.mjs`
- Create (output artifacts): `public/models/xiaohei-cat.glb`, `public/models/xiaohei-black.vrm`, `public/models/xiaohei-white.vrm`

**Interfaces:**
- Consumes: `assets/models/cat-glb/xiaohei-cat-walk-rigged-meshy.glb`, `assets/models/humanoid-vrm/黑发小黑.vrm`, `assets/models/humanoid-vrm/白发小黑.vrm`
- Produces:
  - `parseGlb(buffer: Uint8Array): { json: object; bin: Uint8Array }`
  - `rebuildGlb(json: object, replacedImages: Map<number, { data: Uint8Array; mimeType: string }>): Uint8Array`
  - 瘦身后的 `public/models/xiaohei-cat.glb`（目标 `<= 3 MB`）、`xiaohei-black.vrm` 与 `xiaohei-white.vrm`（保留全部 VRM 0.x `extensions.VRM`、骨骼与 `Blink`/`A` morphTargets）。

- [ ] **Step 1: 编写失败测试 `tests/optimize-models.test.mjs`**
  测试 `parseGlb` 与 `rebuildGlb` 在 4 字节对齐、替换指定 `image` 后的 `bufferView.byteOffset`/`byteLength` 重算、以及 `extensions.VRM` 完整保留方面不损坏任何字段（先对小型合成 GLB buffer 断言输出字节数变小且 JSON `extensions.VRM` 与 `accessors` 字节视图依然合法越界为 `false`）。

- [ ] **Step 2: 运行测试确认失败**
  Run: `pnpm.cmd exec vitest run tests/optimize-models.test.mjs`
  Expected: FAIL (`Cannot find module '../scripts/optimize-models.mjs'`).

- [ ] **Step 3: 实现 `scripts/optimize-models.mjs`**
  实现纯 Node GLB 二进制分块解析与重建器：
  1. 针对猫 `.glb`：保留骨骼与 `Walking` 动画，将 `images` 中冗余写实法线/金属粗糙度图替换/降为 `1x1` 占位或剥离引用，主贴图用 `sharp` 缩放至 `<= 512px` 并转为 WebP/调色板 PNG；
  2. 针对两套 `.vrm`：仅将超过 `1024px` 的 PNG 贴图用 `sharp` 等比压至最大边 `1024px`（色板/压缩 PNG，`mimeType` 保持 `image/png` 以 100% 兼容 VRM 0.x），不改动几何体、`accessors`、morphTargets 与 `extensions.VRM`。
  在 `package.json` 添加 `"optimize:models": "node scripts/optimize-models.mjs"`。

- [ ] **Step 4: 运行单测并执行实际模型瘦身校验**
  Run: `pnpm.cmd exec vitest run tests/optimize-models.test.mjs && pnpm.cmd run optimize:models`
  Expected: 单测 PASS；`public/models/xiaohei-cat.glb` 体积 `<= 3 MB`，`xiaohei-black.vrm` 与 `xiaohei-white.vrm` 体积显著下降且用校验脚本读回确认 `extensions.VRM.blendShapeMaster` 与 `skins[0].joints.length === 113` 完好无损。

- [ ] **Step 5: Commit**
  ```bash
  git add scripts/optimize-models.mjs tests/optimize-models.test.mjs package.json public/models/
  git commit -m "feat: add Stage 0 GLB/VRM texture optimizer and generate runtime models"
  ```

---

### Task 3: 核心协议类型、角度硬限位与二阶弹簧阻尼器（TDD）

**Files:**
- Create: `src/types/protocol.ts`
- Create: `src/scene/boneController.ts`
- Create: `tests/boneController.test.ts`

**Interfaces:**
- Produces in `src/types/protocol.ts`:
  - `BaseAnimType`, `EyeStyleType`, `EarPresetType`, `AccessoryType`, `PetActionPayload`
  - `FormMode = 'auto' | 'cat_only' | 'humanoid_only'`
  - `HumanoidVariant = 'black' | 'white'`
  - `ActiveForm = 'cat' | 'humanoid_black' | 'humanoid_white'`
  - `HitboxRect`, `AppSettings`, `CursorGlobalEvent`, `SystemStateEvent`
- Produces in `src/scene/boneController.ts`:
  - `POSE_LIMITS` 常量对象
  - `clampPoseInput(pose: PetActionPayload['pose']): RequiredPoseTargets`
  - `class SpringScalar { constructor(stiffness?: number, damping?: number); step(target: number, dt: number): number; reset(value?: number): void; }`
  - `class BoneController { setTargetPose(pose: PetActionPayload['pose']): void; update(dt: number, adapter: PetRigAdapter): void; }`

- [ ] **Step 1: 编写失败测试 `tests/boneController.test.ts`**
  验证：
  1. `clampPoseInput({ head_yaw: 999, head_pitch: -200, head_roll: 120, spine_arch: 5, tail_speed: -2 })` 精确截断为 `{ head_yaw: 45, head_pitch: -30, head_roll: 30, spine_arch: 1.0, tail_speed: 0 }`；
  2. `SpringScalar.step(30, 1.5)` 在超大 `dt = 1.5s` 时（内含 `dt <= 0.1s` 防尖峰截断）不会发散超调或出现 `NaN`；
  3. 连续步进 `SpringScalar` 趋近目标角并稳定收敛。

- [ ] **Step 2: 运行测试确认失败**
  Run: `pnpm.cmd exec vitest run tests/boneController.test.ts`
  Expected: FAIL (`Cannot find module '../src/scene/boneController'`).

- [ ] **Step 3: 编写 `src/types/protocol.ts` 与 `src/scene/boneController.ts`**
  对齐 `SPEC.md` 第 3.1/3.2 节与设计文档第 5.2 节类型；`SpringScalar` 内部对 `dt` 做 `Math.min(Math.max(dt, 0), 0.1)` 夹紧后做半隐式欧拉二阶阻尼更新，`BoneController` 只向 `PetRigAdapter.applyPose(...)` 输出限位阻尼后的安全值。

- [ ] **Step 4: 运行测试并校验类型**
  Run: `pnpm.cmd exec vitest run tests/boneController.test.ts && pnpm.cmd exec tsc --noEmit`
  Expected: PASS，零 TS 编译错误。

- [ ] **Step 5: Commit**
  ```bash
  git add src/types/protocol.ts src/scene/boneController.ts tests/boneController.test.ts
  git commit -m "feat: define dual-form protocol types and clamped spring bone controller"
  ```

---

### Task 4: 三渲二材质描边、尺寸接地归一化与 WebGL 释放工具（TDD）

**Files:**
- Create: `src/scene/toonMaterial.ts`
- Create: `src/scene/rigAdapter.ts`
- Create: `tests/rigAdapter.test.ts`

**Interfaces:**
- Produces in `src/scene/toonMaterial.ts`:
  - `applyCatToonShading(root: THREE.Object3D, options?: { bodyColor?: number; outlineColor?: number; outlineScale?: number }): void`
  - `createFlatSceneLights(): THREE.Group`
- Produces in `src/scene/rigAdapter.ts`:
  - `interface PetRigAdapter`（含 `readonly kind: 'cat' | 'humanoid'`, `readonly root: THREE.Group`, `update(dt: number): void`, `setBaseAnim(anim: BaseAnimType): void`, `applyPose(pose: ResolvedPose): void`, `setGazeTarget(ndcX: number, ndcY: number): void`, `setSpeechActive(speaking: boolean): void`, `getWorldBounds(): THREE.Box3`, `dispose(): void`）
  - `normalizeAndGroundObject(root: THREE.Object3D, targetHeight: number): number`
  - `disposeObject3DTree(root: THREE.Object3D): { geometries: number; materials: number; textures: number }`

- [ ] **Step 1: 编写失败测试 `tests/rigAdapter.test.ts`**
  构造偏移且非标准高度的 `THREE.Mesh`（如高度 `1.9`、居中 `[-0.95, 0.95]`）与带 `Texture` 的材质：
  1. 断言 `normalizeAndGroundObject(mesh, 0.45)` 后，更新世界矩阵的 `Box3` 高度近似 `0.45` 且 `min.y` 为 `0`（误差 `< 1e-4`）；
  2. 断言 `applyCatToonShading(group)` 为每个原始 `Mesh` 替换成非光照 `MeshBasicMaterial`（或两阶 Toon）并生成 `side === THREE.BackSide`、`color === 0x231815` 的描边克隆网格；
  3. 断言 `disposeObject3DTree(group)` 触发所有 `geometry.dispose()`、`material.dispose()` 与 `texture.dispose()` 且返回计数正确。

- [ ] **Step 2: 运行测试确认失败**
  Run: `pnpm.cmd exec vitest run tests/rigAdapter.test.ts`
  Expected: FAIL (`Cannot find module '../src/scene/rigAdapter'`).

- [ ] **Step 3: 实现 `src/scene/toonMaterial.ts` 与 `src/scene/rigAdapter.ts`**
  注意 `applyCatToonShading` 若处理 `SkinnedMesh` 描边时，若克隆 `SkinnedMesh` 必须共享原 `skeleton` 绑定（`cloned.bind(orig.skeleton, orig.bindMatrix)`）或用顶点法线外扩 `onBeforeCompile` shader，否则带骨骼的猫模型动画时描边会留在原位不跟骨！此细节在注释与实现中明确处理。

- [ ] **Step 4: 运行测试并校验类型**
  Run: `pnpm.cmd exec vitest run tests/rigAdapter.test.ts && pnpm.cmd exec tsc --noEmit`
  Expected: PASS。

- [ ] **Step 5: Commit**
  ```bash
  git add src/scene/toonMaterial.ts src/scene/rigAdapter.ts tests/rigAdapter.test.ts
  git commit -m "feat: implement Toon shading, grounding normalization, and WebGL disposal"
  ```

---

### Task 5: 猫形态 `.glb` 骨骼装配、2D 动态眼眶贴片与程序化兜底模型

**Files:**
- Create: `src/scene/faceOverlay.ts`
- Create: `src/scene/catRig.ts`
- Create: `tests/catRig.test.ts`

**Interfaces:**
- Consumes: `applyCatToonShading`, `normalizeAndGroundObject`, `disposeObject3DTree`, `PetRigAdapter`
- Produces:
  - `class CatFaceOverlay`（支持 `setEyeStyle(style: EyeStyleType)`, `setGaze(nx: number, ny: number)`, `update(dt: number)`, `dispose()`）
  - `loadCatRig(buffer?: ArrayBuffer): Promise<PetRigAdapter>`（当 `buffer` 缺失或解析失败时自动构建胶囊+双锥耳+4节尾巴的程序化三渲二兜底猫骨架）

- [ ] **Step 1: 编写失败测试 `tests/catRig.test.ts`**
  验证：
  1. `loadCatRig(undefined)` 返回有效 `PetRigAdapter`（`kind === 'cat'`），`getWorldBounds()` 脚底贴地且高度符合配置；
  2. 传入损坏的 `new ArrayBuffer(16)` 时不抛未捕获异常，安全回退到占位猫骨架；
  3. 调用 `adapter.applyPose(...)`（含 `ears: 'airplane_angry'` 与 `eye: 'star'`）可驱动耳骨/尾骨旋转且调用 `dispose()` 后清理所有几何材质资源。

- [ ] **Step 2: 运行测试确认失败**
  Run: `pnpm.cmd exec vitest run tests/catRig.test.ts`
  Expected: FAIL。

- [ ] **Step 3: 实现 `src/scene/faceOverlay.ts` 与 `src/scene/catRig.ts`**
  - `catRig.ts` 按实测骨骼名映射：`head`, `neck_01`/`neck1`, `ear.L`/`ear.R`, `spine_02`/`spine_04`, `tail1`~`tail4`；加载 `Walking` 动画至 `THREE.AnimationMixer` 用于 `walk` 状态，其余 `idle`/`sit`/`sleep`/`stretch`/`peek_edge` 在基础骨角+呼吸正弦波上混合实现；
  - `faceOverlay.ts` 使用 Canvas2D 纹理或矢量平面贴片在猫脸前方渲染纯白眼框与追踪瞳孔，覆盖 `normal`、`happy_squint`、`star`、`half_lidded`、`shock`、`dizzy`、`sleepy`。

- [ ] **Step 4: 运行测试并校验类型**
  Run: `pnpm.cmd exec vitest run tests/catRig.test.ts && pnpm.cmd exec tsc --noEmit`
  Expected: PASS。

- [ ] **Step 5: Commit**
  ```bash
  git add src/scene/faceOverlay.ts src/scene/catRig.ts tests/catRig.test.ts
  git commit -m "feat: implement cat GLB rig, 2D face overlay, and procedural fallback"
  ```

---

### Task 6: 长大 VRM 适配器、实测安全表情驱动与人型程序化基础姿态（TDD）

**Files:**
- Create: `src/scene/vrmRig.ts`
- Create: `tests/vrmRig.test.ts`

**Interfaces:**
- Consumes: `@pixiv/three-vrm`, `normalizeAndGroundObject`, `disposeObject3DTree`, `PetRigAdapter`
- Produces:
  - `mapEyeStyleToVrmBlink(style: EyeStyleType): number`（仅输出实测有效的 `blink` 权重 `0..1`，不触碰空 `BlendShapePreset`）
  - `loadVrmRig(buffer: ArrayBuffer, variant: HumanoidVariant): Promise<PetRigAdapter>`

- [ ] **Step 1: 编写失败测试 `tests/vrmRig.test.ts`**
  Mock/构造轻量 VRM 结构节点验证：
  1. `mapEyeStyleToVrmBlink` 对 `'happy_squint'` / `'sleepy'` 返回对应闭眼权值，对 `'joy'`/`'star'` 等不调用不存在的 `Joy`/`I`/`U`/`E`/`O`/`Blink_R` 预设；
  2. `setSpeechActive(true)` 随时间只调制 `'a'`（`A`）嘴型权重在 `[0, 0.85]` 波动，`setSpeechActive(false)` 平滑回 `0`；
  3. 节点检索同时绑定 `leftEye` (`eye.L`) 与名称匹配的 `eye.R`，调用 `setGazeTarget` 时双眼旋转角一致；
  4. 人形态基础姿态 `idle` 下上臂（`leftUpperArm`/`rightUpperArm`）呈现自然下垂夹角（非 `0` 度 T-Pose），`sit` 下大腿/膝盖弯曲。

- [ ] **Step 2: 运行测试确认失败**
  Run: `pnpm.cmd exec vitest run tests/vrmRig.test.ts`
  Expected: FAIL。

- [ ] **Step 3: 实现 `src/scene/vrmRig.ts`**
  使用 `GLTFLoader` + `VRMLoaderPlugin` 解析 `ArrayBuffer`，执行 `VRMUtils.rotateVRM0(vrm)` 面向前方，按目标逻辑高度（约猫高的 `2.2` 倍）执行 `normalizeAndGroundObject`，驱动 `Head`/`Neck`/`Spine`/`Chest`/`UpperArm`/`UpperLeg`/`LowerLeg`、自定义节点 `耳朵.L`/`耳朵.R`、`wb`~`wb.005` 尾巴正弦摆动，并每帧调用 `vrm.update(dt)`（驱动自带 `3` 组 `springBoneManager`）。`dispose()` 内调用 `VRMUtils.deepDispose(vrm.scene)`。

- [ ] **Step 4: 运行测试并校验类型**
  Run: `pnpm.cmd exec vitest run tests/vrmRig.test.ts && pnpm.cmd exec tsc --noEmit`
  Expected: PASS。

- [ ] **Step 5: Commit**
  ```bash
  git add src/scene/vrmRig.ts tests/vrmRig.test.ts
  git commit -m "feat: add VRM rig adapter with safe Blink/A expressions and procedural poses"
  ```

---

### Task 7: 黑咻空间门特效与单活先卸后载 `FormCoordinator`（TDD）

**Files:**
- Create: `src/scene/heixiuEffect.ts`
- Create: `src/scene/formCoordinator.ts`
- Create: `tests/formCoordinator.test.ts`

**Interfaces:**
- Consumes: `loadCatRig`, `loadVrmRig`, `PetRigAdapter`, `FormMode`, `HumanoidVariant`, `ActiveForm`
- Produces:
  - `class HeixiuEffect { playPortalTransition(midCallback: () => Promise<void> | void): Promise<void>; setCount(n: number): void; setSignText(text?: string): void; update(dt: number): void; }`
  - `class FormCoordinator { getActiveForm(): ActiveForm; getAdapter(): PetRigAdapter | null; setSettings(mode: FormMode, variant: HumanoidVariant, cooldownSec: number): Promise<void>; notifyInteractionActive(source: string, active: boolean): void; tick(dt: number): void; forceSwitch(target: ActiveForm): Promise<void>; }`

- [ ] **Step 1: 编写失败测试 `tests/formCoordinator.test.ts`**
  使用可控异步加载桩（fake `fetchBuffer` / `loadAdapter`）与事件日志数组测试：
  1. **严格先卸后载**：切换 `cat -> humanoid_black` 时，操作日志顺序必须为 `['fetch:humanoid_black', 'dispose:cat', 'mount:humanoid_black']`，绝不出现 `mount` 先于旧模型 `dispose`；
  2. **竞态取消**：在 `fetch:humanoid_black` 尚未 resolve 时连续触发切换到 `cat`，旧的 `switchToken` 作废，`humanoid_black` 字节加载完成后既不挂载也不销毁当前 `cat`；
  3. **`'auto'` 冷却滞回**：开启 `chat` 切成人形态后关闭 `chat`，`44s` 内仍保持人形态，满 `45s` 后自动触发切回 `cat` 并释放 VRM；期间重新激活 `chat` 则重置计时器；
  4. **损坏降级**：加载 `.vrm` 抛错时安全回退 `cat`（或占位猫）且不抛未捕获异常。

- [ ] **Step 2: 运行测试确认失败**
  Run: `pnpm.cmd exec vitest run tests/formCoordinator.test.ts`
  Expected: FAIL。

- [ ] **Step 3: 实现 `src/scene/heixiuEffect.ts` 与 `src/scene/formCoordinator.ts`**
  `HeixiuEffect` 用轻量化 Three.js 黑咻球体与传送门圆环缩放遮罩驱动过渡峰值回调；`FormCoordinator` 通过依赖注入或默认 loader 工厂实现异步字节拉取、`switchToken` 守卫、单活先卸后载及冷却计时。

- [ ] **Step 4: 运行测试并校验类型**
  Run: `pnpm.cmd exec vitest run tests/formCoordinator.test.ts && pnpm.cmd exec tsc --noEmit`
  Expected: PASS。

- [ ] **Step 5: Commit**
  ```bash
  git add src/scene/heixiuEffect.ts src/scene/formCoordinator.ts tests/formCoordinator.test.ts
  git commit -m "feat: add Heixiu portal transition and race-safe single-active FormCoordinator"
  ```

---

### Task 8: `PetFSM` 物理交互、动态降帧与 Stage 0 浏览器实机预览门禁

**Files:**
- Create: `src/scene/petFSM.ts`
- Create: `src/bridge/tauriBridge.ts`
- Create: `src/main.ts`
- Create: `tests/petFSM.test.ts`
- Modify: `index.html`

**Interfaces:**
- Consumes: `FormCoordinator`, `BoneController`, `HeixiuEffect`, `PetActionPayload`
- Produces:
  - `class PetFSM`（优先级仲裁、摸头/连戳/拖拽重力摆动与回弹/靠边 `peek_edge`/红点逗猫/人形态空间门短距换位、`computeTargetFps(idleSec, isHidden): 60 | 24 | 0`、`projectScreenHitbox(...)`）
  - Stage 0 浏览器预览模式（当非 Tauri 环境打开 `http://localhost:5173` 时，提供底部悬浮小调试条可切换 `猫 / 黑发VRM / 白发VRM`、测试姿势与动作、显示当前面数与渲染 FPS）。

- [ ] **Step 1: 编写失败测试 `tests/petFSM.test.ts`**
  验证：
  1. 优先级仲裁：拖拽中（`dragging`）不被自主巡逻或外部动作覆盖；摸头触发 `happy_squint` + 耳抖；连续快速点击 `>= 4` 次触发炸毛/受惊反应；红点模式开启后猫进入追逐状态；
  2. 动态降帧与恢复夹紧：`idleSec < 10` 返回 `60`，`idleSec >= 10` 返回 `24`，`isHidden === true` 返回 `0`；从隐藏态恢复传入 `dt = 2.0s` 时内部更新步长被夹紧至 `<= 0.1s`；
  3. 靠边检测：猫形态推至屏幕左右边缘触发 `peek_edge`，人形态不触发 `peek_edge` 并用空间门归位。

- [ ] **Step 2: 运行测试确认失败**
  Run: `pnpm.cmd exec vitest run tests/petFSM.test.ts`
  Expected: FAIL。

- [ ] **Step 3: 实现 `src/scene/petFSM.ts`、`src/bridge/tauriBridge.ts`、`src/main.ts` 与 `index.html`**
  在 `tauriBridge.ts` 自动检测 `window.__TAURI_INTERNALS__`，在普通浏览器下优雅降级为本地内存配置与控制台事件日志，使 Stage 0 可直接通过 `pnpm.cmd run dev` 在浏览器 360° 实测三渲二效果与双形态切换。

- [ ] **Step 4: 运行全部前端单测 + 生产构建，并在本地浏览器完成 Stage 0 实机视觉验收**
  Run: `pnpm.cmd exec vitest run && pnpm.cmd run build`
  启动 `pnpm.cmd run dev`，用浏览器打开预览页逐一检查：猫模型三渲二轮廓与面孔朝向、黑发/白发 VRM 光照与 `alphaMode=MASK` 发色切换、旋转视角、Blink 与 A 口型及空间门切换效果（若发现猫面部贴片角度或缩放比需微调，在此步调妥后提交）。

- [ ] **Step 5: Commit**
  ```bash
  git add src/scene/petFSM.ts src/bridge/tauriBridge.ts src/main.ts index.html tests/petFSM.test.ts
  git commit -m "feat: implement PetFSM, dynamic FPS throttling, and Stage 0 browser preview"
  ```

---

### Task 9: Rust 工具链确认、Tauri v2 透明窗口壳与 SQLite 设置持久化

**Prerequisite Gate:**
- 若本机尚未安装 Rust (`cargo --version` 不存在)，需先通过 `winget install Rustlang.Rustup`（或官网 `rustup-init.exe`）安装 `stable-x86_64-pc-windows-msvc` 工具链并重开终端确认 `cargo --version` 与 `rustc --version` 可用（本机已确认存在 Visual Studio 18 C++ 环境与 WebView2 `158.x`）。

**Files:**
- Create: `src-tauri/Cargo.toml`, `src-tauri/build.rs`, `src-tauri/tauri.conf.json`, `src-tauri/capabilities/default.json`
- Create: `src-tauri/src/storage.rs`, `src-tauri/src/main.rs`

**Interfaces:**
- Produces in `src-tauri/src/storage.rs`:
  - `pub struct AppSettings { pub form_mode: String, pub humanoid_variant: String, pub auto_return_delay_sec: u32, pub fullscreen_mode: String, pub pet_scale: f32 }`
  - `pub struct SettingsStore`（`open(path)`、`load_settings()`、`save_settings(&AppSettings)`）
- Produces Tauri commands:
  - `cmd_get_settings` -> `AppSettings`
  - `cmd_save_settings(settings: AppSettings)` -> `Result<(), String>`
  - `cmd_set_form(form_mode: String, humanoid_variant: String)` -> `Result<AppSettings, String>`（更新 SQLite 并推送 `evt_form_changed`）

- [ ] **Step 1: 初始化 Tauri v2 配置与 `storage.rs` 失败测试**
  创建 `src-tauri/Cargo.toml`（引入 `tauri` v2 含 `tray-icon`、`tauri-plugin-global-shortcut`、`rusqlite` 含 `bundled`、`serde`、`serde_json`、`windows` crate）、`tauri.conf.json`（`transparent: true`, `decorations: false`, `alwaysOnTop: true`, `skipTaskbar: true`, `shadow: false`）与 `capabilities/default.json`。在 `storage.rs` 编写 `#[cfg(test)]` 单元测试：验证首次打开空库返回默认 `form_mode == "auto"`、`humanoid_variant == "black"`、`auto_return_delay_sec == 45`，保存后重新打开读取一致。

- [ ] **Step 2: 运行 `cargo test` 确认测试先失败（未实现方法）**
  Run: `cargo test --manifest-path src-tauri/Cargo.toml storage::tests`
  Expected: FAIL（编译失败，方法尚未实现）。

- [ ] **Step 3: 实现 `src-tauri/src/storage.rs` 与最小 `src-tauri/src/main.rs`**
  实现 SQLite `settings` 表读写与 `cmd_get_settings` / `cmd_save_settings` 注册。

- [ ] **Step 4: 运行 `cargo test` 验证通过**
  Run: `cargo test --manifest-path src-tauri/Cargo.toml storage::tests`
  Expected: PASS。

- [ ] **Step 5: Commit**
  ```bash
  git add src-tauri/Cargo.toml src-tauri/build.rs src-tauri/tauri.conf.json src-tauri/capabilities/ src-tauri/src/storage.rs src-tauri/src/main.rs
  git commit -m "feat(tauri): initialize transparent desktop shell and SQLite settings storage"
  ```

---

### Task 10: Windows DPI 穿透防抖、全屏检测、老板键、音量滚轮与系统托盘

**Files:**
- Create: `src-tauri/src/win_platform.rs`, `src-tauri/src/tray.rs`
- Modify: `src-tauri/src/main.rs`

**Interfaces:**
- Produces in `src-tauri/src/win_platform.rs`:
  - `pub struct HitboxRect { pub id: String, pub x: f64, pub y: f64, pub w: f64, pub h: f64 }`
  - `pub fn physical_to_logical(px: i32, py: i32, scale_factor: f64) -> (f64, f64)`
  - `pub fn hit_test_logical(lx: f64, ly: f64, boxes: &[HitboxRect]) -> bool`
  - `pub struct IgnoreCursorDebouncer`（`next_action(&mut self, inside: bool) -> Option<bool>`：仅布尔翻转时返回 `Some(!inside)`）
  - `start_platform_loop(...)`（`30Hz` 轮询 `GetCursorPos` + DPI 换算防抖穿透 + 前台全屏检测 + `evt_cursor_global` / `evt_system_state` 推送）
  - Tauri commands：`cmd_update_hitboxes(boxes: Vec<HitboxRect>)`, `cmd_adjust_system_volume(delta_steps: i32)`
- Produces in `src-tauri/src/tray.rs`:
  - 系统托盘菜单（智能联动 / 切换为小猫 / 切换为黑发 / 切换为白发 / 打开设置 / 老板键隐身 / 退出），发射 `evt_form_changed` 或状态切换事件。

- [ ] **Step 1: 在 `win_platform.rs` 编写纯函数单元测试**
  测试：
  1. `physical_to_logical(150, 300, 1.5)` 返回 `(100.0, 200.0)`；`1.25` 倍缩放时 `(125, 250)` 返回 `(100.0, 200.0)`；
  2. `hit_test_logical` 精确命中边界内点、排除边界外点；
  3. `IgnoreCursorDebouncer` 连续传入 `[false, false, true, true, false]` 时仅在第 3 次返回 `Some(false)` 与第 5 次返回 `Some(true)`，同态连传返回 `None`。

- [ ] **Step 2: 运行 `cargo test` 确认失败**
  Run: `cargo test --manifest-path src-tauri/Cargo.toml win_platform::tests`
  Expected: FAIL。

- [ ] **Step 3: 实现 `win_platform.rs`、`tray.rs` 并接入 `main.rs`**
  实现 Win32 `GetCursorPos`、主屏/窗口 `scale_factor` 对齐、全屏前景窗口检测（排除桌宠自身窗口句柄与桌面壳 `Progman`/`WorkerW`）、Windows 音量端点步进调节、`Alt+H` 全局老板键切换隐藏与恢复（附带播放空间门触发钩子），以及系统托盘右键菜单。所有潜在进程调用（若存在）显式设置 `creation_flags(0x08000000)`。

- [ ] **Step 4: 运行 Rust 全部单元测试与构建检查**
  Run: `cargo test --manifest-path src-tauri/Cargo.toml && cargo check --manifest-path src-tauri/Cargo.toml`
  Expected: 全部测试 PASS，无编译错误。

- [ ] **Step 5: Commit**
  ```bash
  git add src-tauri/src/win_platform.rs src-tauri/src/tray.rs src-tauri/src/main.rs
  git commit -m "feat(win32): implement DPI-aware click-through debounce, fullscreen check, boss key, and tray"
  ```

---

### Task 11: 前后端联调、`SettingsModal` UI 与 Stage 1 (M1) 全量 DoD 验收

**Files:**
- Create: `src/ui/SettingsModal.tsx`
- Modify: `src/bridge/tauriBridge.ts`, `src/main.ts`

**Interfaces:**
- Consumes: `cmd_get_settings`, `cmd_save_settings`, `cmd_set_form`, `cmd_update_hitboxes`, `cmd_adjust_system_volume`, `evt_cursor_global`, `evt_system_state`, `evt_form_changed`
- Produces: 完整桌面端 UI 设置气泡、屏幕投影 Hitbox 自动节流上报、`Alt+H` 老板键与托盘切形态闭环。

- [ ] **Step 1: 实现 `src/ui/SettingsModal.tsx` 并联调 `tauriBridge.ts` / `main.ts`**
  1. `SettingsModal` 提供形态模式切换（`智能联动` / `仅猫形态` / `仅长大小黑`）、发色选择（`黑发` / `白发`）、自动回变猫冷却时间（`15s` / `45s` / `120s`）、全屏策略（`hide` / `corner_mini` / `keep`）与整体缩放滑块；
  2. `main.ts` 在宠物位置/气泡显隐/形态变化时把世界包围盒投影为逻辑像素矩形上报 `cmd_update_hitboxes`；
  3. 仅在打开设置弹窗时把弹窗 DOM 矩形一并上报至 `hitboxes`，确保鼠标可点击设置控件而周围区域依然点穿。

- [ ] **Step 2: 运行全量自动测试与桌面构建**
  Run: `pnpm.cmd exec vitest run && pnpm.cmd exec tsc --noEmit && pnpm.cmd run build && cargo test --manifest-path src-tauri/Cargo.toml`
  Expected: 前端单测、TS 类型检查、Vite 打包、Rust 单测全部 PASS。

- [ ] **Step 3: 运行 `pnpm.cmd exec tauri dev` 并执行 M1 DoD 手动真机验收清单**
  在 Windows 实机验证：
  - [ ] `125%` / `150%` 系统缩放下鼠标移入小黑身体与设置气泡 100% 响应，移出轮廓 1px 外立即点穿操作底层窗口；
  - [ ] 托盘与设置切形态（猫 ↔ 黑发 VRM ↔ 白发 VRM）空间门过渡正常，切回猫后显存释放回落；
  - [ ] 猫形态 7 项物理交互（盯鼠标、摸头眯眼、连戳炸毛、拎起倾斜与任务栏回弹、侧边扒框偷看、红点逗猫、滚轮调音量）及人形态站/坐/眨眼/追鼠标/传送门换位全部正常；
  - [ ] `Alt+H` 老板键一键钻门隐身与恢复正常；全屏视频/游戏下按设置隐藏或缩角并暂停渲染（GPU 0%）；
  - [ ] 猫形态连续挂机 30 分钟观测 Task Manager / WebView2 进程树内存稳定在 `120MB ~ 220MB` 以内，空闲 `10s` 后降至 `24 FPS`。

- [ ] **Step 4: Commit**
  ```bash
  git add src/ui/SettingsModal.tsx src/bridge/tauriBridge.ts src/main.ts
  git commit -m "feat: integrate SettingsModal, DPI hitbox sync, and complete M1 milestone"
  ```
