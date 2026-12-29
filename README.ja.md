<p align="center">
  <a href="./README.md"><img src="https://img.shields.io/badge/lang-English-blue.svg" alt="English"></a>
  <a href="./README.zh.md"><img src="https://img.shields.io/badge/lang-中文-red.svg" alt="中文"></a>
  <a href="./README.ja.md"><img src="https://img.shields.io/badge/lang-日本語-green.svg" alt="日本語"></a>
  <a href="./README.ko.md"><img src="https://img.shields.io/badge/lang-한국어-orange.svg" alt="한국어"></a>
</p>

# Codex HUD [v2.0.0](./CHANGELOG.md)

Codex の入力欄の下に、モデル、推論レベル、コンテキスト使用量、残りの利用枠を表示します。処理中は最大 3 行、サブエージェントも停止している待機中は 2 行です。詳しい情報は必要なときにパネルで開けます。閉じると入力中の下書きに戻ります。

![通常幅、分割画面、高コントラストの 1 行表示の例](./doc/fig/native.svg)

## インストールと起動

macOS と Linux、コンテナ環境のいずれでも `main` を使います。カスタムステータスラインに対応した Codex CLI、tmux、Node.js 20.19.0 以上が必要です。Node の内蔵 SQLite を使えない場合は `sqlite3` コマンドも必要です。Codex CLI 0.180.0 と tmux 3.2a、3.7c で確認しています。

```bash
git clone --branch main https://github.com/Ualker/codex-hud.git
cd codex-hud
./bin/codex-hud-install
```

インストーラーはシェルのエイリアスを設定します。新しい端末を開いてプロジェクトに移動し、`codex` を実行してください。`codex exec` や `codex --version` は Codex に直接渡されます。ランチャーのヘルプは `codex-hud --help` で確認できます。

HUD のソースのバージョン、Git コミット、インストール済みのビルドは `codex-hud --hud-version` で確認できます。スクリプトでは `--json` を付けてください。`codex-hud --version` は Codex CLI のバージョンを表示します。

```bash
codex-hud --new-session --label "動作確認"
codex-hud resume
codex-hud --attach
```

初回の通常起動ではローカルの共有デーモン用に `CODEX_HOME/config.toml` の `mcp_servers.codex-hud` を登録します。フッターの選択と全画面表示の設定は起動した CLI だけに適用されます。既存の独自設定と競合する場合は、その設定を残して組み込みのプロバイダーを使います。

`codex-hud --no-daemon` はパネル付きの組み込みモードです。tmux を使わずフッターのみ表示する場合は `codex-hud --native` を指定します。コンテナでポーリングが必要な場合は起動環境で `CHOKIDAR_USEPOLLING=1` を設定してください。画面言語は英語が標準で、`CODEX_HUD_LANG=zh` で中国語になります。

標準では追加フォント不要の Unicode を使います。SSH 接続でも表示は手元の端末に依存します。文字が欠けるときは `CODEX_HUD_ICONS=ascii`、Nerd Font 使用時は `CODEX_HUD_ICONS=nerd` を選べます。`CODEX_HUD_DEFAULT_ICONS=nerd` は新しいウィンドウの既定値だけを設定します。

`CODEX_HUD_METRICS=cache,speed` で指標と表示順を選べます。`CODEX_HUD_FOOTER_HEIGHT=stable` は高さに余裕があれば 3 行を維持します。Codex 0.180 では、ペインが 15 行未満なら使用量を優先して 1 行、15～20 行なら 2 行で表示します。

## セッションパネル

tmux のプレフィックス（標準は `Ctrl+b`）を押して離し、**`Shift+H` で一覧**、**`Shift+S` で現在のセッション**を開きます。既存のキーバインドが優先されます。別途インストールした `codex-statusline --watch` を `S` に割り当てている場合は従来の詳細画面が開きます。

![現在のセッションを選択した一覧](./doc/fig/overview.svg)

`[me]` をクリックするか、選択して `Enter` を押すと現在のセッションが開きます。ほかの実行中のセッションはダブルクリックか `Enter` で移動します。対象が変わった場合は選び直してください。

