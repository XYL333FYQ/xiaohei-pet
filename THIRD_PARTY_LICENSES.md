# 第三方组件与开源资产许可清单（Third-Party Attributions）

本项目遵循原作者与上游开源项目许可要求，归档所有内置第三方组件与数字资产的来源、作者与使用边界。

---

## 1. 内置 VRMA 动作资产（`public/animations/`）

| 动作 ID | 文件名 | 协议类型 | 上游作者 / 来源仓库 |
| :--- | :--- | :--- | :--- |
| `idle` | `idle.vrma` | BSD-2-Clause | StarCried (`StarCried/starlite-dsh`) |
| `greet`, `thinking`, `relax`, `sleepy`, `look_around`, `clap`, `happy_jump` | 对应 `.vrma` | MIT | tk256ailab (`tk256ailab/vrm-viewer`) |
| `walk`, `dance_step`, `dance_groove`, `dance_cheer` | 对应 `.vrma` | CC0 1.0 | SanHsien / へすい / rerofumi (`SanHsien/voxavatar`) |

### BSD-2-Clause 授权摘要（适用于 `idle.vrma`）
- 版权归属：`StarCried/starlite-dsh` 贡献者。
- 允许以源码或二进制形式再分发与使用（无论是否修改），须保留上述版权声明、许可条件及免责声明。
- 本软件按“现状”提供，不作任何明示或暗示的适销性或特定用途适用性担保；作者不对任何直接或间接损害承担责任。

### MIT 授权摘要（适用于 `tk256ailab/vrm-viewer` 7 项动作）
- 版权归属：`tk256ailab` 及其贡献者。
- 授予免费使用、复制、修改、合并、发布、分发、再许可及销售副本的权利，须在副本中保留版权声明与本许可声明。
- 资产按“现状”提供，不附带任何明示或暗示担保。

### CC0 1.0 公共领域奉献（适用于 `SanHsien/voxavatar` 4 项动作）
- 作者已通过 CC0 1.0 放弃全球范围内的著作权及相关邻接权利。

---

## 2. 3D 模型资产（`public/models/` & `assets/models/`）

1. **人形 VRM 模型**（`xiaohei-black.vrm`、`xiaohei-white.vrm` 及原始文件）
   - 原作者：**咚咚猜不懂**
   - 原始内嵌元数据声明：`licenseName: Redistribution_Prohibited` / `allowedUserName: OnlyAuthor` / `commercialUssageName: Disallow`。
   - **当前使用边界**：本项目维护者已获原作者授权将上述模型随本项目代码与安装包分发（非商业用途），禁止第三方脱离本项目二次提取或用于任何商业用途。
2. **地面座椅模型**（`public/models/xiaohei-chair.glb`）
   - 本项目自制低模 Blender 资产，随项目工程内部使用。

---

## 3. 办公引擎边车（`src-tauri/binaries/`）

- **Charmbracelet Crush (`v0.102.0`)**
  - 来源：`charmbracelet/crush`
  - 许可：**FSL-1.1-MIT**（完整原文见安装包附带的 `src-tauri/binaries/Crush-LICENSE.md`）。
  - 仅可用于非竞品用途（个人学习、内部使用、非商业教育/研究），禁止以商业竞争产品或服务形式提供相同/实质相似能力。
