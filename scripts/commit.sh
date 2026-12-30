#!/usr/bin/env bash
# ==============================================================================
# Conventional Commits 规范化提交助手 (支持交互式与非交互式/AI自动化调用)
#
# 引导开发者或自动化脚本按规范组装提交信息，提供变更预览、类型校验与一键推送。
#
# @author Ateng
# @since 2026-12-30
# ==============================================================================

set -eo pipefail

if [ -t 1 ]; then
  COLOR_RESET="\033[0m"
  COLOR_BOLD="\033[1m"
  COLOR_GREEN="\033[32m"
  COLOR_BLUE="\033[34m"
  COLOR_YELLOW="\033[33m"
  COLOR_RED="\033[31m"
  COLOR_CYAN="\033[36m"
else
  COLOR_RESET=""
  COLOR_BOLD=""
  COLOR_GREEN=""
  COLOR_BLUE=""
  COLOR_YELLOW=""
  COLOR_RED=""
  COLOR_CYAN=""
fi

log_info() { printf "%b[INFO]%b %s\n" "${COLOR_BLUE}" "${COLOR_RESET}" "$1"; }
log_success() { printf "%b[SUCCESS]%b %s\n" "${COLOR_GREEN}" "${COLOR_RESET}" "$1"; }
log_warn() { printf "%b[WARN]%b %s\n" "${COLOR_YELLOW}" "${COLOR_RESET}" "$1" >&2; }
log_error() { printf "%b[ERROR]%b %s\n" "${COLOR_RED}" "${COLOR_RESET}" "$1" >&2; }

CLI_TYPE=""
CLI_SCOPE=""
CLI_MSG=""
CLI_BREAKING=false
CLI_STAGE_ALL=false
CLI_PUSH=false
CLI_REBASE=false
AUTO_CONFIRM=false
IS_NON_INTERACTIVE=false
DRY_RUN=false
CLI_BODY=""
CLI_ITEMS=()
CLI_CLOSES=()
CLI_REFS=()

show_help() {
  printf "%b\n" "用法: bash scripts/commit.sh [选项]"
  printf "%b\n" ""
  printf "%b\n" "选项说明 (支持交互向导与非交互式/AI自动化调用):"
  printf "%b\n" "  -t, --type <type>       提交类型 (feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)"
  printf "%b\n" "  -s, --scope <scope>     可选影响范围 (推荐: shell, bridge, rust, ui, ci, docs)"
  printf "%b\n" "  -m, --message <msg>     提交描述 / 标题 (必填，简明扼要)"
  printf "%b\n" "  -l, --item <text>       详细改动条目说明 (可多次传入)"
  printf "%b\n" "  -d, --detail, --body <text> 详细正文描述"
  printf "%b\n" "  -c, --close, --closes <issues> 关联并关闭的 Issue 编号"
  printf "%b\n" "  -i, --issue, --ref, --refs <issues> 仅关联引用的 Issue 编号"
  printf "%b\n" "  -b, --breaking          标记为破坏性更新"
  printf "%b\n" "  -n, --dry-run           演练模式"
  printf "%b\n" "  -a, --all               自动暂存全部变动"
  printf "%b\n" "  -p, --push              提交成功后推送到当前分支远程"
  printf "%b\n" "  -r, --rebase            落后远程时允许受控变基同步"
  printf "%b\n" "  -y, --yes               跳过确认提示"
  printf "%b\n" "  -h, --help              显示帮助信息"
}

while [ $# -gt 0 ]; do
  case "$1" in
    -t|--type) CLI_TYPE="$2"; IS_NON_INTERACTIVE=true; shift 2 ;;
    -s|--scope) CLI_SCOPE="$2"; shift 2 ;;
    -m|--message) CLI_MSG="$2"; IS_NON_INTERACTIVE=true; shift 2 ;;
    -l|--item) CLI_ITEMS+=("$2"); shift 2 ;;
    -d|--detail|--body)
      if [ -n "$CLI_BODY" ]; then CLI_BODY="${CLI_BODY}"$'\n\n'"$2"; else CLI_BODY="$2"; fi
      shift 2
      ;;
    -c|--close|--closes)
      for issue in $(echo "$2" | tr ',' ' '); do
        clean_id=$(echo "$issue" | tr -d '#' | tr -d '[:space:]')
        [ -n "$clean_id" ] && CLI_CLOSES+=("$clean_id")
      done
      shift 2
      ;;
    -i|--issue|--ref|--refs)
      for issue in $(echo "$2" | tr ',' ' '); do
        clean_id=$(echo "$issue" | tr -d '#' | tr -d '[:space:]')
        [ -n "$clean_id" ] && CLI_REFS+=("$clean_id")
      done
      shift 2
      ;;
    -b|--breaking) CLI_BREAKING=true; shift ;;
    -n|--dry-run) DRY_RUN=true; shift ;;
    -a|--all) CLI_STAGE_ALL=true; shift ;;
    -p|--push) CLI_PUSH=true; shift ;;
    -r|--rebase) CLI_REBASE=true; shift ;;
    -y|--yes) AUTO_CONFIRM=true; shift ;;
    -h|--help) show_help; exit 0 ;;
    *) log_error "未知参数: $1"; exit 1 ;;
  esac
