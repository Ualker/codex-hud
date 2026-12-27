# [中] HUD 切换快捷键以全局方式绑定

当前状态：已修复（按 tmux server 级按键表的实际能力限定作用范围）。tmux 的 prefix key table 仍然属于 server；当前 wrapper 默认 `CODEX_HUD_BIND_TOGGLE=auto`，仅在 `Prefix+H` 没有被占用时安装切换命令，保留已有用户绑定。`0` 禁用安装，`1` 显式允许覆盖。提示行反映本会话实际安装成功的快捷键；也可点击 `[view]` 或执行 `codex-hud --toggle-mode`。

2026-01-30 曾尝试 `bind-key -t "$SESSION_NAME"`，但 tmux 3.5a 的 `bind-key` 不支持该参数，因此没有采用 session 级绑定。2026-08-04 的默认值曾为 `0`；该历史值不代表当前行为。

`bin/codex-hud` 在 tmux 加载配置后执行 `install_toggle_binding`。`bin/lib/tmux-session.sh` 中的 `hud_binding` 检查整张 prefix 表中的 `H` 和 `N`，安装和卸载都按完整命令识别 HUD 自己的按键。`tests/integration/test-wrapper-toggle-binding.sh` 覆盖已有用户绑定、自动安装、显式强制或禁用及安装失败时的提示。


## 当前核验

2026-09-26 核验：tmux key table 固定为 server 级，但绑定仅对登记 @codex_hud_pane 的 session 路由输入，已有用户按键保持不变；卸载有其他 HUD 时保留共享绑定。回归：test-wrapper-toggle-binding、test-wrapper-toggle-runtime、test-uninstall-ownership-and-backup。
