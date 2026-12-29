<p align="center">
  <a href="./README.md"><img src="https://img.shields.io/badge/lang-English-blue.svg" alt="English"></a>
  <a href="./README.zh.md"><img src="https://img.shields.io/badge/lang-中文-red.svg" alt="中文"></a>
  <a href="./README.ja.md"><img src="https://img.shields.io/badge/lang-日本語-green.svg" alt="日本語"></a>
  <a href="./README.ko.md"><img src="https://img.shields.io/badge/lang-한국어-orange.svg" alt="한국어"></a>
</p>

# Codex HUD [v2.0.1](./CHANGELOG.md)

Codex 입력창 아래에서 모델, 추론 수준, 컨텍스트 사용량과 남은 한도를 확인할 수 있습니다. 작업 중에는 최대 세 줄, 실행 중인 하위 에이전트가 없는 대기 상태에서는 두 줄로 표시합니다. 자세한 정보는 패널을 열어 확인하고, 닫은 뒤에는 작성하던 내용을 이어서 입력할 수 있습니다.

![넓은 창, 분할 창, 고대비 한 줄 상태 표시줄 예시](./doc/fig/native.svg)

## 설치 및 실행

macOS와 Linux, 컨테이너에서 모두 `main` 브랜치를 사용합니다. 사용자 지정 상태 표시줄을 지원하는 Codex CLI, tmux, Node.js 20.19.0 이상이 필요합니다. Node 내장 SQLite를 쓸 수 없다면 `sqlite3` 명령도 필요합니다. Codex CLI 0.180.0과 tmux 3.2a, 3.7c에서 확인했습니다.

```bash
git clone --branch main https://github.com/Ualker/codex-hud.git
cd codex-hud
./bin/codex-hud-install
```

설치 프로그램이 셸 별칭을 추가합니다. 새 터미널을 열고 프로젝트 폴더에서 `codex`를 실행하세요. `codex exec`와 `codex --version` 등은 Codex로 바로 전달합니다. 실행기 옵션은 `codex-hud --help`에서 확인하세요.

`codex-hud --hud-version`으로 HUD 소스 버전, Git 커밋, 설치된 빌드를 확인할 수 있습니다. 스크립트에서는 `--json`을 추가하세요. `codex-hud --version`은 Codex CLI 버전을 표시합니다.

```bash
codex-hud --new-session --label "회귀 테스트"
codex-hud resume
codex-hud --attach
```

처음 실행하면 로컬 공유 데몬을 위해 `CODEX_HOME/config.toml`에 `mcp_servers.codex-hud`를 등록합니다. 상태 표시줄 선택과 전체 화면 설정은 이번에 실행한 CLI에만 적용합니다. 같은 이름의 사용자 설정이 이미 있다면 그대로 두고 내장 공급자를 사용합니다.

`codex-hud --no-daemon`은 패널과 내장 공급자를 함께 실행합니다. tmux 없이 상태 표시줄만 쓰려면 `codex-hud --native`를 실행하세요. 컨테이너에서 파일 폴링이 필요하면 실행 환경에 `CHOKIDAR_USEPOLLING=1`을 설정합니다. 화면의 기본 언어는 영어이며 `CODEX_HUD_LANG=zh`로 중국어를 설정할 수 있습니다.

기본 아이콘은 표준 유니코드를 사용합니다. SSH에서도 글꼴은 로컬 터미널이 결정합니다. 문자가 깨지면 `CODEX_HUD_ICONS=ascii`를, Nerd Font를 쓰면 `CODEX_HUD_ICONS=nerd`를 선택하세요. `CODEX_HUD_DEFAULT_ICONS=nerd`는 새 창의 기본값만 지정합니다.

`CODEX_HUD_METRICS=cache,speed`로 지표와 표시 순서를 지정합니다. `CODEX_HUD_FOOTER_HEIGHT=stable`은 공간이 충분하면 3줄을 유지합니다. Codex 0.180에서는 창 높이가 15줄 미만이면 사용량을 우선하여 한 줄로, 15~20줄이면 두 줄로 표시합니다.

## 세션 패널

tmux 접두 키(기본 `Ctrl+b`)를 눌렀다 뗀 다음 **`Shift+H`로 세션 목록**을, **`Shift+S`로 현재 세션**을 엽니다. 기존에 직접 설정한 단축키는 유지합니다. 별도로 설치한 `codex-statusline --watch`가 `S`에 연결되어 있으면 원래 상세 화면이 열립니다.

![현재 세션을 선택한 목록](./doc/fig/overview.svg)

`[me]` 행을 클릭하거나 선택한 뒤 `Enter`를 누르면 현재 세션이 열립니다. 다른 활성 세션은 두 번 클릭하거나 `Enter`로 이동합니다. 대상이 바뀌었다면 다시 선택하세요.

