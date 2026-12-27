<p align="center">
  <a href="./README.md"><img src="https://img.shields.io/badge/lang-English-blue.svg" alt="English"></a>
  <a href="./README.zh.md"><img src="https://img.shields.io/badge/lang-中文-red.svg" alt="中文"></a>
  <a href="./README.ja.md"><img src="https://img.shields.io/badge/lang-日本語-green.svg" alt="日本語"></a>
  <a href="./README.ko.md"><img src="https://img.shields.io/badge/lang-한국어-orange.svg" alt="한국어"></a>
</p>

# Codex HUD

> **참고** 이 문서는 조작법과 높이 설정을 일부 갱신했습니다. 전체 최신 사양은 [영어판](./README.md) 또는 [중국어판](./README.zh.md)을 확인하세요.

[OpenAI Codex CLI](https://github.com/openai/codex)를 위한 실시간 상태 표시줄 HUD. 경량, 무설정, tmux 내 동작.

제어 명령은 현재 tmux pane의 세션을 우선합니다. tmux 밖에서는 현재 디렉터리의 후보가 하나일 때만 자동 선택합니다. 여러 후보가 있으면 `--target 세션이름` 또는 `--target %pane번호`를 지정하세요. 클릭 전환은 화면의 `[view]` 버튼에서만 가능합니다. `Last call`은 마지막 모델 요청, `Total`은 세션 누계입니다.

이 포크는 macOS와 Linux를 지원합니다. Windows / WSL은 미검증입니다.

`b` 키로 이전 세션에 돌아갑니다. `B` 로 이 클라이언트에서 24시간 안에 방문한 세션을 최대 8개까지 보고 `j/k` 와 `Enter` 로 이동합니다. `v` 는 접기와 복원, `z` 는 임시 집중 모드입니다. 개요를 열면 집중 모드가 해제됩니다. `a` 는 에이전트 계층과 최근 동작, `i` 는 최근 도구 실패 5건, 소요 시간, 연결 기록과 설정 출처를 표시합니다.

시작하거나 대상을 지정해 다시 불러올 때 `CODEX_HUD_TOOL_DETAILS=off` 를 명시하면 저장된 설정보다 우선합니다. `CODEX_HUD_LANG=zh`로 중국어 UI를 선택할 수 있습니다. `codex-hud --doctor --share`는 공유용 통계만 로컬에 출력합니다.

[Configuration](./docs/CONFIGURATION.md) · [Troubleshooting](./docs/TROUBLESHOOTING.md) · [Changelog](./CHANGELOG.md)

> Claude Code의 [claude-hud](https://github.com/jarrodwatts/claude-hud)에서 영감을 받았습니다.

![Codex HUD — 단일 세션](./doc/fig/single.svg)

## 왜 Codex HUD가 필요한가요?

**Q: Codex CLI만으로 충분하지 않나요?**

계기판 없이 비행하는 것과 같습니다. Codex HUD는 터미널 하단에 상시 대시보드를 제공합니다:

- **브랜치, 모델, 권한** — 한눈에 파악, 추측 불필요
- **Token 사용량 (cache 포함)** — 컨텍스트 소비량을 정확히 파악
- **Context 윈도우 채움 바** — 한계에 가까워지면 즉시 인지
- **MCP 서버 상태 & 도구 호출** — Codex가 실제로 무엇을 하는지 모니터링
- **Reasoning effort 레벨** — 현재 사고 깊이 표시

**Q: 여러 Codex 세션을 동시에 모니터링할 수 있나요?**

네. HUD pane을 클릭한 뒤 `Ctrl+T`를 누르거나 main pane에서 `codex-hud --toggle-mode`를 실행하면 **멀티 세션 개요 모드**로 전환할 수 있습니다.

개요에서 `[me]` 행을 클릭하거나 선택한 뒤 `Enter` 를 누르면 단일 화면으로 돌아갑니다. 다른 행은 클릭, `j/k`, 화살표, 휠로 선택한 뒤 `Enter` 로 이동합니다. `/` 로 검색하고 `Enter` 로 적용하며 `Esc` 로 해제합니다. `f` 는 확인이 필요한 세션을 표시하고 `1/2/3/0` 은 실행 중, 승인 또는 답변 대기, 완료, 전체를 선택합니다. `p` 로 고정하면 `*` 가 표시됩니다. 다른 세션의 새 완료 표시 `+` 는 클릭하거나 `i` 로 확인하거나 해당 세션으로 이동하면 사라집니다.

단일 화면에서 `[f] Other sessions` 를 클릭하거나 `f` 를 누르면 확인이 필요한 세션을 볼 수 있습니다. `4` 는 온라인 세션만, `5` 는 실행 중이거나 확인이 필요하거나 고정 또는 읽지 않은 세션만 표시합니다. `g` 로 프로젝트별 그룹과 상태 정렬을 전환합니다. 같은 tmux 세션에서 HUD를 다시 불러와도 읽음 상태가 유지됩니다(최대 128개, 7일).

단일 화면에서 연 목록에는 다른 온라인 HUD만 표시됩니다. `f` 또는 `Esc` 로 돌아가면 기존 개요의 검색, 선택 및 필터가 복원됩니다. `u` 로 읽지 않은 항목만 표시하고 `m` 으로 읽음 상태를 전환합니다. `n/N` 으로 현재 필터 안에서 확인이 필요한 다음 또는 이전 항목을 선택하고 `Enter` 로 이동합니다.

`codex-hud --reload --all-dirs --dry-run` 으로 같은 tmux 서버, 설치 경로 및 Codex 데이터 범위의 대상을 미리 확인합니다. `--dry-run` 을 빼면 다시 불러옵니다. `--outdated` 는 빌드 지문이 서로 다르다고 확인된 HUD에만 적용됩니다. 저장된 `PATH` 가 없는 이전 세션은 건너뜁니다. 원래 환경에서 `codex-hud --reload --target SESSION_NAME` 을 한 번 실행하세요.

미리보기에서 대상 창, 빌드, 제목 공개 설정, 높이, 알림 사용 여부, Node 및 `PATH` 변경 여부와 차단 사유를 확인할 수 있습니다. HUD 창만 닫았다면 `codex` 로 분리된 세션에 다시 연결하거나 `codex-hud --reload --target SESSION_NAME` 을 실행하세요. 기존 창과 시작 정보를 확인할 수 있으면 기본 창을 유지한 채 HUD를 복원합니다. 단일 화면에서 `i` 를 누르면 세션 연결 근거와 각 사용량 한도의 갱신 시점을 볼 수 있습니다.

![Codex HUD — 멀티 세션 개요](./doc/fig/overview.svg)

**Q: tmux를 수동으로 설정해야 하나요?**

아닙니다. Codex HUD가 tmux를 자동으로 활성화합니다. `codex`만 입력하면 HUD가 나타납니다. tmux가 설치되지 않은 경우에도 설치 프로그램이 처리합니다.

## 빠른 시작

### macOS/Linux (this fork)

```bash
git clone --branch main https://github.com/Ualker/codex-hud.git
cd codex-hud
./bin/codex-hud-install

# 셸을 새로고침한 후 입력:
codex
```

### Codex 입력창 아래에 표시하기

`codex-hud --native` 또는 `codex-hud --native resume`을 실행하면 해당 세션에서만 MCP 상태 표시줄을 사용합니다. tmux 창을 나누거나 설정 파일을 변경할 필요가 없습니다. [화면 예시](./doc/fig/native.svg)와 [설정](./docs/CONFIGURATION.md)을 참고하세요.

기존 tmux 세션에서 입력란을 비운 뒤 접두 키를 놓고 `Shift+N`을 누르면 표시를 전환할 수 있습니다. 처음 전환할 때 MCP 서버를 등록하고 기존 기본 설정을 유지합니다. [자세히](./docs/CONFIGURATION.md#hot-switch)

### 관리 명령어

첫 설치 후 다음 명령어가 셸에 추가됩니다:

| 명령어 | 설명 |
|--------|------|
| `codex-hud-sync` | 현재 체크아웃을 다시 빌드하고 별칭 갱신 |
| `codex-hud-upgrade` | 현재 추적 브랜치를 격리 빌드한 뒤 성공하면 fast-forward하고 별칭 갱신 |
| `codex-hud-uninstall` | HUD pane과 등록을 제거하고 기본 pane은 유지 |
| `codex-hud --doctor --strict [--json]` | 현재 tmux 서버, 설치 경로 및 Codex 데이터 범위의 HUD를 검사합니다. 문제가 있거나 검사할 HUD가 없으면 종료 코드 1을 반환합니다 |

## HUD에 무엇이 표시되나요?

```
[gpt-5.4 xhigh] █████░░░░ 45% │ my-project git:(main ●) │ 12m
3 extensions | 5 skills | 2 hooks | 2 AGENTS.md | Approval: ask for approval | Fast: on | Sandbox: ws-write
Ctx: ████░░░░ 45% (50.2K/128K) | Tokens: 50.2K | (in: 35.0K, cache: 5.0K, out: 15.2K) | ↻2
Dir: ~/my-project | Session: abc12345 | CLI: 0.4.2
◐ exec_command: npm test @my-project 1.4s | ✗ exec_command: rg … 48ms exit 1
◐ codex_cli_explore 2m14s ↳2
```

| 행 | 내용 |
|----|------|
| **헤더** | 모델 + effort, context 바, 프로젝트명, git 브랜치, 세션 타이머 |
| **환경** | 설정/MCP/skill/hook 수, 명령 파일, 런타임 승인/샌드박스, Fast 모드 |
| **Tokens** | 총 token (입력/cache/출력 내역), context 채움률, compact 횟수 |
| **Session** | 작업 디렉토리, Session ID, CLI 버전. plan과 완료된 tool 이력보다 먼저 표시 |
| **활동** | 정제된 실행 중 도구 세부 정보, 소요 시간/종료 코드 또는 백그라운드 session 결과, 최근 도구 이력, 활성 subagent |

도구 activity는 기본적으로 한 줄만 사용합니다. 명령과 patch 대상은 표시 전에 정제되고 길이가 제한되며, 원시 stdout/stderr와 원시 도구 인수는 저장하거나 표시하지 않습니다.

초기 높이는 터미널 높이의 1/6(5–12행)이며 좁은 창에서는 최대 3행을 추가합니다. 자동 조절 하한은 표준 4행, 공존 2행, 개요 5행입니다. 다시 연결하거나 `--reload` 할 때는 새 `CODEX_HUD_HEIGHT` 설정, 수동 조절, 저장된 고정 높이 순으로 적용합니다.

### Subagent activity

확장 모드는 보이는 각 직접 자식마다 icon-first 행 하나를 표시합니다. 예: `◐ codex_cli_explore 2m14s ↳2`. 이름은 typed agent path의 마지막 부분이며, `↳N`은 모든 깊이에서 보이는 활성 하위 항목 수입니다. turn이 완료되거나 abort되면 즉시 사라지지만, 활성 하위 항목이 남아 있으면 직접 자식 집계 행은 유지됩니다. authoritative rollout 또는 metadata 추적에 실패하면 `✗ <name> tracking error`를 표시하고, 복구될 때까지 같은 typed child path만 다시 시도합니다.

compact 모드는 `Agents: N`을 표시합니다. `N`은 확장 모드의 직접 자식 행 수가 아니라 root가 소유한 전체 트리에서 보이는 agent node 수입니다. 멀티 세션 개요는 해당 activity가 소유 root session에 이미 표시되므로 typed subagent session을 제외합니다.

`CODEX_HUD_AGENT_INACTIVITY_TIMEOUT_MS`는 running turn의 비활성 창을 제어합니다. 기본값은 `900000` ms(15분)이며 밀리초 단위의 양의 safe integer만 허용합니다. 빈 값, 잘못된 값, 0, 음수, 소수 또는 unsafe integer는 시작 시 오류로 종료됩니다. 이 timeout은 오래된 표시만 숨기며 agent를 중단하지 않고 hung 또는 crash를 증명할 수 없습니다. `starting`과 `tracking error`는 timeout되지 않습니다.

## 사용법

```bash
codex                        # HUD와 함께 실행
codex --model gpt-5          # Codex CLI 인수 전달
codex "help me debug this"   # 프롬프트 포함
cx                           # codex의 짧은 별칭
codex-resume                 # 이전 세션 재개
```

<details>
<summary>추가 명령어</summary>

```bash
codex-hud --kill             # 현재 디렉토리의 세션 종료
codex-hud --list             # 모든 HUD 세션 목록
codex-hud --attach           # 기존 세션에 연결
codex-hud --new-session      # 새 세션 강제 생성
codex-hud --self-check       # 환경 진단 실행
```

</details>

## 설정

### 환경 변수

| 변수 | 기본값 | 설명 |
|------|--------|------|
| `CODEX_HUD_POSITION` | `bottom` | HUD 패인 위치 (`top` / `bottom`) |
| `CODEX_HUD_HEIGHT` | 자동 `5–12` | 터미널 높이의 1/6 또는 명시한 고정 행 수 |
| `CODEX_HUD_MOUSE` | `1` | 마우스/트랙패드 스크롤 활성화 |

<details>
<summary>모든 환경 변수</summary>

| 변수 | 기본값 | 설명 |
|------|--------|------|
| `CODEX_HUD_HEIGHT_AUTO` | 자동 높이: `1`, 명시 높이: `0` | 좁은 pane에서 최대 3행 추가 |
| `CODEX_HUD_HEIGHT_MIN` | `auto` | 레이아웃별 하한 또는 지정한 행 수 |
| `CODEX_HUD_HEIGHT_MAX` | `12` | 자동 모드 최대 높이. 가능한 경우 Codex에 4줄, 구분선에 1줄을 남깁니다 |
| `CODEX_HUD_AUTO_ATTACH` | `0` | Codex 인수가 있어도 같은 디렉토리에서 가장 오래된 연결 해제 세션부터 재사용 (연결 중이거나 예약된 세션 제외) |
| `CODEX_HUD_ALTERNATE_SCREEN` | `0` | codex 패인의 tmux alternate-screen |
| `CODEX_HUD_BIND_TOGGLE` | `auto` | 기존 tmux `Prefix+H` 키 설정을 유지합니다. `1`은 덮어쓰기를 허용하고 `0`은 설치를 건너뜁니다 |
| `CODEX_HUD_HIDE_TITLES` | `0` | `1`은 자동 제목을 숨기고 수동 라벨은 표시합니다. 재연결 시 숨김 상태를 확인할 수 없으면 `CODEX_HUD_HIDE_TITLES=1 codex-hud --reload --target SESSION_NAME`으로 해당 HUD를 갱신하세요 |
| `CODEX_HUD_CLEAR_SCROLLBACK` | `0` | 첫 렌더링 시 스크롤백 초기화 |
| `CODEX_HUD_AGENT_INACTIVITY_TIMEOUT_MS` | `900000` | running agent 표시 timeout; 양의 safe integer 밀리초 값만 허용 |
| `CODEX_HUD_CWD` | (미설정) | 작업 디렉토리 재정의 |
| `CODEX_HOME` | `~/.codex` | Codex 홈 디렉토리 |
| `CODEX_SESSIONS_PATH` | (미설정) | sessions 디렉토리 재정의 |

</details>

### config.toml

HUD는 `CODEX_HOME/config.toml`에서 설정을 읽습니다:

```toml
model = "gpt-5.2-codex"
approval_policy = "on-request"
sandbox_mode = "workspace-write"

[mcp_servers.my-server]
command = ["node", "server.js"]
enabled = true
```

## 지원 시스템

| 플랫폼 | 상태 |
|--------|------|
| Linux | 지원됨 |
| macOS (Apple Silicon) | 지원됨 |
| macOS (Intel) | 테스트 대기 |
| Windows (WSL) | 이 포크에서는 미검증 |

## 개발

```bash
npm ci && npm run build   # 빌드
npm run dev                    # 감시 모드
node dist/index.js             # HUD 직접 실행
```

## 변경 이력

| 날짜 | 변경 사항 |
|------|-----------|
| 2026-08-04 | targets 모드에서 실행 명령 헤드 표시, parse-queue/손상 라인 프리즈 수정, chokidar 5 watcher 복구, 세션 프로브 비동기화, OSC 8 하이퍼링크 |
| 2026-07-12 | authoritative subagent activity, timeout 의미, 개요 필터링을 문서화 |
| 2026-04-09 | 빠른 설치/동기화/업그레이드/제거 명령어 추가 |
| 2026-04-09 | HUD 세션을 tmux 패인에 바인딩; reasoning effort 표시 |
| 2026-02-09 | 리사이즈 후 메인 패인 포커스 수정; 마우스 스크롤 기본값 개선 |
| 2026-02-09 | 세션 연결 기본값 및 스크롤백 설정 업데이트 |

## 라이선스

MIT

## 크레딧

Jarrod Watts의 [claude-hud](https://github.com/jarrodwatts/claude-hud)에서 영감을 받았습니다. [OpenAI Codex CLI](https://github.com/openai/codex)를 위해 제작되었습니다.
