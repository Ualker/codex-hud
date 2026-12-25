<p align="center">
  <a href="./README.md"><img src="https://img.shields.io/badge/lang-English-blue.svg" alt="English"></a>
  <a href="./README.zh.md"><img src="https://img.shields.io/badge/lang-中文-red.svg" alt="中文"></a>
  <a href="./README.ja.md"><img src="https://img.shields.io/badge/lang-日本語-green.svg" alt="日本語"></a>
  <a href="./README.ko.md"><img src="https://img.shields.io/badge/lang-한국어-orange.svg" alt="한국어"></a>
</p>

# Codex HUD

[OpenAI Codex CLI](https://github.com/openai/codex) 的实时状态栏 HUD。轻量、零配置、在 tmux 中运行。

> 灵感来源于 Claude Code 的 [claude-hud](https://github.com/jarrodwatts/claude-hud)。

![Codex HUD — 单 Session 模式](./doc/fig/single.svg)


## 快速开始

### macOS/Linux（本仓库）

```bash
git clone --branch main https://github.com/Ualker/codex-hud.git
cd codex-hud
./bin/codex-hud-install

# 刷新 shell，然后直接输入：
codex
```

本仓库的 macOS/Linux 功能以 `main` 为维护分支；需要容器轮询兼容时使用 `74server`，该分支保留 `CHOKIDAR_USEPOLLING=1` 监听策略。Windows/WSL 属于上游的独立分支，不作为本 fork 的已验证安装入口。

已有 checkout：`codex-hud-upgrade` 更新当前跟踪分支；`codex-hud-sync` 只构建当前源码并刷新别名。安装/同步会保留 shell 配置的符号链接、文件权限与托管段后面的用户覆盖，重复执行不会累积空行。构建完成后，用 `codex-hud --reload --target 完整会话名` 重启指定 HUD；同目录全部 HUD 使用 `--reload --all`。保存的项目目录无法进入时，重载会指出路径并保留原 HUD。重启会检查 HUD Node 进程是否启动并保持存活，任何失败（含部分失败）均返回非零；主 Codex pane 保留。

安装和同步会在暂存目录内安装依赖、编译当前工作树，包含本地未提交的源码。升级后直接复用校验通过的产物，启动时会核对源码、配置、依赖清单与编译产物的内容。启动时自动重建会核对包清单和锁文件，两者与已安装依赖树一致才复用依赖。下载或编译失败会保留之前的依赖和渲染器。原构建已是最新时，即使离线同步失败，仍可新开或重载 HUD。Bash 接入沿用 Bash 实际读取的第一个登录配置，并保留原有启动顺序。安装器只写带标记的托管区，原有别名和跨行声明都保留在原处。另一个 checkout 接管该区域时，也会接管旧安装器留下的别名备份。

安装、同步、升级和自动构建共用一把构建锁。升级会核对当前提交、依赖目录和渲染器是否与已构建的版本一致。源码快进后的运行产物切换失败，升级会尝试恢复旧依赖和构建；恢复也失败时会保留暂存目录与备份，报告路径并打印带目标检查的恢复命令。先解决文件系统错误、恢复缺失目录，再运行 `codex-hud-sync`。

### 管理命令

首次安装后，以下命令自动加入 shell：

| 命令 | 说明 |
|------|------|
| `codex-hud-sync` | 重新构建并刷新当前 checkout 的别名 |
| `codex-hud-upgrade` | 隔离构建当前跟踪分支的更新，通过后再快进并刷新别名 |
| `codex-hud-uninstall` | 移除该 checkout 管理的别名，恢复原始别名，关闭它的 HUD pane |
| `codex-hud --doctor` | 检查依赖、构建和 alias，汇总当前 HUD 的诊断信息。`--json` 输出逐个 pane 的详情 |
| `codex-hud --doctor --strict [--json]` | 验收当前 tmux 服务器上的这份安装。发现异常或没有匹配的 HUD 时返回 1 |
| `codex-hud --doctor --watch [秒数]` | 约每 10 秒显示资源使用和查询增量。省略时持续观察，按 `Ctrl+C` 停止 |
| `codex-hud --kill` | 终止当前/唯一会话（`--all`：本目录全部会话） |
| `codex-hud --reload` | 必要时先重建，再重启当前/唯一会话的 HUD pane；支持 `--target` 明确指定 |
| `codex-hud --reload --all` | 同上，但重启当前目录所有会话的 HUD pane |
| `codex-hud --reload --all-dirs` | 在当前 tmux 服务中跨目录重载，限同一份安装、同一 Codex 数据范围 |
| `--dry-run` / `--outdated` | 配合 `--reload` 预览，或只选已确认与磁盘构建不一致的 HUD。可组合使用 |
| `codex-hud --toggle-mode` | 不切换焦点，切换单 Session/概览模式 |
| `codex-hud --cycle-details` | 不切换焦点，循环切换工具详情级别 |
| `codex-hud --list` | 列出各会话的工作目录、连接和 HUD 存活状态。运行内容与磁盘构建指纹不同的标为 `HUD: outdated`，当前目录最新会话标为 `(newest here)` |
| `codex-hud --hud-version` | 显示包版本和 checkout revision |

## 交互、恢复与诊断

新会话在分屏和连接成功后才启动 Codex。`--cloud exec`、`--env NAME exec` 等命令直接交给 CLI，保留输出和退出码。`--reload` 先确认当前 pane 的启动命令确实属于 HUD，重启后再核对新进程、主 pane、原会话绑定和采集状态。验证失败时请看 `codex-hud --doctor --json` 的 `diagnosticsStatus`、`diagnosticsAgeMs` 和 `runtime.binding`。

跨目录操作会沿用各 pane 原有的启动参数、工作目录、通知命令、标签和布局。用 `codex-hud --reload --all-dirs --dry-run` 预览，预览会列出目标窗格、运行与磁盘构建、标题隐私、窗口高度策略、通知开关、Node 路径及阻塞原因。它不会构建源码、替换窗格或打印通知脚本。真实重载会先构建有变化的源码。渲染器启动脚本也计入构建指纹。加 `--outdated` 可只重载确认内容有变化的 HUD。指纹相同、已退出或版本未知的实例都会跳过。相同内容重新编译不会触发过期提示。

重载前检查渲染器脚本和设置，并用实际启动的 Node 加载运行依赖。预检失败会保留原进程。缺少内部模块可用 `codex-hud-sync` 修复。旧版直接启动 Node 的命令不能跨目录原样重放。若目录和启动信息完整，可用 `codex-hud --reload --target SESSION_NAME` 单独更新。

如果只关掉 HUD 分屏，直接用 `codex` 重连原有的分离会话，或执行 `codex-hud --reload --target SESSION_NAME`。安装目录、数据范围、主窗格和原启动信息均可核实，且旧 HUD 没有被移到别处时，启动器会补回 HUD 分屏，保留原主窗格。

标题和工具摘要会遮盖常见认证头、URL 登录信息、敏感查询参数、命令行认证参数及 JSON 和变量赋值中的密钥。自动识别可能遗漏自定义格式。若需要共享终端，`CODEX_HUD_HIDE_TITLES=1` 可隐藏自动标题，`CODEX_HUD_TOOL_DETAILS=off` 可隐藏工具目标。手动标签仍会显示。显式要求隐藏标题时，若无法确认现有 HUD 已隐藏标题，连接会在展示画面前停止。先运行 `CODEX_HUD_HIDE_TITLES=1 codex-hud --reload --target SESSION_NAME`，再重新连接。旧会话缺少重建命令所需的信息时，无法通过重放旧命令来更改隐私设置，此时请用 `--new-session` 新建私密会话。

使用 `--remote-auth-token-env NAME` 时，请提供已导出、非空、单行的专用变量。新建会话通过 tmux 隐藏环境变量一次性交给主窗格中的 Codex。令牌不会写进窗格启动命令。此功能要求 tmux 支持隐藏环境变量。

Codex 后台服务自动更新时，已开的终端可以同时重连。HUD 根据每个前台进程的 PID、启动时间和原会话，核对新服务首次恢复的会话，再跟踪该终端后续的 `/new` 或 `/resume`。遇到两个连接同时恢复同一会话时，HUD 等待进一步的归属证据。启动时间推断可由后到的连接记录纠正。临时 `/side` 任务不会因交错执行而接管主会话。

启动参数可以按任意顺序放在 Codex 参数之前（支持 `--flag value` 与 `--flag=value` 两种写法，如 `codex-hud --new-session --label="接口调试"`；`--attach` 与 `--new-session` 不可同时使用）。

以下按键在 HUD pane 获得焦点时使用；主 pane 中仍可通过 `Prefix+H` 切换视图。快捷键会核对目标窗格和管理进程，旧窗格缺少登记信息时请先重载 HUD。

| 按键 | 操作 |
| --- | --- |
| `?` | 优先显示当前视图的常用快捷键。用 `j/k`、方向键、`Space`、`PgUp`/`PgDn` 翻页，`Esc`/`q` 关闭 |
| `i` | 查看目标与异常。单会话显示绑定来源、确认程度、上次检查时间、多窗格列表、compact 次数、TTFT、缓存命中率、Top 工具统计、计划进度及套餐/余额信息；用 `j/k`、方向键、`Space`、`PgUp`/`PgDn` 或滚轮翻页 |
| `r` | 修改当前 HUD 短标签；支持光标移动（`←`/`→`、`Home`/`End`、`Ctrl+A`/`E`）与删词（`Ctrl+W`/`Ctrl+K`/Option+Backspace），`Enter` 保存，`Esc` 取消，`Ctrl+U` 清空 |
| `a` | 在单会话视图打开活跃子代理列表，用 `j/k`、方向键、`Space`、`PgUp`/`PgDn` 或滚轮翻页，`Esc`/`q` 关闭 |
| `P` | 在单会话视图打开完整计划清单浮层，用 `j/k`、方向键、`Space`、`PgUp`/`PgDn` 或滚轮翻页，`Esc`/`q` 关闭 |
| `Esc` | 逐层退出编辑、面板、搜索、临时列表和筛选，最后返回 Codex 主 pane（`q` 也可直接关闭帮助/详情/子代理/计划浮层） |
| `Ctrl+T` | 切换单会话／overview |
| `t` / `d` | 循环工具详情／切换 HUD 完整详情 |
| `c` | 切换 `standard`／`coexist` 布局 |
| 单击、双击、`j` / `k`、方向键或滚轮 | 选择任意总览行（双击直接打开在线目标），包括仅从日志发现的会话；状态旁同步显示活跃子代理数，有告警时选中项也保持可见 |
| `Enter` | 打开选中会话的 Codex 主 pane 或 cmux 标签。目标已变或没有在线 HUD 时，停在原终端并提示原因。按 `i` 可查看会话 ID 和日志路径 |
| `/` | 搜索当前筛选范围内的标题、标签、项目名、会话 ID 或 tmux 地址。支持光标编辑与 `↑`/`↓`（`Ctrl+P`/`N`）切换预览结果；`Enter` 应用并选中高亮项，再按一次才跳转，`Ctrl+U` 清空输入 |
| `f` | 单会话打开其他在线会话的待处理列表。普通总览中筛选待审批、待回答、失败、中断或日志不可用的会话，包含只有日志的会话 |
| `u` / `m` | 只看未读 / 切换选中行的已读状态。未读列表中读完一项后自动选中下一项 |
| `n` / `N` | 在当前搜索和筛选范围内循环选择下一项 / 上一项待处理会话。按 `Enter` 才跳转 |
| `4` / `5` | 仅显示在线 HUD ／ 折叠安静会话。后者保留进行中、待处理、置顶和未读行 |
| `g` | 按项目分组或恢复状态排序，置顶行优先 |
| `1` / `2` / `3` / `0` | 运行中、等待审批或回答、已完成、全部。重复按当前状态键也可恢复全部 |
| `p` | 置顶或取消置顶选中的会话。`*` 表示置顶，`[me]` 表示当前会话 |

`+` 表示总览观察到其他会话有新完成的回合。单击该行、按 `i` 查看详情或成功进入目标后清除。仅滚动列表会保留标记。搜索会忽略隐藏的标题。搜索词只在当前进程有效。重载保留读状态，最多记住 128 个会话，7 天后过期。超限时优先保留手动标记和新完成的未读项，临时离开列表再出现的会话也适用。首次看到已完成的旧回合默认已读。关闭对应 tmux 会话时，这些记录随之清除。

单击 `[f] Other sessions` 或窄屏下的 `[f] 3` 也能打开临时列表。数字按线程去重，排除自身，只统计同一 tmux 服务、同一数据范围内近期发出提醒的在线 HUD。列表优先显示仍需处理的提醒，也会补上新发现的在线待处理会话。按 `f` 或 `Esc` 返回单会话，普通总览保留原来的筛选、搜索和选中项。提示会为当前任务让出空间，始终可以按 `f` 查看。

同一分组、同一优先级内，其他任务刷新时会尽量让选中行留在原位。新审批、置顶和筛选变化仍可改变位置。选中的目标消失后，需重新选中一行才能用 `Enter` 打开。

成功回合有明确耗时且没有待答或错误时，活动行会短暂显示 `✓ Completed in … · Idle`，8 秒后恢复空闲提示。空间足够时会预留工具耗时和计数的位置，减少数字变化造成的跳动。

视图、详情、工具信息、布局、短标签、筛选、分组和最近 32 个置顶会话按 tmux session 保存，重载 HUD 后继续使用。写入失败时会重试最新设置，仍失败会提示仅本次生效。标签写入成功后才显示 `Label saved`。显式环境设置发生变化时优先采用新设置。短标签可替代长提示词标题，并同步到 overview：

```bash
codex-hud --label "HUD review" --layout coexist --tmux-style blue-purple
codex-hud --label "HUD review" --reload --target SESSION_NAME
codex-hud --doctor --json
codex-hud --doctor --strict --json
codex-hud --doctor --watch 60
npm run bench
```

`--cd DIR` / `-C DIR` 同时决定 HUD 的项目、Git 状态和会话目录，Codex 原始参数中的相对路径含义保持不变。会话记录确认目录变化（包括进入托管 worktree）后，HUD 会刷新项目和 Git 数据，并更新重载时使用的目录。同一 tmux session 切到其他窗口后，控制命令仍能定位原 HUD。

HUD 参数放在 Codex 参数或控制命令前。`standard` 保留常规布局；`coexist` 适合与 Codex 原生底栏共存，优先显示任务、子代理与告警，平静时的 Context 放进完整详情，高占用时仍显示。常驻权限标识改用信息强调色，与黄色即时告警区分。深色终端可用 `--tmux-style blue-purple`，浅色终端可用 `--tmux-style blue-purple-light`。两者同时调整 HUD 和当前 tmux 会话的强调色，黄色仍表示告警，红色仍表示错误。`--tmux-style default` 恢复默认配色和局部 tmux 样式。`CODEX_HUD_THEME=blue-purple` 可单独设置 HUD 配色，优先于 tmux 样式；未设置样式变量的 shell 重载时，沿用该 session 的 tmux 配色。对应环境变量为 `CODEX_HUD_LABEL`、`CODEX_HUD_LAYOUT`、`CODEX_HUD_TMUX_STYLE`。

空间有限时优先显示审批、待答问题和耗尽的额度。任务结束后约 8 秒内保留本轮工具次数和仍在运行的子代理数。正在等待的脚本会标明 cell，和终端 session 分开。绑定未完成时按 `i` 可查看原因、主窗格、进程、连接编号和最近检查时间。

日常权限行使用 `Approval: ask · [workspace-write]` 等短标识，`d` 保留完整权限与环境清单。切换模式、详情、工具或布局后会短暂显示变更内容。重新聚焦 HUD 时，任务标题保留在首行，空间足够时显示快捷键。帮助使用实际安装的切换快捷键。固定为一行时，总览把选中项和简短告警放在同一行，帮助和诊断可逐条翻页。宽度达到 25 列时，标题栏为可点击的 `[view]` 和 `[?]` 预留空间。

任务标题使用加粗文字，项目与地址作为辅助信息；5／8／12 行布局都优先保留审批、失败和额度耗尽，环境清单与历史随后显示。`t` 只调整工具文本，`d` 展开历史与环境信息，`c` 切换常规／原生底栏共存布局，偏好只作用于当前 HUD。按 `r` 可直接修改当前 HUD 的标签：`Enter` 保存，`Esc` 取消，`Ctrl+U` 清空；空标签恢复任务标题。也可以使用上面的 `--label NAME --reload --target SESSION_NAME`，单独 `--label` 是启动参数。

紧凑详情将协议警告按类型汇总；`d` 展示类型名称及异常记录数量，完整详情也显示额度来源和每个有效窗口的观测时间。`--doctor --json` 提供绑定依据、CLI/Node 版本、读取位置／积压、采集器健康状态和偏好。即使没有 tmux 服务，诊断也会核验显式设置的 `CODEX_HOME` 和 `CODEX_SESSIONS_PATH`。

`--doctor` 发现环境错误时返回非零。普通 `--doctor --json` 成功输出报告时返回 0，错误列在 `errors` 数组中。重载后可用 `--doctor --strict --json` 验收，查看 `strict.checked` 和 `strict.issues`。验收只覆盖当前安装和 Codex 数据范围。等待首条消息的就绪会话可以通过，窗格缺失、诊断过期、进程归属冲突、旧构建或持续的 SQLite 故障会导致验收失败。

诊断约每 10 秒刷新一次，待处理状态改变时提前发布。汇总显示 CPU 占用最高的窗格、RSS、积压、探测耗时分布、历史复查、缓存命中、SQLite 失败阶段和 Worker 启停次数。Linux 在权限允许时还会显示 PSS。`--watch` 只比较同一窗格、同一进程的新样本。[运行与恢复说明](./docs/RUNTIME.md)列出了各指标的时间窗口及混合版本的统计方式。

额度采集结合最近活跃的状态索引和现有绑定，因此很早创建、今天仍在写入的会话也会参与比较。会话报告额度池 `limit_id` 后，HUD 从使用同一额度池的会话中取最新读数。共享缓存和预测基线均按池保存，同一窗口积累两次有效观测后可开始预测。扫描完成且未发现额度时，多个 HUD 最多复用一分钟，读取失败的文件仍可立即重试。额度通知按数据范围、额度窗口和通知命令在多个 HUD 进程之间去重；没有重置时间的额度按天划分范围。首次观察仍只建立基线。通知执行失败会写入诊断日志，不会自动重复同一个已领取窗口。

自动重连及按目录执行的管理命令跟随已保存的当前工作目录和数据范围；旧会话没有目录记录时继续兼容启动名称。`--target` 可精确选择会话或 pane。

协议兼容、绑定依据、采集预算与故障恢复的开发细节见[运行与恢复说明](./docs/RUNTIME.md)。

## 为什么需要 Codex HUD？

**Q: Codex CLI 本身就能用，为什么还需要 HUD？**

因为没有它你就是在盲飞。Codex HUD 在终端底部提供一个持久的仪表盘：

- **分支、模型、权限** —— 一目了然，不用猜
- **Token 用量（含 cache）与 Context 剩余量** —— 快撞墙时提前知道
- **当前 turn、工具、计划与 subagent 状态** —— 看 Codex 实际在干什么
- **限流与采集健康告警** —— 区分“没有数据”和“数据已陈旧/解析异常”
- **权限、Sandbox、Fast、MCP 与 Codex skill** —— 高风险状态优先显示
- **Reasoning effort 级别** —— 当前思考深度一目了然

**Q: 我同时跑多个 Codex session，能一起监控吗？**

可以。点击 HUD 中的 `[view]` 按钮，或在主 pane 执行 `codex-hud --toggle-mode`；`Prefix+H`
也能在 Codex pane 里直接切换——只要这个键没被占用，wrapper 就会安装它
（`CODEX_HUD_BIND_TOGGLE=0` 跳过，`1` 强制），提示行会显示当前会话实际拥有的那一种。
HUD 自己接收鼠标事件；滚轮在概览中选择会话、在帮助页中翻页，不改变显示模式，也不会进入 tmux copy-mode 让画面冻结。概览列出最近
30 分钟内有活动的会话和仍然在线的 HUD。置顶会话排在前面，组内优先显示等待审批和有待回答问题的会话。阶段相同时，先看最近活动时间，再看 Context 剩余量。概览用 `[me]` 标出当前 HUD 绑定的
session。方向键和滚轮按连续会话顺序移动。自身会话滚出窗口时，只要能同时容纳两行，就会固定显示在列表底部。各 HUD 在自己主 pane 上
确认到的状态——等待审批、被 stream error 打断的回合、Codex 已退出——会随其发布的绑定
一起传播，所以任何一块面板上都显示 `Approval`/`Interrupted`/`Exited`，而不是陈旧的
`Thinking` 或 `Idle`；已退出的 session 排在空闲的之后。确认到的 `/clear` 或 `/new` 新会话
也同样传播：该行显示 `Ready`，并撤下上一任务的标题、Context 和活动状态。同一线程在多个 HUD 打开时，审批和中断状态会合并。在自己的 HUD 上进入这一行会回到自己的 pane，从其他 HUD 进入时优先打开需要处理的 pane。在线行默认显示可用于 `--target` 的窗格编号，如 `%11`。按 `d` 可展开 tmux 会话名。只有日志的行标为 `log`，ID 前缀重复时显示能区分会话的片段。可用 `i` 查看完整 ID，按回车会提示没有在线目标。
概览只在模型不同时显示模型列。标题取第一条实质请求，跳过单独的“你好”等问候。手动标签优先显示，搜索同时匹配标签和允许显示的原标题。长标题尽量保留首尾，方便区分同一项目的任务。单视图使用相同的标题。同一目录的多个会话在窄窗中共用一个项目名，给任务标题留出更多空间。
异步提问送达后，活动状态旁会出现 `1 to answer`（窄概览显示 `Q1`），也能用 `f` 筛出。在提问卡片上作答，或完整引用原题并在下方回复，都会扣掉对应的一项。引用的题目必须只匹配一条已送达的待答提问。安装了 Agent Fleet 时，HUD 也会读取它为当前会话记录核实的已回答、已取消或已被替代的提问，空闲时也会更新。取消发起提问的回合会清掉该回合的待答项。任务继续运行或完成时，仍可看到待回答的问题。帮助和诊断页中，Enter 不会打开背后选中的会话。

账号支出达到上限后，即使普通额度窗口已重置，HUD 仍会显示支出告警。最近一次读数已超过或等于五分钟时，告警旁会显示 `awaiting refresh`。

账号配额窗口列在 session 之后
——它是唯一对所有行同时成立的数字；只有用量高到构成告警时，它才会占用一行 session
列表。扫描在进入该模式时才发起，因此当前 HUD 绑定的 session 会立即列出，其余稍后
补齐。聚焦 HUD 后按 `t`，或在主 pane 执行 `codex-hud --cycle-details`，可循环切换工具详情（`targets` → `full` → `off`）。按 `d` 独立切换 HUD 简洁/完整详情。

![Codex HUD — 多 Session 概览](./doc/fig/overview.svg)

**Q: 需要手动配置 tmux 吗？**

不需要。Codex HUD 自动激活 tmux。只需输入 `codex`，HUD 就会出现。如果没装 tmux，安装程序也会搞定。

默认布局保留上下文余量、compact 次数、额度、当前活动，以及需要人工处理的审批/失败/中断状态。完整 token 明细、会话 ID、环境清单和历史工具记录由 `d` 展开，也可用 `CODEX_HUD_DETAILS=full` 设置初始模式。`Last call` 对应单次模型请求，`Total` 表示会话累计用量。仅有累计量时，HUD 暂不显示上下文余量，直到出现单次请求的用量。`t` 只改变工具命令详情，不影响其他信息。多个工具并发时显示完整运行数量，历史列表裁剪不会丢掉仍在运行的调用。

控制命令优先选择当前 tmux pane 所属会话；在 tmux 外仅自动选择当前目录的唯一候选，多个候选时列出列表并要求 `--target 完整会话名` 或 `--target %pane编号`。`--all` 只适用于 `--kill` / `--reload`，作用于当前目录。点击正文仅聚焦，不再切换视图；切换使用可见的 `[view]` 按钮或已有快捷键。

概览窄窗优先保留地址、状态和上下文数值，再分配标题、进度条等可选列。扫描失败保留上次成功结果并显示警告；无法读取的会话保留身份、标记 `Unknown`。失效或已关闭的 HUD pane 不再作为在线绑定。配额快照和燃速基线按真实 `CODEX_HOME` 与 sessions 目录隔离共享，升级后的首次读取会建立新基线。

## HUD 显示了什么？

默认使用终端前景色与青色强调，项目名加粗，标签弱化，默认收起已完成工具历史；黄色表示需要注意的权限、审批或容量状态，红色表示错误或容量危险。概览以留白对齐各列。按 `d` 可查看完整环境清单、Git 文件统计、token 拆分与会话标识；按 `t` 只改变工具详情。切换 `d` 后，标题行会短暂显示当前详情设置，即使两种模式当前显示的行相同也有反馈。单会话和概览标题统一将绝对路径缩成项目名或文件名，宽窗口适度增加标题空间，任务文字优先于运行时长和长分支。窄窗先缩减进度条及剩余 token 数，保留 Context 百分比和加粗的 compact 次数；标题为 `[view]` 按钮保留位置。

概览的紧凑地址列显示 `%11` 这样的完整 pane 标识，可直接用于 `--target`；完整详情保留会话名称。按 `i` 可查看完整目标、绑定状态、采集错误、日志积压与额度数据年龄；告警行也会提示该入口。

预览：[目标与诊断详情](./doc/fig/inspection.svg) · [浅色终端](./doc/fig/single-light.svg) · [60 列窄窗](./doc/fig/single-narrow.svg) · [概览选中行](./doc/fig/overview-narrow.svg) · [4 行概览与告警](./doc/fig/overview-compact.svg) · [浅色概览](./doc/fig/overview-light.svg) · [面板内改名](./doc/fig/label-edit.svg) · [窄屏分页帮助](./doc/fig/help-narrow.svg) · [5 行 coexist 容量告警](./doc/fig/coexist-pressure.svg)。预览来自实际渲染器，可用 `npm run docs:previews` 重新生成。

```text
my-project git:(main *)  gpt-5.6-sol high  fix the flaky e2e run  up 12m
[FULL ACCESS] · Fast: on
Ctx: ███████▁▁▁▁▁ 55% left (70.4K) · ↻3
● Thinking 42s · event 8s ago
● exec: npm test 1.4s · ✗ exec: rg pattern @other-repo exit 1
```

上下文进度条是"油量表"语义：实心格表示剩余量，与旁边的 `% left` 文字一致；颜色反映压力（青 → 黄 → 红）。`Last call` 是最近一次模型请求的 token 用量，一个用户回合可能包含多次模型请求，`Total` 是本 session 的累计消耗。标题取自会话的第一条实质请求。全部字形都来自一套在缺少半填充圆和浅色阴影的终端字体上验证过的安全集（◐ ░ ⏸ 在那里会变宽或高度不齐）：活动标记是每绘一帧跳一次的圆点，进度条底纹是低块，暂停的调用标 `▲`。

尚未绑定 Codex session 时，HUD 显示 `○ Waiting for a Codex session…`，而不是渲染一个可能被误认为故障的半截画面。

| 行 | 内容 |
|----|------|
| **标题** | 项目名、git 分支、模型 + effort，以及绑定的 Codex 会话已运行多久。首轮采集完成前模型显示为 `…`、不显示时长，因为此时两者都还不知道 |
| **安全与环境** | `[FULL ACCESS]`、审批、Sandbox 与 Fast 优先；MCP、skill、hook、AGENTS.md 与配置来源放在 `full` 详情中。审批与沙箱只来自当前会话日志或明确的 CLI 覆盖参数；没有证据就显示 `?` / `[ACCESS ?]`。完整的普通 argv、完整日志扫描和 Codex 退出都不能证明全局配置就是生效配置，项目、profile、系统策略仍可能覆盖它。新会话提示出现后，不复用上一会话的权限。 |
| **容量** | 默认显示 Context 剩余百分比/剩余 token 与 compact 次数；输入/cache/输出拆分和累计消耗在完整详情中显示；只要版面还有空行就显示限额窗口及其 reset 时刻——以剩余量表述（`5h 6% left`），与上方的 Context 仪表、下方 Codex 自己的底栏方向一致——使用率达到 70% 后转为高亮告警；reset 时刻已过的限额快照直接不显示，不再重放。使用同一额度池的会话共享限额，HUD 取同池会话中**确实报出了读数的**最新快照——窗口耗尽后 Codex 会写出不含任何窗口的快照，直接取最新的那份会让配额行在 100% 时反而消失。若快照没有任何窗口但信用额度为空，则显示 `credits: 0`；处于这种耗尽期时，扫描会继续向更旧的文件走，直到找到仍然写明 reset 时刻的读数，而不是数满固定文件数就停。找到的那份读数的窗口会被保留到耗尽快照本身上，因此配额行仍然给出「什么时候能继续干活」这一个数字：`5h 0% left · resets in 3h47m · credits: 0`——2026-08-31 实测，5h 窗口的 reset 时刻（Codex pane 自己写着 "try again at 9:18 PM"）此前会在整整 3h47m 里从 HUD 上消失。reset 距今不足一天时改为倒计时（`resets in 2h13m`）；窗口用掉一半之后——或者基线已有整整一天的读数，两者先到为准——两份带时间戳的读数即可算出该窗口的燃速，若按此速率会在其 reset 之前耗尽，则在行上标出并注明窗口（`→ 7d empty ~08/22`、`→ 5h empty in 40m`）。Codex 0.150 把单一 weekly 窗口换成了 5h primary、weekly 降为 secondary；追踪器按窗口长度各存一条基线，weekly 预测因此在换位后仍然成立——单序列追踪器会把每份 5h 快照误判为 weekly 的陈旧重放，从此静默停止学习。每个额度池用单独的状态文件共享燃速基线，各块 HUD 对同一额度池给出一致预测——此前两块面板曾相差约一天——`--reload` 也不再把基线清零重来 |
| **健康** | Git、会话日志、agent、项目扫描、配置、概览采集以及 HUD 自身显示的状态（自然语言描述），以及本版本无法识别的 Codex 响应/事件记录条数与类型名（`2 unrecognized Codex records: item_started`）。未知的**顶层**记录类型（Codex 几乎每次发版都会新增一种，0.153 是 `token_usage_record`）单独放在一条暗色备注里、写明类型名，是最先让位的行，不算告警；同一条备注在 tmux/ps/git 探测超过两秒时写 `probes slow · tmux 5.4s`，让"机器太忙导致面板陈旧"与"面板死了"区分开。尚未完成首轮的采集器保持沉默，只有跑过又停了才算告警。磁盘上的运行内容发生变化时，这里会出现一条暗色的 `HUD updated on disk · codex-hud --reload`——pane 里跑的永远是它启动那一刻的构建 |
| **活动** | Thinking/Running tool/Responding/Idle、工具耗时/结果、计划进度和活跃 subagent；空闲会话还会显示上一轮耗时。被 Codex 自己以错误结束的回合（`task_complete.error`：撞上用量限额、模型满载、流中途断开）显示为 `✗ Turn failed · usage limit · after 16m17s`——给出提供方的裁决和被浪费掉的时长，绝不当作完成：2026-08-31 实测，两个活跃会话 12 个回合里有 4 个以这种方式结束（其中一个跑了 35 分钟），此前每一个都显示为 `✓ Idle · waiting for you` 并按「跑完了」发了通知。所有被包装的 shell 命令统一显示为 `exec`——同一类活动只有一个名字，无论 Codex 发来的是单条命令还是一段跑多条的脚本（包装的非 shell 工具如 `web_search`、`update_plan` 仍显示各自的名字）。`@目录` 标记只出现在跑在会话目录之外的命令上；Codex 每次调用都携带 workdir，给会话 cwd 本身打标记说不出任何信息。命令非零退出会标记为 `✗` 并显示退出码——包括 Codex 把它放在一段自身执行成功的脚本里运行的情况。stream error 只画在 Codex TUI 上、不写入会话日志，被它打断的回合会永远停在 `Thinking`；静默数分钟后 HUD 会去主 pane 查错误横幅，只有确认存在才显示 `✗ Turn likely interrupted`。Codex 自身退出（quit、崩溃或拒绝信任提示）时，wrapper 会把 pane 交还给你的 shell，而磁盘上没有任何记录说明这件事；对安静的会话，HUD 会探测主 pane 进程树里是否还有活着的 Codex（Codex 以孙进程形态运行，tmux 自己的 pane 命令始终显示为 shell），没有则显示 `○ Codex exited · run codex to restart`，不再假装在等待一个没人会输入的回合。`/clear` 或 `/new` 后，HUD 根据当前 pane 对应进程和连接的成功会话创建记录切换；新会话 ID 或 rollout 尚未到达时也显示 `Session ready · no turns yet`，不依赖自定义状态栏是否包含 Context。生命周期记录每两秒增量检查，旧请求的迟到日志不能恢复上一任务；旧标题、Context/Token、工具、子代理、计划和时长一起清空，保留目录与账号配额。普通任务完成和 `Ctrl+L` 保留当前任务；缺少生命周期证据的旧版 CLI 继续使用保守的 `Context 100% left · Ready` 底栏回退检测 |
| **Session** | 工作目录、Session ID、CLI 版本；排在计划和工具历史之后，小 pane 优先保留动态信息。Session ID 在行宽允许时完整显示——`codex resume`、`fork`、`archive`、`delete` 接受的正是它；pane 更窄时才回退为缩写形式 |

自适应高度在需要更多内容时立即展开，受 `CODEX_HUD_HEIGHT_MAX` 和实际窗口空间限制。目标行数和布局稳定两分钟后才会收缩。临时帮助、详情页和改名不会改变高度。手动拖动的高度保留到内容需要的行数发生变化，终端缩放时仍会尽量保留。`CODEX_HUD_HEIGHT_FIT=0` 可关闭自动调整。布局更新会保留焦点，新建会话时默认选择 Codex 主 pane，沿用 tmux 服务的 `escape-time` 设置。

空间有限时优先显示当前任务、审批和待答问题。计划在工具返回成功或收到明确的计划事件后生效，更新失败会保留原计划并显示失败信息。已完成的计划在空闲和新回合中收进 `d` 完整详情。工具计数按当前回合统计，历史不全时 `≥` 表示下限。最近一次失败在本轮执行期间最多保留 60 秒。展开工具历史后，只有连续、同目标且同结果的调用才会合并。合计耗时只涵盖该组可见调用，多个工具并发时可能超过回合实际用时。

窄窗会为按钮、隐藏行数和输入光标预留空间，优先保留审批、待答问题数和退出码。完整详情按权限和环境项分行，空间足够时会列出 MCP、Skills 和 Hooks。四行总览会在宽度足够时合并额度和采集告警，为任务行留出空间。

工具活动默认仍只占一行。默认 `CODEX_HUD_TOOL_DETAILS=targets`：执行类工具只显示保护隐私的**命令头部**——程序名加一个已知子命令或脚本名（如 `npm test`、`sed && rg`），不含任何参数、路径或标志；文件类工具只显示脱敏后的目标。heredoc 正文是数据不是命令：`python3 <<PY` 显示为 `python3`，正文行既不会造出假命令头，也不会抢占后续真实命令的显示名额。`full` 才显示已脱敏、限长后的完整命令摘要，`off` 隐藏目标细节，仍保留运行数量与失败结果。原始 stdout/stderr 和原始工具参数不会被保留或显示。

Codex CLI 0.147 把所有工具收敛到单个 `exec` 工具，其参数是一段 JavaScript 程序而
非 JSON，命令的退出状态也只写在另一条独立记录里。HUD 同时读取这两处，因此命令、
工作目录、被改文件名、计划步骤和非零退出在新旧两种形态下都能还原。

HUD 会按终端单元格宽度处理中文、emoji、组合字符和 ANSI。首次打开时按终端高度的六分之一分配 5–12 行，窄窗可额外增加最多 3 行。自动调高时焦点可以留在主窗格。配置还没写完或调整失败时会重试。持续两分钟内容较少时，自动高度可收缩到标准布局 4 行、共存布局 2 行、总览 5 行。总览把 `+N hidden` 放在标题行，给会话行留出目标地址和剩余百分比。

显式设置 `CODEX_HUD_HEIGHT` 会覆盖手调和已存高度，默认固定，`CODEX_HUD_HEIGHT_AUTO=1` 可启用窄窗加高。未重新指定高度时，重连或 `--reload` 会优先保留手调高度，其次沿用已保存的固定高度。旧会话存过数字下限的，可用 `CODEX_HUD_HEIGHT_MIN=auto codex-hud --reload` 改回按布局收缩。

设置 `NO_COLOR=1` 或 `TERM=dumb` 可禁用颜色，`CODEX_HUD_ASCII=1` 可使用 ASCII 状态符号；`CODEX_HUD_ANIMATION=0` 固定活动图标，减少闪动，状态仍实时更新。

### Subagent 活动

展开模式为每个可见的直接子节点显示一行 icon-first 状态，例如 `◐ codex_cli_explore 2m14s ↳2`。名称取自 typed agent path 的最后一段；`↳N` 表示任意深度下可见的活跃后代数量。turn 完成或 abort 后会立即消失；只有仍有活跃后代时，直接子节点的聚合行才会继续保留。权威 rollout 或 metadata 跟踪失败会显示为 `✗ <name> tracking error`，并持续重试同一条 typed child path，直到恢复（重试间隔从 1s 退避到最多 10s）。

紧凑模式显示 `Agents: N`；`N` 统计 root 所拥有整棵树中的所有可见 agent 节点，而不只是展开模式中的直接子节点行。多 Session 概览会排除 typed subagent session，因为它们的活动已经归入所属 root session。

`CODEX_HUD_AGENT_INACTIVITY_TIMEOUT_MS` 控制 running turn 的不活跃窗口。默认值为 `900000` ms（15 分钟），只接受以毫秒表示的正 safe integer；空值、无效值、零、负数、小数或 unsafe integer 会在启动时直接报错。timeout 只隐藏陈旧的界面显示，不会中断 agent，也不能证明 agent 已卡死或 crash。`starting` 和 `tracking error` 不受该 timeout 影响。

## 使用方法

```bash
codex                        # 启动并自动显示 HUD
codex --model gpt-5          # 传递 Codex CLI 参数
codex "help me debug this"   # 带初始提示
cx                           # codex 的短别名
codex-resume                 # 恢复上次会话
```

不带 Codex CLI 参数运行 `codex` 时，会按创建时间从旧到新重连**当前目录中已断连**的
HUD tmux 会话。连续启动会依次复用这些会话，全部连接后才新建；已连接的会话和其他
目录的会话会被跳过。多个终端同时启动时会分别占用不同会话，并等待正在连接的会话
完成连接后再新建。启动失败或中断会释放占用；进程意外退出留下的占用也能自动恢复。
如果其他启动过程持续 30 秒仍未完成，会提示超时，不额外新建会话。

`codex-hud --attach` 遵循同样规则。需要强制新开会话时使用 `codex-hud --new-session`。
带提示词、`resume` 或其他 Codex CLI 参数时，默认仍新建以确保参数生效；显式设置
`CODEX_HUD_AUTO_ATTACH=1` 后，带参数也会优先复用断连会话。

安装会把 `codex` 指向本 wrapper，因此它必须区分哪些命令值得托管：提示词、交互式
参数、`resume`、`fork` 会启动带 HUD 的会话；不开启会话的 Codex 子命令——`exec`、
`login`、`mcp`、`completion`、`apply`、`doctor`、`update`、`queue`、
`migrate-rollouts`、`agents`、`--version` 等——就地执行并保留自己的 stdout，所以
`codex exec "…" | jq`、`codex queue "…"`、`codex completion zsh >> ~/.zshrc` 的
行为与不装 wrapper 时一致。`codex help` 是 Codex CLI 自己的帮助，
`codex-hud --help` 是本 wrapper 的帮助。

<details>
<summary>更多命令</summary>

```bash
codex-hud --kill             # 终止当前/唯一会话（--all：全部）
codex-hud --list             # 列出 HUD 会话及其保存的工作目录
codex-hud --attach           # 复用当前目录最旧的断连会话；没有则新建
codex-hud --new-session      # 强制新建会话
codex-hud --doctor           # 运行环境诊断（--self-check 的别名）
codex-hud --reload           # 重启当前/唯一会话的 HUD pane；支持 `--target` 明确指定
codex-hud --reload --all     # 重启当前目录所有会话的 HUD pane
codex-hud --reload --all-dirs --outdated --dry-run  # 预览当前安装下已确认过期的 HUD
codex-hud --toggle-mode      # 切换单 Session/概览模式
codex-hud --cycle-details    # 循环切换工具详情级别
codex-hud --hud-version      # 显示版本与 revision
```

</details>

## 配置

Codex `/goal` 的 `thread_goal_updated` 记录属于已知元数据，不会触发协议告警。
子代理跟踪按完整记录流式读取日志，支持超过 64 MiB 的历史；内存保护限制作用于单条记录。
采集失败时，健康行会在原因已知时显示简短说明。会话日志和子代理采集错误会记录到诊断日志，
运行 `codex-hud --doctor` 可查看；JSONL 读取错误包含文件和出错字节位置。
相同采集错误仅记录一次，原因变化或恢复后再次失败时重新记录。

通知命令的非零退出、启动错误和超时会写入 HUD 诊断日志，并保留最多 4 KiB 的脱敏 stderr。命令超过 10 秒时终止其进程组；HUD 退出时也会清理仍在执行的通知。

状态目录使用 `0700`，共享缓存、额度趋势和诊断文件使用 `0600`；旧缓存读取时会收紧权限，缓存读取拒绝符号链接。临时回退目录包含用户 ID。`CODEX_HUD_HIDE_TITLES=1` 适合不希望在总览与共享缓存中出现提示词标题的场景；它不删除已有 Codex 日志或其他未启用该选项的 HUD 缓存。

首次运行时，默认 Codex home 或 `sessions` 目录尚未创建不会使 HUD 退出，目录与首个日志出现后自动绑定；显式指定但无效的 `CODEX_HOME` / `CODEX_SESSIONS_PATH` 仍会报错，避免连接到错误账号。`codex -c ... exec ...`、`codex --profile ... completion ...` 等带前置全局选项的非交互命令直接透传，保留参数、管道输出与退出码。

### 环境变量

HUD 显示类变量在会话创建时从你的 shell 捕获，`codex-hud --reload` 会重新捕获。
运行中的 HUD 自己永远看不到之后的 `export`：tmux pane 继承的是 tmux server 的
环境而不是你 shell 的，所以 wrapper 会把所有被消费的变量烘焙进 pane 启动命令。

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `CODEX_HUD_POSITION` | `bottom` | HUD 面板位置（`top` / `bottom`） |
| `CODEX_HUD_HEIGHT` | 初始 `5–12` | 默认取终端高度的六分之一，也可显式指定固定行数 |
| `CODEX_HUD_MOUSE` | `1` | 为会话启用 tmux 鼠标模式；点击 `[view]` 切换视图，点击 `[?]` 打开帮助。滚轮选择概览会话，或翻阅帮助、诊断和子代理列表，不改变显示模式 |
| `CODEX_HUD_TOOL_DETAILS` | `targets` | 工具详情：`off` / `targets` / `full`，聚焦后按 `t` 切换 |
| `CODEX_HUD_DETAILS` | `compact` | HUD 信息量：`compact` / `full`，聚焦后按 `d` 切换 |

<details>
<summary>全部环境变量</summary>

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `CODEX_HUD_HEIGHT_AUTO` | 自适应高度：`1`；显式高度：`0` | 窄 pane 最多额外增加 3 行 |
| `CODEX_HUD_HEIGHT_MIN` | `auto` | 自适应下限随布局变化，也可指定行数 |
| `CODEX_HUD_HEIGHT_MAX` | `12` | 自动模式最大高度 |
| `CODEX_HUD_HEIGHT_FIT` | `1` | 自适应高度模式下，让 HUD 把 pane 增长到内容需要的行数，并在安静两分钟后收缩；显式 `CODEX_HUD_HEIGHT` 会关闭它 |
| `CODEX_HUD_AUTO_ATTACH` | `0` | 即使传入 Codex CLI 参数也自动复用会话 |
| `CODEX_HUD_ALTERNATE_SCREEN` | `0` | codex pane 的 tmux alternate-screen |
| `CODEX_HUD_BIND_TOGGLE` | `auto` | 检查整个 tmux prefix 按键表，默认保留用户的 `Prefix+H` 绑定。`1` 允许覆盖，`0` 跳过安装 |
| `CODEX_HUD_CLEAR_SCROLLBACK` | `0` | 首次渲染时清理 scrollback |
| `CODEX_HUD_HISTORY_LIMIT` | `10000` | 仅 HUD pane 使用的 scrollback 行数；主 pane 保留继承值 |
| `CODEX_HUD_TOOL_DETAILS` | `targets` | 执行类默认显示命令头部（如 `npm test`）；`full` 显示脱敏摘要，`off` 隐藏目标细节，仍保留运行数量与失败结果（运行时可用 `t` 键或 `codex-hud --cycle-details` 循环切换）。shell 内建命令不算命令：`ffmpeg … ; echo ; exit` 显示为 `ffmpeg` |
| `CODEX_HUD_ANIMATION` | `1` | 设为 `0` 固定活动图标，保留文字状态变化 |
| `CODEX_HUD_MODE` | `single` | 初始显示模式：`single` 或 `overview` |
| `CODEX_HUD_THEME` | 跟随 `CODEX_HUD_TMUX_STYLE` | HUD 强调色可选 `default`、深色终端用的 `blue-purple` 和浅色终端用的 `blue-purple-light`，支持 `NO_COLOR` |
| `CODEX_HUD_HIGH_CONTRAST` | `0` | `1` 用终端前景色显示活动、模型和辅助文字，取消淡化；概览选中行使用反显，`NO_COLOR` 下仍保留 `>` 选择标记 |
| `CODEX_HUD_HIDE_TITLES` | `0` | `1` 隐藏提示词生成的会话标题，使用不含这些标题的独立总览缓存；手动 `--label` 保留。重载沿用，显式设为 `0` 关闭 |
| `CODEX_HUD_LOG_FILE` | 每用户默认路径 | 将 HUD 诊断信息（watcher/渲染/追踪错误）追加写入该文件。macOS 默认 `~/Library/Logs/codex-hud/hud.log`，其他平台为 `$XDG_STATE_HOME/codex-hud/hud.log`；设为 `off` 则丢弃 |
| `CODEX_HUD_NO_ATTACH` | `0` | 已废弃：强制新建会话而不复用 |
| `CODEX_HUD_SHOW_OTHER_AGENT_SKILLS` | `0` | 保留兼容；`.agents` 已计入 Codex skill 清单，不再单列 |
| `CODEX_HUD_NOTIFY_CMD` | （未设置） | 会话进入需要人来处理的状态——等待审批、回合被打断、撞上限额（`approval-needed` / `turn-interrupted` / `limit-reached`）——或跑完一个三分钟以上的回合（`turn-completed`，payload 带 `turnDurationMs`；更短的回合结束时你多半正看着屏幕）时执行的 shell 命令；被 Codex 以错误结束的回合不论长短都改发 `turn-failed`，payload 带 `turnDurationMs` 与提供方的 `error`（`code`、`message`）。事件 JSON 通过 stdin 与 `CODEX_HUD_EVENT_JSON` 传入，事件名单独放在 `CODEX_HUD_EVENT`。只在状态跃迁时触发——启动或换绑后的首次观察只记基线不通知，同一次审批的重复检测每五分钟至多通知一次；同一回合内不同待批调用或审批提示分别通知。示例：`CODEX_HUD_NOTIFY_CMD='osascript -e "display notification \"$CODEX_HUD_EVENT\" with title \"codex-hud\""'` |
| `CODEX_HUD_ASCII` | `0` | 使用 ASCII 进度条和状态符号 |
| `CODEX_HUD_HYPERLINKS` | `1` | 设为 `0` 禁用 OSC 8 终端超链接（基础终端与 `TERM=dumb` 下也会自动禁用） |
| `NO_COLOR` | （未设置） | 设置非空值后禁用 ANSI 颜色 |
| `CODEX_HUD_AGENT_INACTIVITY_TIMEOUT_MS` | `900000` | running agent 的界面 timeout；只接受正 safe integer 毫秒值 |
| `CODEX_HUD_CWD` | （未设置） | 覆盖工作目录 |
| `CODEX_HOME` | `~/.codex` | Codex home 目录 |
| `CODEX_SESSIONS_PATH` | （未设置） | 覆盖 sessions 目录 |

`CODEX_HUD_SESSION_START`、`CODEX_HUD_MAIN_PANE`、`CODEX_HUD_TMUX_SESSION`
属于 wrapper→HUD 的内部传参，不建议手动设置。

创建会话时，`CODEX_HOME` 与 `CODEX_SESSIONS_PATH` 会同时传给 Codex 和 HUD，已有 tmux server 也不会覆盖它们。重载 HUD 时沿用该会话主 Codex 的数据目录，同时从调用者刷新 HUD 显示设置；空值或取消设置会明确清除 server 中遗留的显示变量，包括 `NO_COLOR`。

</details>

### config.toml

HUD 从 `CODEX_HOME/config.toml` 读取配置：

```toml
model = "gpt-5.2-codex"
approval_policy = "on-request"
sandbox_mode = "workspace-write"

[mcp_servers.my-server]
command = ["node", "server.js"]
enabled = true
```

## 系统支持

运行时要求 Node.js `>=20.19.0`（与 Chokidar 5 的 engine 契约一致）和 tmux。推荐 Node.js 22 LTS（`>=22.13`）或 24 及更新版本：会话绑定将使用内置 `node:sqlite`，无需额外安装 `sqlite3` CLI（20.x 和默认未启用实验 API 的 22.5–22.12 需要单独安装）。安装检查和文本／JSON doctor 会实际探测 `node:sqlite` 与 `sqlite3`，缺失时给出明确诊断。CI 固定覆盖 20.19.0、22.5.0 两个边界版本，并覆盖当前 22／24 版本线。

| 平台 | 状态 |
|------|------|
| Linux | 已支持 |
| macOS (Apple Silicon) | 已支持 |
| macOS (Intel) | 待测试 |
| Windows (WSL) | 已在 `feature/windows-support-dual-entry` 支持 |

上方预览由当前 HUD 渲染器使用示例数据生成，可用 `npm run docs:previews` 重新生成。

## 开发

协议兼容、绑定依据、采集预算与故障恢复的开发细节见[运行与恢复说明](./docs/RUNTIME.md)。

```bash
npm ci                         # 安装依赖
npm run typecheck              # 仅类型检查
npm run test:unit              # 构建并运行单元测试
npm run test:integration       # 构建并运行隔离集成测试
npm test                       # 类型检查 + 构建 + 全部测试
npm run test:render            # 运行渲染示例
```

## 更新日志

| 日期 | 变更 |
|------|------|
| 2026-09-24 | managed daemon：TUI 启动时的探测连接（只调 `experimentalFeature/list`）不再抢走 pane 的配对——新开的 pane 曾因此 15 分钟不显示会话；daemon 连接先于 pane 自己的日志行决定绑定，agents 概览列出的线程行不再把 pane 绑到别的 pane 的会话；HUD 之间通过状态文件传递 daemon 连接账本，重载后的 HUD 不会因 Codex 裁掉了长会话的早期日志而显示 pane 早已离开的会话或干脆不绑定；与 daemon 并存、自带 app-server 的 TUI 重新按自己的日志绑定，不再参与 daemon 连接配对 |
| 2026-09-23 | 适配 codex 0.156 managed daemon（`features.daemon_auto_start`）：各 pane 改按自己的 daemon 连接绑定会话（`app_server.connection_id`，先按 TUI 连上 daemon 的时刻配对、再按启动先后），不再扫 pane 进程树——那里多数 pane 一个会话都看不到，拉起 daemon 的那个 pane 却能看到所有 pane 的会话；daemon 客户端不再回退到 shell 快照或按目录猜 |
| 2026-09-10 | 冷启动优先绑定真实会话；静默工作状态检查进程存活；列表共用进程快照；重启失败/启动即退出如实报错；RC 符号链接、权限和重复安装保护；默认收起静态详情，`d` 独立展开，滚轮不切换模式，标题优先于运行时长；74server 纳入 CI |
| 2026-09-05 | rollout 变化即时上屏（fs.watch + 唤醒重排渲染 tick）；版面改为回填式行预算、环境行并入第 1 行；pane 高度跟随内容；鼠标上报（点击切视图、滚轮切详情，不再进 copy-mode 冻结）；首条提示词作会话标题上第 1 行与概览；验证安全字形集与逐帧 spinner；`Turn:` 标签；未识别记录备注写明类型；探测慢备注；命令头过滤 shell 内建；进程树与 Codex pid 缓存替代大部分 `ps`；工具完成触发 git 刷新；多 HUD 共享账号配额/git 快照；慢采集器进程内异步执行（不再有 worker isolate）；`Prefix+H` 未占用即安装；`--cycle-details`；`--list` 标注最新会话；`--doctor` 报告通知钩子 |
| 2026-09-03 | 白名单收录 codex 0.153 的 `token_usage_record` |
| 2026-09-02 | 回合失败相位与 `turn-failed` 通知；耗尽快照保留窗口；配额行改剩余语义；24h 基线预报放行 |
| 2026-08-28 | 按窗口分序列的燃速追踪（0.150 5h/周窗口换位）；`exec` 展示名；fresh 提示下 Session 行降暗；同目录 workdir 省略；argv 认证 |
| 2026-08-24 | 跨批次 token 保留；全部消费变量烘焙进 pane 命令；`/new` 新提示符探测；0.149 子命令透传；`turn-completed` 通知；共享燃速基线；活体进程读取启动 flag |
| 2026-08-20 | 配额扫描越过退化快照；`HUD updated on disk` 提示；`CODEX_HUD_NOTIFY_CMD`；reset 倒计时；燃速预报；`Codex exited` 探测 |
| 2026-08-19 | 耗尽后配额行不消失；完整扫描后 `Fast: ?` 转正；`--kill` 只杀最新会话；上一轮耗时；`--doctor` 显示日志；stream error 中断探测 |
| 2026-08-13 | 0.147 code-mode 工具细节与退出码；`codex` 子命令透传；完整 session id；概览配额与冷启动自身行 |
| 2026-08-12 | 限额时效与账号级来源；行预算版面；概览列出在开 HUD；有界首读；占位首帧；平静配额；概览地址列；`--list` 详情 |
| 2026-08-05 | pane 内 Ctrl+C；remain-on-exit；`--reload --all`；首帧不等采集器；渲染记忆化；worker 重建 |
| 2026-08-04 | targets 模式显示执行命令头部、parse-queue/坏行永久冻结修复、chokidar 5 watcher 修复（跨午夜安全）、会话探测异步化、tracking-error 退避、OSC 8 超链接、概览列对齐 |
| 2026-07-30 | 增量协议解析、异步采集缓存、健康/限流/turn 状态、Unicode 宽度、隐私和 HUD 控制命令 |
| 2026-07-12 | 记录权威 subagent 活动、timeout 语义与概览过滤行为 |
| 2026-04-09 | 新增快速安装/同步/升级/卸载命令 |
| 2026-04-09 | HUD 按 tmux pane 绑定会话；显示 reasoning effort |
| 2026-02-09 | 修复 resize 后主 pane 焦点漂移；优化鼠标滚动默认行为 |
| 2026-02-09 | 更新会话复用默认策略与滚动配置 |

## 许可证

[MIT](./LICENSE)

## 致谢

灵感来源于 Jarrod Watts 的 [claude-hud](https://github.com/jarrodwatts/claude-hud)。为 [OpenAI Codex CLI](https://github.com/openai/codex) 构建。
