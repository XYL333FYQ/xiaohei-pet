# Project Xiaohei (罗小黑灵宠桌宠)

一个运行于 **Windows 10/11** 的轻量级 3D 三渲二桌面宠物项目：以 **Tauri v2 (Rust)** 为透明鼠标穿透底座，**Three.js** 驱动三渲二模型与双层骨骼动作系统，并结合 **DeepSeek Flash（快脑） + 独立 Crush CLI（慢脑）** 实现陪聊、表情动作编排、系统感知与授权目录轻办公。

---

## 目录分类说明

```text
xiaohei-pet/
├─ README.md                                        # 本说明与现有资产盘点
├─ SPEC.md                                          # 唯一事实来源：工程执行规格书（原 ai_spec_md.md）
├─ docs/
│  ├─ 技术路线与避坑手册.md                          # 零基础开发路线与选型说明（原 code_artifact (1).md）
│  └─ references/
│     └─ 罗小黑猫形态三维动画参考图.png               # 猫形态三视图、拓扑、骨骼层级与动作参考
└─ assets/
   └─ models/
      ├─ cat-glb/                                   # 猫形态原始模型资产（glTF 2.0 / .glb）
      │  ├─ xiaohei-cat-static-meshy.glb            # 原名：meshy-model-2026-11-26T00-58-32-162Z.glb
      │  └─ xiaohei-cat-walk-rigged-meshy.glb       # 原名：meshy-Animation_dog_walk_withSkin-2026-11-26T00-58-40-753Z.glb
      └─ humanoid-vrm/                              # 长大人形态模型资产（VRM 0.x）
         ├─ 白发小黑.vrm
         └─ 黑发小黑.vrm
```

> 注：以上 `assets/` 为**原始素材归档目录**。后续进入代码开发阶段（M1）时，经过筛选/压缩/优化并直接打入前端运行时的猫形态模型将按 `SPEC.md` 约定放到 `public/models/xiaohei.glb`，避免把未经压缩的原始模型与未启用的大体积文件直接打包进最终 `.exe`。

---

## 现有 3D 模型资产体检

| 文件 | 形态 / 格式 | 体积 | 网格面数 | 骨骼与动画 | 备注与适配观察 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `assets/models/cat-glb/xiaohei-cat-static-meshy.glb` | 猫形态 `.glb` | 1.11 MB | 10,955 顶点 / 18,308 三角面 | 0 骨骼 / 0 动画 | Meshy 导出的静态模型（WebP 贴图），体积轻，适合做对照备份 |
| `assets/models/cat-glb/xiaohei-cat-walk-rigged-meshy.glb` | 猫形态 `.glb` | 17.6 MB | 10,987 顶点 / 18,308 三角面 | **40 根骨骼** + `Walking` 动画（120 通道） | 含四肢、`spine`、`neck`、`head`、`ear.L/R`、`tail1~4`；体积较大是因为贴图改成了未压缩 PNG，后续转三渲二纯色时可大幅瘦身 |
| `assets/models/humanoid-vrm/白发小黑.vrm` | 长大人形 `VRM 0.x` | 9.97 MB | 188,451 顶点 / 96,529 三角面 | **113 根骨骼** / 0 内置动画 / **17 个表情 BlendShape** | 含人型肢体、猫耳（`耳朵.L/R`）、尾巴（`wb` 链）及眨眼/喜怒哀乐/口型混合形状（作者：`咚咚猜不懂`） |
| `assets/models/humanoid-vrm/黑发小黑.vrm` | 长大人形 `VRM 0.x` | 9.95 MB | 188,451 顶点 / 96,529 三角面 | **113 根骨骼** / 0 内置动画 / **17 个表情 BlendShape** | 与白发版同骨架同面数，黑发变体 |

---

## 下一步待确认路线

1. **形态范围确认**：目前 `SPEC.md` 仅按**猫形态 `.glb`**设计（M1~M3）；如果还希望把 `humanoid-vrm/` 里的**黑发/白发长大小黑**作为“变身/双形态切换”或独立形态接进桌宠（需引入 `@pixiv/three-vrm` 与人型姿态控制），需要在 M1 前补充进 `SPEC.md`。
2. **猫模型体检与瘦身（Stage 0 收尾）**：建议先用 Three.js 预览页面或 Blender 检查 `xiaohei-cat-walk-rigged-meshy.glb` 的外观还原度与骨骼朝向，并把 17.6 MB 的 PNG 贴图压回 WebP/精简纯色材质，产出一个 1~3 MB 的干净版本放到 `public/models/xiaohei.glb`，再按 `SPEC.md` 正式启动 **阶段 1（M1）**。
