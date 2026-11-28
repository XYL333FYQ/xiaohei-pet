# Project Xiaohei

Windows 人形桌宠。小黑会在桌面底部走动，攀上普通窗口。失去支撑时会掉下来再起身。默认黑发，可在设置或托盘切换白发。

- **桌宠**。轻点挥手，右键打开快捷菜单，可以坐下休息或起身、进入专注、管理陪看、换发色、打开聊天或办公。选择坐下时，小黑坐在当前窗沿，或在桌面底部召唤椅子。Shift 加滚轮调音量。拖放后由重力接管，`Alt+H` 隐藏或恢复。
- **聊天**。配置 DeepSeek API Key 后可流式对话和编排动作。每轮可以选择深思，思考内容仅在当轮显示。用 `Alt+X` 引用剪贴板，`Alt+A` 框选截图。两者先进入草稿。在设置中选择陪看的窗口、应用或前台范围。收起聊天后陪看继续，可用托盘或 Ctrl+Alt+P 暂停。
- **办公**。选择工作目录后直接给 Crush 发任务。默认询问，可改为计划或完全信任。聊天和办公可共用模型配置，也可以单独设置。关闭办公窗口后当前任务继续。

首选快捷键被其他应用占用时，小黑会尝试对应的 `Ctrl+Alt` 组合。在聊天设置中查看或修改实际注册的快捷键、密钥和登录启动选项。

## Windows x64 安装包

```powershell
pnpm.cmd install --frozen-lockfile
pnpm.cmd run build:desktop
```

打包命令取得并验证固定版本的官方 Crush，输出包含 Crush 和授权声明的 NSIS 安装包。开发时可先运行 `pnpm.cmd run prepare:crush`。浏览器预览用 `pnpm.cmd run dev`，Tauri 开发用 `pnpm.cmd exec tauri dev`，两者任选一个，使用同一端口。

## 测试和资产

```powershell
pnpm.cmd test
pnpm.cmd run build
cargo test --locked --manifest-path src-tauri/Cargo.toml
cargo clippy --locked --manifest-path src-tauri/Cargo.toml -- -D warnings
cargo test --locked --manifest-path src-tauri/Cargo.toml office::sidecar_tests -- --ignored
```

最后一项使用已下载的真实 Crush 和本机模拟模型服务，避免任何账号或 API 消耗。原始 VRM 只读。用 `pnpm.cmd run optimize:models` 重新生成运行时模型。桌面行为、配置和阶段验收见 [SPEC.md](SPEC.md)。
