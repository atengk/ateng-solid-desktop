#!/usr/bin/env bash
# ==============================================================================
# ateng-solid-desktop 全生命周期发版防呆脚本 (Release Automation Script)
#
# 提供严谨的前置自检 (Pre-flight)、语义化版本推导、演练模式与三文件原子升版钩子：
# 同步更新 package.json、src-tauri/tauri.conf.json 与 src-tauri/Cargo.toml（含可选 Cargo.lock）。
#
# @author Ateng
# @since 2026-12-30
# ==============================================================================

set -eo pipefail

# 三文件原子升版钩子（Node 22+ 跨平台执行，零 sed 兼容性隐患）
custom_bump_version() {
  local RAW_VERSION="$1"
  if ! command -v node >/dev/null 2>&1; then
    log_error "未检测到 node 命令（发版原子升版钩子需要 Node.js >= 22）。"
    exit 1
  fi

  node -e '
    const fs = require("node:fs");
    const nextVersion = process.argv[1];

    const pkgPath = "package.json";
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    pkg.version = nextVersion;
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");

    const tauriPath = "src-tauri/tauri.conf.json";
    const tauriConf = JSON.parse(fs.readFileSync(tauriPath, "utf8"));
    tauriConf.version = nextVersion;
    fs.writeFileSync(tauriPath, JSON.stringify(tauriConf, null, 2) + "\n", "utf8");

    const cargoPath = "src-tauri/Cargo.toml";
    const cargoRaw = fs.readFileSync(cargoPath, "utf8");
    const lines = cargoRaw.split(/\r?\n/);
    let inPackage = false;
    let updated = false;
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith("[")) {
        inPackage = trimmed === "[package]";
      } else if (inPackage && /^version\s*=\s*"[^"]+"/.test(trimmed)) {
        lines[i] = lines[i].replace(/^(\s*version\s*=\s*")[^"]+(")/, `$1${nextVersion}$2`);
        updated = true;
        break;
      }
    }
    if (!updated) {
      throw new Error("未在 src-tauri/Cargo.toml [package] 段找到 version 字段");
    }
    fs.writeFileSync(cargoPath, lines.join("\n"), "utf8");
  ' "$RAW_VERSION"

  if [ -f "src-tauri/Cargo.lock" ] && command -v cargo >/dev/null 2>&1; then
    cargo update --workspace --offline --manifest-path src-tauri/Cargo.toml >/dev/null 2>&1 || true
  fi
}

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

DRY_RUN=false
TARGET_VERSION=""
AUTO_CONFIRM=false

for arg in "$@"; do
  case "$arg" in
    -n|--dry-run) DRY_RUN=true ;;
    -y|--yes) AUTO_CONFIRM=true ;;
    -h|--help)
      printf "用法: bash scripts/release.sh [vX.Y.Z] [-y|--yes] [-n|--dry-run]\n"
      exit 0
      ;;
    v*) TARGET_VERSION="$arg" ;;
    *)
      if [[ "$arg" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]]; then
        TARGET_VERSION="v$arg"
      else
        log_error "无法识别的参数: $arg"
        exit 1
      fi
      ;;
  esac
done

if ! command -v git >/dev/null 2>&1; then log_error "未检测到 git 命令。"; exit 1; fi
if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then log_error "当前目录不在 Git 仓库内。"; exit 1; fi

REPO_ROOT=$(git rev-parse --show-toplevel)
cd "$REPO_ROOT"

CURRENT_BRANCH=$(git rev-parse --abbrev-ref HEAD)
if [ "$CURRENT_BRANCH" != "main" ] && [ "$CURRENT_BRANCH" != "master" ]; then
  log_error "当前处于分支 [$CURRENT_BRANCH]，严禁在非主干分支发版！请切换至 main。"
  exit 1
fi

DIRTY_FILES=$(git status --porcelain)
if [ -n "$DIRTY_FILES" ]; then
  log_error "检测到本地工作区存在未提交改动，发版前工作区必须绝对干净！"
  printf "%s\n" "$DIRTY_FILES"
  exit 1
fi

AHEAD_COUNT=0
if GIT_SSH_COMMAND="ssh -o ConnectTimeout=5 -o BatchMode=yes" git -c http.timeout=5 fetch origin >/dev/null 2>&1; then
  BEHIND_COUNT=$(git rev-list "HEAD..origin/$CURRENT_BRANCH" --count 2>/dev/null || echo "0")
  if [ "$BEHIND_COUNT" -gt 0 ]; then
    log_error "本地分支落后于 origin/$CURRENT_BRANCH ($BEHIND_COUNT 个提交)，请先同步。"
    exit 1
  fi
  AHEAD_COUNT=$(git rev-list "origin/$CURRENT_BRANCH..HEAD" --count 2>/dev/null || echo "0")
else
  log_warn "无法连接远程仓库进行同步校验，继续离线检查。"
fi

LATEST_TAG=$(git describe --tags --abbrev=0 --match "v[0-9]*" 2>/dev/null || echo "")
if [ -z "$LATEST_TAG" ]; then
  BASE_VERSION="v0.0.0"
  V_MAJOR=0; V_MINOR=0; V_PATCH=0
