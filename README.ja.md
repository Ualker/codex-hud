<p align="center">
  <a href="./README.md"><img src="https://img.shields.io/badge/lang-English-blue.svg" alt="English"></a>
  <a href="./README.zh.md"><img src="https://img.shields.io/badge/lang-中文-red.svg" alt="中文"></a>
  <a href="./README.ja.md"><img src="https://img.shields.io/badge/lang-日本語-green.svg" alt="日本語"></a>
  <a href="./README.ko.md"><img src="https://img.shields.io/badge/lang-한국어-orange.svg" alt="한국어"></a>
</p>

# Codex HUD

> **注意** このページは操作方法と高さ設定を一部更新しています。最新の全仕様は[英語版](./README.md)または[中国語版](./README.zh.md)をご覧ください。

[OpenAI Codex CLI](https://github.com/openai/codex) 用のリアルタイムステータスバー HUD。軽量・設定不要・tmux 内で動作。

操作対象は現在の tmux pane のセッションが優先されます。tmux 外では現在のディレクトリに候補が 1 つだけの場合に自動選択します。複数の場合は `--target セッション名` または `--target %pane番号` を指定してください。クリックによる切り替えは表示中の `[view]` ボタンのみです。`Last call` は最後のモデルリクエスト、`Total` はセッション合計です。

このフォークの対応環境は macOS と Linux です。Windows / WSL は未検証です。

`b` で直前のセッションに戻ります。`B` でクライアント別の履歴（24 時間以内、最大 8 件）を開き、`j/k` と `Enter` で移動します。`v` は折りたたみと復元、`z` は一時的な集中表示です。概要に移ると集中表示は解除されます。`a` でエージェントの階層と直近の動作、`i` で最近のツール失敗 5 件、所要時間、接続履歴、設定の出所を確認できます。

起動時や対象を指定した再読み込みでは、明示した `CODEX_HUD_TOOL_DETAILS=off` が保存済みの設定より優先されます。`CODEX_HUD_LANG=zh` で中国語表示を選べます。`codex-hud --doctor --share` は共有用の集計値をローカルに出力します。

[Configuration](./docs/CONFIGURATION.md) · [Troubleshooting](./docs/TROUBLESHOOTING.md) · [Changelog](./CHANGELOG.md)

> Claude Code の [claude-hud](https://github.com/jarrodwatts/claude-hud) にインスパイアされています。

![Codex HUD — シングルセッション](./doc/fig/single.svg)

## なぜ Codex HUD が必要？

**Q: Codex CLI だけで十分では？**

計器なしのフライトと同じです。Codex HUD はターミナル下部に常駐ダッシュボードを表示します：

- **ブランチ・モデル・権限** —— 一目で把握、推測不要
- **Token 使用量（cache 含む）** —— コンテキストの消費量を正確に把握
- **Context ウィンドウ充填バー** —— 上限に近づいたら即座にわかる
- **MCP サーバー状況 & ツール呼び出し** —— Codex が実際に何をしているか監視
- **Reasoning effort レベル** —— 現在の思考深度を表示

**Q: 複数の Codex セッションを同時に監視できますか？**

はい。HUD ペインをクリックして `Ctrl+T` を押すか、メインペインで `codex-hud --toggle-mode` を実行すると、**マルチセッション概要モード**に切り替えられます。

概要で `[me]` の行をクリックするか、選択して `Enter` を押すと単一表示に戻ります。他の行はクリック、`j/k`、矢印、ホイールで選択し、`Enter` で移動します。`/` で検索し、`Enter` で確定、`Esc` で解除します。`f` は要対応、`1/2/3/0` は実行中・承認や回答待ち・完了・すべて、`p` はピン留め（`*`）です。`+` は他のセッションの新しい完了を示します。クリック、`i` での確認、移動の成功で消えます。

単一表示で `[f] Other sessions` をクリックするか `f` を押すと、要対応の一覧が開きます。`4` はオンラインのみ、`5` は処理中・要対応・ピン留め・未読に絞ります。`g` はプロジェクト別と状態順を切り替えます。未読状態は同じ tmux セッションで再読み込み後も保持されます（最大 128 件、7 日間）。

単一表示から開く一覧には他のオンライン HUD のみが表示されます。`f` または `Esc` で戻ると、通常の概要の検索・選択・絞り込みが復元されます。`u` は未読のみ、`m` は既読と未読の切り替え、`n/N` は絞り込み範囲内の次・前の要対応項目を選びます。`Enter` で移動します。

`codex-hud --reload --all-dirs --dry-run` で、同じ tmux サーバー、インストール先、Codex データ範囲の対象を確認できます。`--dry-run` を外すと再読み込みします。`--outdated` はビルド内容の指紋の不一致が確認できた HUD だけが対象です。保存済みの `PATH` がない旧セッションはスキップされます。元の環境から一度 `codex-hud --reload --target SESSION_NAME` を実行してください。

プレビューには対象のペイン、ビルド、タイトルの公開設定、高さ、通知の有無、Node と `PATH` の変更、実行を妨げる原因が表示されます。HUD ペインだけを閉じた場合は、切り離したセッションに `codex` で再接続するか、`codex-hud --reload --target SESSION_NAME` を実行してください。元のペインと起動情報を確認できれば、メインペインを維持したまま HUD を復元します。単一表示で `i` を押すと、セッションの判定根拠と各使用枠の更新時刻を確認できます。

![Codex HUD — マルチセッション概要](./doc/fig/overview.svg)

**Q: tmux を手動で設定する必要がありますか？**

不要です。Codex HUD は tmux を自動的に起動します。`codex` と入力するだけで HUD が表示されます。tmux 未インストールの場合もインストーラーが対応します。

## クイックスタート

### macOS/Linux（this fork）

```bash
git clone --branch main https://github.com/Ualker/codex-hud.git
cd codex-hud
./bin/codex-hud-install

# シェルをリフレッシュして、以下を入力：
codex
```

### Codex の入力欄の下に表示する

`codex-hud --native` または `codex-hud --native resume` で、その起動時だけ MCP ステータスラインを使えます。tmux の分割や設定ファイルの変更は不要です。[表示例](./doc/fig/native.svg) と [設定](./docs/CONFIGURATION.md) を参照してください。

管理中の tmux では入力欄が空のときにプレフィックスを離してから `Shift+N` を押すと表示を切り替えられます。初回に MCP サーバーを登録し、既定の設定を維持します。[詳細](./docs/CONFIGURATION.md#hot-switch)

### 管理コマンド

初回インストール後、以下のコマンドがシェルに追加されます：

| コマンド | 説明 |
|----------|------|
| `codex-hud-sync` | 現在のチェックアウトを再ビルドしエイリアスを更新 |
| `codex-hud-upgrade` | 現在の追跡ブランチを隔離ビルドし、成功後に fast-forward してエイリアスを更新 |
| `codex-hud-uninstall` | HUD ペインと登録を削除し、メインペインを残す |
| `codex-hud --doctor --strict [--json]` | 現在の tmux サーバー、インストール先、Codex データ範囲を検証。異常がある場合や対象の HUD がない場合は終了コード 1 |

## HUD に何が表示される？

```
[gpt-5.4 xhigh] █████░░░░ 45% │ my-project git:(main ●) │ 12m
3 extensions | 5 skills | 2 hooks | 2 AGENTS.md | Approval: ask for approval | Fast: on | Sandbox: ws-write
Ctx: ████░░░░ 45% (50.2K/128K) | Tokens: 50.2K | (in: 35.0K, cache: 5.0K, out: 15.2K) | ↻2
Dir: ~/my-project | Session: abc12345 | CLI: 0.4.2
◐ exec_command: npm test @my-project 1.4s | ✗ exec_command: rg … 48ms exit 1
◐ codex_cli_explore 2m14s ↳2
```

| 行 | 内容 |
|----|------|
| **ヘッダー** | モデル + effort、context バー、プロジェクト名、git ブランチ、セッションタイマー |
| **環境** | 設定/MCP/skill/hook 数、命令ファイル、実行時の承認/サンドボックス、Fast モード |
| **Tokens** | 合計 token（入力/cache/出力の内訳）、context 充填率、compact 回数 |
| **Session** | 作業ディレクトリ、Session ID、CLI バージョン。plan と完了済み tool 履歴より先に表示 |
| **アクティビティ** | サニタイズ済みの実行中ツール詳細、所要時間/終了コードまたはバックグラウンド session の結果、最近のツール履歴、アクティブな subagent |

ツール activity はデフォルトで物理 1 行に収まります。コマンドと patch 対象は表示前にサニタイズおよび長さ制限され、raw stdout/stderr と raw ツール引数は保持も表示もしません。

初期値はターミナル高の 6 分の 1（5–12 行）です。狭い場合は最大 3 行追加されます。自動調整時の下限は標準 4 行、共存 2 行、概要 5 行です。再接続と `--reload` では新しい `CODEX_HUD_HEIGHT` 指定、手動調整、保存した固定高の順に優先します。

### Subagent activity

展開モードでは、可視の直接子ごとに icon-first の行を 1 行表示します。例：`◐ codex_cli_explore 2m14s ↳2`。名前には typed agent path の末尾を使い、`↳N` は全階層にある可視のアクティブな子孫数です。turn が完了または abort すると即座に消えますが、アクティブな子孫が残る場合は直接子の集約行を維持します。authoritative な rollout または metadata の追跡に失敗した場合は `✗ <name> tracking error` を表示し、回復するまで同じ typed child path のみを再試行します。

コンパクトモードでは `Agents: N` を表示します。`N` は展開モードの直接子行数ではなく、root が所有するツリー全体の可視 agent node 数です。マルチセッション概要では、所有元の root session に activity が集約されるため、typed subagent session を除外します。

`CODEX_HUD_AGENT_INACTIVITY_TIMEOUT_MS` は running turn の非アクティブ時間を制御します。デフォルトは `900000` ms（15 分）で、ミリ秒単位の正の safe integer のみ受け付けます。空、無効、ゼロ、負数、小数、unsafe integer は起動時にエラーになります。この timeout は古い表示を隠すだけで、agent を中断せず、hung や crash を証明できません。`starting` と `tracking error` は timeout しません。

## 使い方

```bash
codex                        # HUD 付きで起動
codex --model gpt-5          # Codex CLI 引数を渡す
codex "help me debug this"   # プロンプト付き
cx                           # codex の短いエイリアス
codex-resume                 # 前回のセッションを再開
```

<details>
<summary>その他のコマンド</summary>

```bash
codex-hud --kill             # 現在のディレクトリのセッションを終了
codex-hud --list             # すべての HUD セッションを一覧表示
codex-hud --attach           # 既存セッションにアタッチ
codex-hud --new-session      # 新規セッションを強制作成
codex-hud --self-check       # 環境診断を実行
```

</details>

## 設定

### 環境変数

| 変数 | デフォルト | 説明 |
|------|------------|------|
| `CODEX_HUD_POSITION` | `bottom` | HUD ペインの位置（`top` / `bottom`） |
| `CODEX_HUD_HEIGHT` | 自動 `5–12` | ターミナル高の 6 分の 1、または明示した固定行数 |
| `CODEX_HUD_MOUSE` | `1` | マウス/トラックパッドスクロールを有効化 |

<details>
<summary>すべての環境変数</summary>

| 変数 | デフォルト | 説明 |
|------|------------|------|
| `CODEX_HUD_HEIGHT_AUTO` | 自動高：`1`、明示高：`0` | 狭い pane で最大 3 行追加 |
| `CODEX_HUD_HEIGHT_MIN` | `auto` | レイアウトごとの下限または指定行数 |
| `CODEX_HUD_HEIGHT_MAX` | `12` | 自動モードの最大高さ。可能な限り Codex 用に 4 行、境界線に 1 行を確保 |
| `CODEX_HUD_AUTO_ATTACH` | `0` | Codex 引数がある場合も、同じディレクトリの最も古い未接続セッションを優先して再利用（接続中・予約中は除外） |
| `CODEX_HUD_ALTERNATE_SCREEN` | `0` | codex ペインの tmux alternate-screen |
| `CODEX_HUD_BIND_TOGGLE` | `auto` | tmux の `Prefix+H` の既存割り当てを保持。`1` で上書きを許可、`0` で設定を省略 |
| `CODEX_HUD_HIDE_TITLES` | `0` | `1` で自動タイトルを非表示にします。手動ラベルは表示されます。再接続時に非表示を確認できない場合は `CODEX_HUD_HIDE_TITLES=1 codex-hud --reload --target SESSION_NAME` で対象を更新してください |
| `CODEX_HUD_CLEAR_SCROLLBACK` | `0` | 初回レンダリング時にスクロールバックをクリア |
| `CODEX_HUD_AGENT_INACTIVITY_TIMEOUT_MS` | `900000` | running agent の表示 timeout。正の safe integer ミリ秒値のみ |
| `CODEX_HUD_CWD` | （未設定） | 作業ディレクトリを上書き |
| `CODEX_HOME` | `~/.codex` | Codex ホームディレクトリ |
| `CODEX_SESSIONS_PATH` | （未設定） | sessions ディレクトリを上書き |

</details>

### config.toml

HUD は `CODEX_HOME/config.toml` から設定を読み取ります：

```toml
model = "gpt-5.2-codex"
approval_policy = "on-request"
sandbox_mode = "workspace-write"

[mcp_servers.my-server]
command = ["node", "server.js"]
enabled = true
```

## 対応システム

| プラットフォーム | 状態 |
|------------------|------|
| Linux | 対応済み |
| macOS (Apple Silicon) | 対応済み |
| macOS (Intel) | テスト待ち |
| Windows (WSL) | このフォークでは未検証 |

## 開発

```bash
npm ci && npm run build   # ビルド
npm run dev                    # ウォッチモード
node dist/index.js             # HUD を直接実行
```

## 変更履歴

| 日付 | 変更内容 |
|------|----------|
| 2026-08-04 | targets モードで実行コマンドのヘッド表示、parse-queue/不正行フリーズ修正、chokidar 5 watcher 修復、セッションプローブ非同期化、OSC 8 ハイパーリンク |
| 2026-07-12 | authoritative な subagent activity、timeout の意味、概要フィルタリングを文書化 |
| 2026-04-09 | クイックインストール/同期/アップグレード/アンインストールコマンドを追加 |
| 2026-04-09 | HUD セッションを tmux ペインにバインド、reasoning effort を表示 |
| 2026-02-09 | リサイズ後のメインペインフォーカス修正、マウススクロールのデフォルト改善 |
| 2026-02-09 | セッションアタッチのデフォルトとスクロールバック設定を更新 |

## ライセンス

MIT

## クレジット

Jarrod Watts の [claude-hud](https://github.com/jarrodwatts/claude-hud) にインスパイアされています。[OpenAI Codex CLI](https://github.com/openai/codex) 用に構築。
