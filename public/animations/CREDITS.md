# VRMA 动作素材清单与扩展说明

本目录存放 Project Xiaohei 3D 桌宠（`@pixiv/three-vrm-animation`）使用的开源 `.vrma` 动捕片段。
所有文件均已通过 `xiaohei-black.vrm` / `xiaohei-white.vrm`（VRM 0.x）骨骼重定向校验，运行时由 `src/scene/vrmaLoader.ts` 屏蔽自带表情与视线轨道，仅提取安全的人形骨骼轨迹。详细许可与归属见仓库根目录 [THIRD_PARTY_LICENSES.md](../../THIRD_PARTY_LICENSES.md)。

## 内置动作清单（12 项）

| 动作 ID | 文件名 | 时长 | 循环 | 用途 | 开源协议 | 来源仓库 / 出处 |
| :--- | :--- | ---: | :--- | :--- | :--- | :--- |
| `idle` | `idle.vrma` | 6.00s | 循环 | 自然待机呼吸 | BSD-2-Clause | [StarCried/starlite-dsh](https://github.com/StarCried/starlite-dsh/blob/main/apps/desktop/src-tauri/assets/default-idle.vrma) |
| `walk` | `walk.vrma` | 0.77s | 循环 | 自然行走步态（步频同步原生位移） | CC0 1.0 | [SanHsien/voxavatar](https://github.com/SanHsien/voxavatar/blob/main/public/assets/animations/walk.vrma)（原 Josie / sashii retarget） |
| `greet` | `greet.vrma` | 3.93s | 单次 | 挥手打招呼 / 再见 | MIT | [tk256ailab/vrm-viewer](https://github.com/tk256ailab/vrm-viewer/blob/main/VRMA/Goodbye.vrma) |
| `thinking` | `thinking.vrma` | 3.93s | 循环 | 收到 `evt_chat_ack` 后的持续托腮思考态 | MIT | [tk256ailab/vrm-viewer](https://github.com/tk256ailab/vrm-viewer/blob/main/VRMA/Thinking.vrma) |
| `relax` | `relax.vrma` | 3.93s | 单次 | 伸懒腰 / 放松舒展（对应 `stretch`） | MIT | [tk256ailab/vrm-viewer](https://github.com/tk256ailab/vrm-viewer/blob/main/VRMA/Relax.vrma) |
| `sleepy` | `sleepy.vrma` | 3.93s | 循环 | 困倦打盹（对应 `sleep`） | MIT | [tk256ailab/vrm-viewer](https://github.com/tk256ailab/vrm-viewer/blob/main/VRMA/Sleepy.vrma) |
| `look_around` | `look_around.vrma` | 3.93s | 单次 | 好奇四处张望 | MIT | [tk256ailab/vrm-viewer](https://github.com/tk256ailab/vrm-viewer/blob/main/VRMA/LookAround.vrma) |
| `dance_step` | `dance_step.vrma` | 2.27s | 循环 | 节奏踏步律动舞 | CC0 1.0 | [SanHsien/voxavatar](https://github.com/SanHsien/voxavatar/blob/main/public/assets/animations/exercise-step.vrma)（へすい / rerofumi） |
| `dance_groove` | `dance_groove.vrma` | 19.97s | 循环 | 连续舞台摆姿律动舞 | CC0 1.0 | [SanHsien/voxavatar](https://github.com/SanHsien/voxavatar/blob/main/public/assets/animations/pose-motion.vrma)（へすい / rerofumi） |
| `dance_cheer` | `dance_cheer.vrma` | 21.50s | 单次 | 开心欢呼跃动舞 | CC0 1.0 | [SanHsien/voxavatar](https://github.com/SanHsien/voxavatar/blob/main/public/assets/animations/success-cheer.vrma)（へすい / rerofumi） |
| `clap` | `clap.vrma` | 3.93s | 循环 | 律动拍手鼓掌 | MIT | [tk256ailab/vrm-viewer](https://github.com/tk256ailab/vrm-viewer/blob/main/VRMA/Clapping.vrma) |
| `happy_jump` | `happy_jump.vrma` | 3.93s | 单次 | 开心欢呼小跳 | MIT | [tk256ailab/vrm-viewer](https://github.com/tk256ailab/vrm-viewer/blob/main/VRMA/Jump.vrma) |

## 用户热插拔自定义 `.vrma` 动作（无需修改源码）

1. 在聊天窗口打开「设置 → 桌面 → 动作库」，点击「打开动作文件夹」（位于用户应用数据目录 `app_data_dir/animations/`）。
2. 将转换好的 glTF 二进制 `.vrma` 文件（单文件不超过 10 MB）放入该文件夹。
3. 可选在该目录新建 `manifest.json` 为动作指定展示名、AI 导演描述与循环选项：

```json
{
  "clips": [
    {
      "file": "moonwalk.vrma",
      "id": "moonwalk",
      "label": "太空步",
      "description": "滑步后退的酷炫舞台动作",
      "loop": false
    }
  ]
}
```

4. 点击设置面板中的「重新扫描」，即可无需重启立刻在动作库试播，并自动同步给 AI 导演（无需手动修改 `cloud.rs` 或前端注册表源码）。