| キー | 操作 |
| --- | --- |
| `Tab` / `Shift+Tab` | 一覧、現在、エージェント、要対応、履歴のタブを移動。タブを直接クリックすることもできます |
| `j/k`、矢印、ホイール | 行の選択やページ送り |
| `/` | タイトル、ラベル、プロジェクト、ID、tmux の対象を検索。`Enter` で確定し、もう一度押すと開きます |
| `?` / `i` | ヘルプと対象の詳細。このウィンドウの詳細では `r` でフッター、接続、ビルド、CPU とメモリを再確認し、`R` で復旧手順を表示します。Codex へのキー入力はありません。 |
| `o` / `s` / `a` / `f` / `B` | 概要、現在のセッション、エージェント、要対応、履歴を直接開きます。 |
| `v` | メインペインのサイズでプレビュー。`s` で 8 種類の例、`i` でアイコン、`g` で字形を確認。字形画面で `u` を押すと標準 Unicode に戻ります。`t` で配色、`b` でコントラスト、`h` で高さ、`c` で 48 列の分割表示を切り替えます。 |
| `V` | 概要で選択した別の稼働中の HUD の外観をプレビューします。適用の表示がある場合、`Enter` でこのウィンドウだけに保存し、`Esc` でキャンセルします。 |
| `a` / `P` | サブエージェントや現在の計画を表示 |
| `f` / `n` / `N` | `f` で他のオンラインセッションの要対応項目を表示。`n` / `N` で次・前へ移動。通常の一覧ではログのみの項目も対象 |
| `b` / `B` | 前の移動先へ戻る、または最近の移動先を表示 |
| `r` | ラベルの編集。`Ctrl+U` で消去、`Enter` で保存 |
| `Esc` / `q` | 前の画面に戻るかパネルを閉じる。編集中のキャンセルは `Esc` |

`/resume` の際、共有フッターは使用量を ASCII で 1 行に表示します。`Binding` はセッションの確認中、`Syncing` は履歴の読み込み中またはログの書き込み待ちです。現在のセッションで `i` を押すと、最近の状態と利用枠の情報源を確認できます。

`CODEX_HUD_COLORS='ctx=#71DDFF,5h=#84EECC,7d=#C6ACFF'` でフッターの色を指定できます。通常のバーでも塗りつぶしと白抜きを使い分けます。高コントラストでは白抜き部分を見やすくし、補助テキストに端末の前景色を使います。[設定](docs/CONFIGURATION.md)を参照してください。

別のシェルから `codex-hud --panel --target %15` または `codex-hud --details --target %15` でも開けます。`%15` は実際のペイン ID または完全なセッション名に置き換えてください。複数の端末から接続している場合は目的の端末でキーを押します。操作できるのはセッションごとに 1 端末です。

`CTX` は使用済みコンテキスト、`5h` と `7d` は残りの利用枠です。[現在の画面](./doc/fig/single.svg) · [狭い端末](./doc/fig/overview-narrow.svg) · [明るい背景](./doc/fig/native-light.svg) · [要対応](./doc/fig/attention.svg)

## プライバシーと更新

```bash
CODEX_HUD_HIDE_TITLES=1 CODEX_HUD_TOOL_DETAILS=off codex-hud --new-session
codex-hud --list
codex-hud --reload --all-dirs --outdated --dry-run
codex-hud --reload --all-dirs --outdated
codex-hud --reload-native --dry-run
codex-hud --reload-native
codex-hud --doctor --strict
```

- タイトルやツールの対象を隠しても、手動ラベル、パス、Codex 本体の出力は表示されることがあります。`--doctor --share` は概要をローカルに出力します。`--doctor --json` にはパスや ID が含まれます。
- `codex-hud-sync` は現在のソースをビルドし、`codex-hud-upgrade` は追跡ブランチの更新を検証します。`--reload --target SESSION` は監視プロセスだけを更新し、省略した表示設定を引き継ぎます。`--all` は現在のディレクトリに限定されます。`--all-dirs` は同じインストール先、tmux サーバー、Codex のデータ範囲に属する各セッションの保存済み環境を使います。
- `--reload-native` は共有プロバイダーを更新します。組み込みのプロバイダーは次回起動時に更新されます。
- 古いウィンドウで `/resume` 後にフッターが消えた場合は、下書きを保存し、作業の完了を待って Codex を終了します。新しい端末で元のディレクトリに移動し、`codex-hud resume` で会話を選び直してください。フッターの指定は起動したプロセスだけに適用され、通常の `codex` の既定値は変わりません。
- `codex-hud-uninstall --dry-run` で削除対象を確認できます。`codex-hud-uninstall` は管理対象のエイリアスを解除し、所有を確認できた監視プロセスを停止します。`--kill --target SESSION` は Codex を含むセッション全体を終了します。

[設定](./docs/CONFIGURATION.md) · [トラブルシューティング](./docs/TROUBLESHOOTING.md) · [仕組み](./docs/RUNTIME.md) · [開発](./docs/DEVELOPMENT.md) · [更新履歴](./CHANGELOG.md)

[MIT](./LICENSE) · [OpenAI Codex CLI](https://github.com/openai/codex) 向けに Jarrod Watts 氏の [claude-hud](https://github.com/jarrodwatts/claude-hud) を参考に作成しました。