done

if ! command -v git >/dev/null 2>&1; then log_error "未检测到 git 命令。"; exit 1; fi
if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then log_error "当前目录不在 Git 仓库内。"; exit 1; fi

REPO_ROOT=$(git rev-parse --show-toplevel)
cd "$REPO_ROOT"

if [ -d ".githooks" ] && [ "$(git config core.hooksPath 2>/dev/null || echo '')" != ".githooks" ]; then
  chmod +x .githooks/* 2>/dev/null || true
  git config core.hooksPath .githooks 2>/dev/null || true
fi

GIT_USER=$(git config user.name 2>/dev/null || echo "")
GIT_EMAIL=$(git config user.email 2>/dev/null || echo "")
if [ -z "$GIT_USER" ] || [ -z "$GIT_EMAIL" ]; then
  log_error "未检测到 Git 用户身份配置，请先配置 user.name 与 user.email。"
  exit 1
fi

STATUS_OUTPUT=$(git status --porcelain)
if [ -z "$STATUS_OUTPUT" ] && [ "$DRY_RUN" = false ]; then
  log_warn "当前工作区没有任何修改，无需提交。"
  exit 0
fi

CURRENT_BRANCH=$(git rev-parse --abbrev-ref HEAD)

REMOTE_CHECKED=false
REMOTE_BRANCH_EXISTS=false
BEHIND_COUNT=0

detect_remote_status() {
  local target_branch="$1"
  [ "$REMOTE_CHECKED" = true ] && return 0
  log_info "正在预检远程分支状态 (origin/${target_branch})..."
  local fetch_output
  if fetch_output=$(GIT_SSH_COMMAND="ssh -o ConnectTimeout=5 -o BatchMode=yes" \
      git -c http.timeout=5 fetch origin "$target_branch" 2>&1); then
    REMOTE_BRANCH_EXISTS=true
  else
    if echo "$fetch_output" | grep -Eq "(couldn't find remote ref|Remote branch .* not found)"; then
      REMOTE_BRANCH_EXISTS=false
      REMOTE_CHECKED=true
      return 0
    else
      REMOTE_BRANCH_EXISTS=false
      log_warn "无法连接远程仓库: $(echo "$fetch_output" | head -n 1)"
      REMOTE_CHECKED=true
      return 1
    fi
  fi
  REMOTE_CHECKED=true
  BEHIND_COUNT=$(git rev-list "HEAD..origin/${target_branch}" --count 2>/dev/null || echo "0")
  return 0
}

if [ "$CLI_STAGE_ALL" = true ]; then
  if [ "$DRY_RUN" = false ]; then
    git add -A
  fi
elif [ "$IS_NON_INTERACTIVE" = false ] && [ "$DRY_RUN" = false ]; then
  git status --short
  if git diff --cached --quiet; then
    printf "%b当前暂存区无内容，是否暂存全部改动? [Y/n]: %b" "${COLOR_BOLD}" "${COLOR_RESET}"
    read -r STAGE_ALL_CHOICE
    case "$STAGE_ALL_CHOICE" in
      [nN]|[nN][oO]) log_warn "终止提交。"; exit 0 ;;
      *) git add -A ;;
    esac
  fi
fi

if git diff --cached --quiet && [ "$DRY_RUN" = false ]; then
  log_error "暂存区为空，请先使用 git add <path> 暂存改动。"
  exit 1
fi

VALID_TYPES="^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)$"
if [ "$IS_NON_INTERACTIVE" = true ]; then
  TYPE="$CLI_TYPE"
  if ! echo "$TYPE" | grep -Eq "$VALID_TYPES"; then
    log_error "无效提交类型: [$TYPE]"
    exit 1
  fi
  SUBJECT=$(echo "$CLI_MSG" | tr -d '\r' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
  [ -z "$SUBJECT" ] && { log_error "提交描述不能为空！"; exit 1; }
  SCOPE=$(echo "$CLI_SCOPE" | tr -d '\r' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
  BREAKING_FLAG=$([ "$CLI_BREAKING" = true ] && echo "!" || echo "")
else
  printf "请输入提交类型 (feat/fix/docs/refactor/test/build/ci/chore): "
  read -r TYPE
  if ! echo "$TYPE" | grep -Eq "$VALID_TYPES"; then
    log_error "无效提交类型: [$TYPE]"
    exit 1
  fi
  printf "请输入影响范围 Scope (可选): "
  read -r SCOPE
  printf "请输入提交描述 Subject: "
  read -r SUBJECT
  [ -z "$SUBJECT" ] && { log_error "提交描述不能为空！"; exit 1; }
  BREAKING_FLAG=""
fi

if [ -n "$SCOPE" ]; then
  COMMIT_HEADER="${TYPE}(${SCOPE})${BREAKING_FLAG}: ${SUBJECT}"
else
  COMMIT_HEADER="${TYPE}${BREAKING_FLAG}: ${SUBJECT}"
fi

COMMIT_BODY="$CLI_BODY"
if [ ${#CLI_ITEMS[@]} -gt 0 ]; then
  ITEMS_BLOCK=""
  for item in "${CLI_ITEMS[@]}"; do
    ITEMS_BLOCK="${ITEMS_BLOCK:+${ITEMS_BLOCK}$'\n'}- ${item}"
  done
  COMMIT_BODY="${COMMIT_BODY:+${COMMIT_BODY}$'\n\n'}${ITEMS_BLOCK}"
fi

TRAILERS_BLOCK=""
for id in "${CLI_CLOSES[@]}"; do
  TRAILERS_BLOCK="${TRAILERS_BLOCK:+${TRAILERS_BLOCK}$'\n'}Closes #${id}"
done
for id in "${CLI_REFS[@]}"; do
  TRAILERS_BLOCK="${TRAILERS_BLOCK:+${TRAILERS_BLOCK}$'\n'}Refs #${id}"
done
if [ -n "$TRAILERS_BLOCK" ]; then
  COMMIT_BODY="${COMMIT_BODY:+${COMMIT_BODY}$'\n\n'}${TRAILERS_BLOCK}"
fi

printf "%b\n" "${COLOR_GREEN}${COMMIT_HEADER}${COLOR_RESET}"
[ -n "$COMMIT_BODY" ] && printf "\n%s\n" "$COMMIT_BODY"

if [ "$DRY_RUN" = true ]; then
  log_success "演练模式完成，未执行实际提交。"
  exit 0
fi

if [ "$AUTO_CONFIRM" = false ] && [ -t 0 ]; then
  printf "确认提交? [Y/n]: "
  read -r CONFIRM
  case "$CONFIRM" in
    [nN]|[nN][oO]) log_warn "已取消提交。"; exit 0 ;;
  esac
fi

if [ -n "$COMMIT_BODY" ]; then
  git commit -m "$COMMIT_HEADER" -m "$COMMIT_BODY"
else
  git commit -m "$COMMIT_HEADER"
fi
log_success "代码提交成功！"

if [ "$CLI_PUSH" = true ]; then
  detect_remote_status "$CURRENT_BRANCH" || exit 1
  if [ "$REMOTE_BRANCH_EXISTS" = true ] && [ "$BEHIND_COUNT" -gt 0 ]; then
    if [ "$CLI_REBASE" = true ]; then
      git pull --rebase origin "$CURRENT_BRANCH" || { git rebase --abort >/dev/null 2>&1 || true; exit 1; }
    else
      log_error "本地分支落后于远端 (${BEHIND_COUNT})，请追加 -r 或手动变基后再推。"
      exit 1
    fi
  fi
  if [ "$REMOTE_BRANCH_EXISTS" = false ]; then
    git push -u origin "$CURRENT_BRANCH"
  else
    git push origin "$CURRENT_BRANCH"
  fi
  log_success "推送成功！"
fi