| 키 | 동작 |
| --- | --- |
| `Tab` / `Shift+Tab` | 목록, 현재 세션, 에이전트, 확인할 항목, 기록 탭 사이를 이동합니다. 탭을 직접 클릭할 수도 있습니다 |
| `j/k`, 방향키, 휠 | 행을 선택하거나 페이지를 넘깁니다 |
| `/` | 제목, 라벨, 프로젝트, ID, tmux 대상을 검색합니다. `Enter`로 확정한 뒤 한 번 더 누르면 열립니다 |
| `?` / `i` | 도움말과 선택한 대상의 정보를 확인합니다. 현재 창에서는 `r`로 하단 표시줄, 연결, 빌드, CPU 및 메모리 상태를 새로 고칩니다. `R`은 Codex에 입력을 보내지 않고 복구 절차만 보여 줍니다. |
| `o` / `s` / `a` / `f` / `B` | 개요, 현재 세션, 에이전트, 확인할 항목, 기록을 바로 엽니다. |
| `v` | 기본 창 크기로 미리 봅니다. `s`로 예시 8개를 전환하고 `i`로 아이콘을 바꿉니다. `g`로 글리프를 확인하고 이 화면에서 `u`로 표준 유니코드를 선택합니다. `t`는 테마, `b`는 대비, `h`는 높이, `c`는 48열 분할 화면을 전환합니다. |
| `V` | 개요에서 선택한 다른 실행 중인 HUD의 모양을 미리 봅니다. 적용 안내가 있으면 `Enter`로 현재 창에만 저장하고 `Esc`로 취소합니다. |
| `a` / `P` | 하위 에이전트 또는 현재 계획을 확인합니다 |
| `f` / `n` / `N` | `f`로 다른 온라인 세션의 대기 항목을 봅니다. `n` / `N`으로 다음 또는 이전 항목을 찾습니다. 일반 목록에서는 로그만 있는 항목도 포함됩니다 |
| `b` / `B` | 이전 대상으로 돌아가거나 최근에 방문한 세션을 표시합니다 |
| `r` | 라벨을 수정합니다. `Ctrl+U`로 지우고 `Enter`로 저장합니다 |
| `Esc` / `q` | 이전 화면으로 돌아가거나 패널을 닫습니다. 편집 취소는 `Esc`를 사용합니다 |

`/resume` 중에는 공유 하단 표시줄에 사용량이 ASCII 한 줄로 표시됩니다. `Binding`은 현재 세션 확인 중이고, `Syncing`은 기록을 읽거나 로그가 완성되기를 기다리는 중입니다. 현재 세션에서 `i`를 누르면 최근 상태 변화와 한도 정보의 출처를 확인할 수 있습니다.

`CODEX_HUD_COLORS='ctx=#71DDFF,5h=#84EECC,7d=#C6ACFF'`로 하단 표시줄 색상을 지정할 수 있습니다. 기본 막대에서도 채운 칸과 빈 칸을 구분합니다. 고대비 모드에서는 빈 칸을 더 뚜렷하게 표시하고 보조 텍스트에 터미널 전경색을 사용합니다. [설정](docs/CONFIGURATION.md)을 참고하세요.

다른 셸에서도 `codex-hud --panel --target %15` 또는 `codex-hud --details --target %15`로 열 수 있습니다. `%15`를 실제 창 ID 또는 정확한 세션 이름으로 바꾸세요. 여러 터미널이 연결되어 있으면 대상 터미널에서 단축키를 사용하세요. 한 세션의 패널은 한 번에 한 클라이언트에서만 조작할 수 있습니다.

`CTX`는 사용한 컨텍스트를, `5h`와 `7d`는 남은 한도를 나타냅니다. [현재 세션](./doc/fig/single.svg) · [좁은 터미널](./doc/fig/overview-narrow.svg) · [밝은 테마](./doc/fig/native-light.svg) · [확인할 항목](./doc/fig/attention.svg)

## 개인정보 보호 및 업데이트

```bash
CODEX_HUD_HIDE_TITLES=1 CODEX_HUD_TOOL_DETAILS=off codex-hud --new-session
codex-hud --list
codex-hud --reload --all-dirs --outdated --dry-run
codex-hud --reload --all-dirs --outdated
codex-hud --reload-native --dry-run
codex-hud --reload-native
codex-hud --doctor --strict
```

- 생성한 제목과 도구 대상을 숨겨도 직접 입력한 라벨, 경로, Codex 출력은 보일 수 있습니다. `--doctor --share`는 요약을 로컬에 출력합니다. `--doctor --json`에는 경로와 ID가 포함될 수 있습니다.
- `codex-hud-sync`는 현재 소스를 빌드하고 `codex-hud-upgrade`는 추적 브랜치의 업데이트를 검증합니다. `--reload --target SESSION`은 관찰 프로세스만 교체하고 생략한 표시 설정을 유지합니다. `--all`은 현재 디렉터리에 적용합니다. `--all-dirs`는 같은 설치 경로와 tmux 서버, Codex 데이터 범위에서 각 세션에 저장된 환경을 사용합니다.
- `--reload-native`는 공유 공급자를 갱신합니다. 내장 공급자는 다음에 실행할 때 갱신됩니다.
- 기존 창에서 `/resume` 후 하단 표시줄이 사라지면 초안을 저장하고 작업이 끝난 뒤 Codex를 종료하세요. 새 터미널에서 원래 디렉터리로 이동해 `codex-hud resume`으로 대화를 다시 선택하세요. 하단 표시줄 설정은 해당 프로세스에만 적용되므로 일반 `codex`의 기본값은 유지됩니다.
- `codex-hud-uninstall --dry-run`으로 제거 대상을 미리 확인하세요. `codex-hud-uninstall`은 관리하는 별칭을 지우고 소유권을 확인한 관찰 프로세스를 종료합니다. `--kill --target SESSION`은 Codex를 포함한 세션 전체를 종료합니다.

[설정](./docs/CONFIGURATION.md) · [문제 해결](./docs/TROUBLESHOOTING.md) · [동작 방식](./docs/RUNTIME.md) · [개발](./docs/DEVELOPMENT.md) · [변경 기록](./CHANGELOG.md)

[MIT](./LICENSE) · Jarrod Watts의 [claude-hud](https://github.com/jarrodwatts/claude-hud)에서 영감을 받아 [OpenAI Codex CLI](https://github.com/openai/codex)용으로 만들었습니다.