else
  BASE_VERSION="$LATEST_TAG"
  CLEAN_VER=$(echo "${BASE_VERSION#v}" | cut -d'-' -f1 | cut -d'+' -f1)
  V_MAJOR=$(echo "$CLEAN_VER" | cut -d'.' -f1)
  V_MINOR=$(echo "$CLEAN_VER" | cut -d'.' -f2)
  V_PATCH=$(echo "$CLEAN_VER" | cut -d'.' -f3)
fi

NEXT_PATCH="v${V_MAJOR}.${V_MINOR}.$((V_PATCH + 1))"
NEXT_MINOR="v${V_MAJOR}.$((V_MINOR + 1)).0"
NEXT_MAJOR="v$((V_MAJOR + 1)).0.0"

if [ -z "$TARGET_VERSION" ]; then
  if [ ! -t 0 ]; then
    log_error "非交互式环境下必须显式传入版本号，例如: bash scripts/release.sh v0.1.0 -y"
    exit 1
  fi
  printf "当前基准版本: %s\n  1) Patch: %s\n  2) Minor: %s\n  3) Major: %s\n  4) Custom (手动输入版本号)\n  0) 取消\n请选择 [0-4]: " \
    "$BASE_VERSION" "$NEXT_PATCH" "$NEXT_MINOR" "$NEXT_MAJOR"
  read -r CHOICE
  case "$CHOICE" in
    1) TARGET_VERSION="$NEXT_PATCH" ;;
    2) TARGET_VERSION="$NEXT_MINOR" ;;
    3) TARGET_VERSION="$NEXT_MAJOR" ;;
    4)
      printf "请输入自定义版本号 (如 v1.2.0 或 v1.2.0-rc.1): "
      read -r CUSTOM_VER
      CUSTOM_VER=$(echo "$CUSTOM_VER" | tr -d '\r' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
      if [[ "$CUSTOM_VER" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]]; then
        CUSTOM_VER="v$CUSTOM_VER"
      fi
      TARGET_VERSION="$CUSTOM_VER"
      ;;
    *) log_info "已取消发版。"; exit 0 ;;
  esac
fi

SEMVER_REGEX="^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$"
if ! echo "$TARGET_VERSION" | grep -Eq "$SEMVER_REGEX"; then
  log_error "目标版本号 [$TARGET_VERSION] 不符合 SemVer 规范！"
  exit 1
fi

if git rev-parse -q --verify "refs/tags/$TARGET_VERSION" >/dev/null 2>&1; then
  log_error "本地已存在相同标签 [$TARGET_VERSION]！"
  exit 1
fi

if GIT_SSH_COMMAND="ssh -o ConnectTimeout=5 -o BatchMode=yes" git -c http.timeout=5 ls-remote --tags origin "refs/tags/$TARGET_VERSION" 2>/dev/null | grep -q "$TARGET_VERSION"; then
  log_error "远程仓库已存在相同标签 [$TARGET_VERSION]，禁止重复发版！"
  exit 1
fi

RAW_VERSION="${TARGET_VERSION#v}"
log_info "发版目标: $TARGET_VERSION (基于 $BASE_VERSION)"

if [ "$DRY_RUN" = true ]; then
  log_success "[DRY-RUN] 演练检查通过，拟同步升版 package.json / src-tauri/tauri.conf.json / src-tauri/Cargo.toml -> $RAW_VERSION 并推送 $TARGET_VERSION。"
  exit 0
fi

if [ "$AUTO_CONFIRM" = false ] && [ -t 0 ]; then
  printf "确认发布 %s 并推送至 origin? [Y/n]: " "$TARGET_VERSION"
  read -r CONFIRM
  case "$CONFIRM" in
    [nN]|[nN][oO]) log_warn "已取消发版。"; exit 0 ;;
  esac
fi

custom_bump_version "$RAW_VERSION"

HOOK_CHANGES=$(git status --porcelain)
NEED_PUSH_BRANCH=false
if [ -n "$HOOK_CHANGES" ]; then
  git add package.json src-tauri/tauri.conf.json src-tauri/Cargo.toml
  if [ -f "src-tauri/Cargo.lock" ] && git status --porcelain src-tauri/Cargo.lock | grep -q .; then
    git add src-tauri/Cargo.lock
  fi
  git commit -m "chore(release): 发布版本 ${TARGET_VERSION}"
  NEED_PUSH_BRANCH=true
elif [ "$AHEAD_COUNT" -gt 0 ]; then
  NEED_PUSH_BRANCH=true
fi

git tag -a "$TARGET_VERSION" -m "Release $TARGET_VERSION"

if [ "$NEED_PUSH_BRANCH" = true ]; then
  if ! git push origin "$CURRENT_BRANCH" "$TARGET_VERSION"; then
    git tag -d "$TARGET_VERSION" >/dev/null 2>&1 || true
    log_error "推送分支与标签失败，已自动回滚本地标签。"
    exit 1
  fi
else
  if ! git push origin "$TARGET_VERSION"; then
    git tag -d "$TARGET_VERSION" >/dev/null 2>&1 || true
    log_error "推送标签失败，已自动回滚本地标签。"
    exit 1
  fi
fi

log_success "版本 ${TARGET_VERSION} 已成功触发发布！"
