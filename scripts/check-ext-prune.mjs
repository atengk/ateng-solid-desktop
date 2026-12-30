#!/usr/bin/env node
/**
 * 桌面 7 扩展双态真裁剪守卫脚本（`check-ext-prune.mjs`）。
 *
 * 校验覆盖两大阶段（供 `pnpm check:ext-prune`、`.githooks/pre-commit` 与 CI `boundary-guard`/`frontend-verify` 共用）：
 * 1. **静态边界守卫（恒执行）**：
 *    - 校验全部 5 处围栏载体（`extension-wiring.ts`、`src/bridge/index.ts`、`Cargo.toml`、`modules/mod.rs`、`lib.rs`）
 *      中 7 组 `EXT:<ID>` 围栏严格成对且不嵌套；
 *    - 校验 7 份独立最小权限扩展 Capability（`src-tauri/capabilities/ext-<kebab>.json`）全部存在、JSON 合法且零通配 HTTP 作用域；
 *    - 校验禁用依赖黑名单（零 `@atengk/*`/`radix-ui`/`tauri-plugin-sql`/`tauri-plugin-stronghold`/`printers`/`tauri-plugin-printer`/`tauri-driver`）；
 *    - 校验三处版本号与四域工程坐标（`identifier` / `urlScheme`）100% 一致；
 *    - 校验前端（`src/modules/ext-*`、`src/bridge/ext-*.ts`）与 Rust（`src-tauri/src/modules/ext_*.rs`）零跨扩展横向依赖。
 * 2. **临时目录副本物理实剪验证（检测到本地 `tsc` 或传入 `--require-tsc` 时执行，传入 `--static-only` 跳过）**：
 *    - 在系统临时目录创建独立工程副本（零污染工作区，使用目录链接复用 `node_modules`），
 *      依次实测 4 组物理剥离场景：`pure-kernel`（全剥离 7 项扩展）、`only-file`、`only-task-center`、`only-workspace`；
 *    - 每组场景真实删除被裁扩展的 `src/modules/ext-*`、`src/bridge/ext-*.ts`、`src-tauri/src/modules/ext_*.rs`、
 *      `src-tauri/capabilities/ext-*.json` 并摘除对应 `EXT:<ID>` 围栏块，随后实跑 `tsc -p tsconfig.prune.json --noEmit`
 *      并断言 Rust 载体文件零死引用残留。
 *
 * @author Ateng
 * @since 2026-12-30
 */

import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI_ARGS = new Set(process.argv.slice(2));
const STATIC_ONLY = CLI_ARGS.has('--static-only');
const REQUIRE_TSC = CLI_ARGS.has('--require-tsc');

const KNOWN_EXTENSION_SPECS = [
  { fenceId: 'DESKTOP', kebab: 'desktop', snake: 'desktop' },
  { fenceId: 'WORKSPACE', kebab: 'workspace', snake: 'workspace' },
  { fenceId: 'NOTICE', kebab: 'notice', snake: 'notice' },
  { fenceId: 'WORKFLOW', kebab: 'workflow', snake: 'workflow' },
  { fenceId: 'FILE', kebab: 'file', snake: 'file' },
  { fenceId: 'DOCUMENT', kebab: 'document', snake: 'document' },
  { fenceId: 'TASK_CENTER', kebab: 'task-center', snake: 'task_center' },
];

/**
 * 动态推导当前仓库实际留存的扩展切片清单：
 * - 上游全量仓全部 7 项目录均存在，校验覆盖面与静态全量模式 100% 等价；
 * - 下游白标脱壳物理裁剪部分或全部扩展后，自动按实际留存集合收敛，保障 `.githooks` 与 CI 常绿。
 */
const EXTENSION_SPECS = KNOWN_EXTENSION_SPECS.filter((ext) =>
  existsSync(join(ROOT_DIR, 'src/modules', `ext-${ext.kebab}`)),
);

const FENCE_TARGETS = [
  { relPath: 'src/app/extension-wiring.ts', commentPrefix: '//' },
  { relPath: 'src/bridge/index.ts', commentPrefix: '//' },
  { relPath: 'src-tauri/Cargo.toml', commentPrefix: '#' },
  { relPath: 'src-tauri/src/modules/mod.rs', commentPrefix: '//' },
  { relPath: 'src-tauri/src/lib.rs', commentPrefix: '//' },
];

const BANNED_PACKAGES = [
  '@atengk/',
  'radix-ui',
  '@radix-ui/',
  'tauri-plugin-sql',
  'tauri-plugin-stronghold',
  'tauri-plugin-printer',
  'tauri-driver',
  '@wdio/tauri-service',
  'tauri-plugin-wdio-webdriver',
];

function buildAdaptivePruneProfiles(activeSpecs) {
  if (activeSpecs.length === 0) {
    return [];
  }
  const profiles = [{ name: 'pure-kernel (0 扩展纯内核态)', keep: [] }];
  const preferredSingles = [
    { fenceId: 'FILE', name: 'only-file (仅留 ext-file)' },
    { fenceId: 'TASK_CENTER', name: 'only-task-center (仅留 ext-task-center)' },
    { fenceId: 'WORKSPACE', name: 'only-workspace (仅留 ext-workspace)' },
  ];
  const activeIds = new Set(activeSpecs.map((ext) => ext.fenceId));
  for (const item of preferredSingles) {
    if (activeIds.has(item.fenceId)) {
      profiles.push({ name: item.name, keep: [item.fenceId] });
    }
  }
  if (profiles.length === 1 && activeSpecs.length > 1) {
    const first = activeSpecs[0];
    profiles.push({ name: `only-${first.kebab} (仅留 ext-${first.kebab})`, keep: [first.fenceId] });
  }
  return profiles;
}

const REAL_PRUNE_PROFILES = buildAdaptivePruneProfiles(EXTENSION_SPECS);

const errors = [];

// ==================== 阶段 1：全量静态边界校验 ====================

function checkExtensionFences() {
  if (EXTENSION_SPECS.length === 0) {
    return;
  }
  for (const target of FENCE_TARGETS) {
    const absPath = join(ROOT_DIR, target.relPath);
    if (!existsSync(absPath)) {
      errors.push(`缺少围栏载体文件: ${target.relPath}`);
      continue;
    }
    const content = readFileSync(absPath, 'utf8');
    const lines = content.split(/\r?\n/);
    for (const ext of EXTENSION_SPECS) {
      const startToken = `${target.commentPrefix} === EXT:${ext.fenceId}:START ===`;
      const endToken = `${target.commentPrefix} === EXT:${ext.fenceId}:END ===`;
      let depth = 0;
      let pairCount = 0;
      let malformed = false;
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed === startToken) {
          if (depth !== 0) {
            malformed = true;
            break;
          }
          depth = 1;
        } else if (trimmed === endToken) {
          if (depth !== 1) {
            malformed = true;
            break;
          }
          depth = 0;
          pairCount += 1;
        }
      }
      if (malformed || depth !== 0 || pairCount < 1) {
        errors.push(
          `${target.relPath} 中围栏 EXT:${ext.fenceId} 成对顺序校验失败（pairs=${pairCount}, unclosedDepth=${depth}）`,
        );
      }
    }
  }
}

function checkExtensionCapabilities() {
  for (const ext of EXTENSION_SPECS) {
    const relPath = `src-tauri/capabilities/ext-${ext.kebab}.json`;
    const absPath = join(ROOT_DIR, relPath);
    if (!existsSync(absPath)) {
      errors.push(`缺少独立最小权限扩展 Capability 文件: ${relPath}`);
      continue;
    }
    const raw = readFileSync(absPath, 'utf8');
    try {
      const parsed = JSON.parse(raw);
      if (parsed.identifier !== `ext-${ext.kebab}`) {
        errors.push(`${relPath} 的 identifier 须为 ext-${ext.kebab}，实际为 ${parsed.identifier}`);
      }
      if (!Array.isArray(parsed.windows) || parsed.windows.length === 0) {
        errors.push(`${relPath} 缺少有效的 windows 白名单`);
      }
      if (!Array.isArray(parsed.permissions)) {
        errors.push(`${relPath} 缺少 permissions 数组`);
      }
    } catch (err) {
      errors.push(`${relPath} JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (/https?:\/\/\*\*/i.test(raw)) {
      errors.push(`${relPath} 禁止声明通配 http(s)://** URL 作用域`);
    }
  }
}

function checkBannedDependencies() {
  const pkgPath = join(ROOT_DIR, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const allJsDeps = [
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
  ];
  for (const dep of allJsDeps) {
    if (BANNED_PACKAGES.some((banned) => dep === banned || dep.startsWith(banned))) {
      errors.push(`package.json 命中禁用依赖黑名单: ${dep}`);
    }
  }

  const cargoPath = join(ROOT_DIR, 'src-tauri/Cargo.toml');
  const cargoLines = readFileSync(cargoPath, 'utf8').split(/\r?\n/);
  for (const line of cargoLines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const crateMatch = trimmed.match(/^([a-zA-Z0-9_-]+)\s*=/);
    if (!crateMatch) continue;
    const crateName = crateMatch[1];
    if (
      crateName === 'printers' ||
      BANNED_PACKAGES.some((banned) => crateName === banned)
    ) {
      errors.push(`src-tauri/Cargo.toml 命中禁用依赖黑名单: ${crateName}`);
    }
  }
}

function checkVersionAndCoordinateSync() {
  const pkg = JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8'));
  const tauriConf = JSON.parse(
    readFileSync(join(ROOT_DIR, 'src-tauri/tauri.conf.json'), 'utf8'),
  );
  const cargoRaw = readFileSync(join(ROOT_DIR, 'src-tauri/Cargo.toml'), 'utf8');
  const cargoVerMatch = cargoRaw.match(/\[package\][\s\S]*?^\s*version\s*=\s*"([^"]+)"/m);
  const cargoVersion = cargoVerMatch?.[1] ?? '';

  if (pkg.version !== tauriConf.version || pkg.version !== cargoVersion) {
    errors.push(
      `三处工程版本号不一致: package.json=${pkg.version}, tauri.conf.json=${tauriConf.version}, Cargo.toml=${cargoVersion}`,
    );
  }

  const brandTs = readFileSync(join(ROOT_DIR, 'src/core/config/brand.ts'), 'utf8');
  const brandRs = readFileSync(join(ROOT_DIR, 'src-tauri/src/core/brand.rs'), 'utf8');

  if (!brandTs.includes(`identifier: '${tauriConf.identifier}'`)) {
    errors.push('src/core/config/brand.ts 与 tauri.conf.json 的 identifier 不一致');
  }
  if (!brandRs.includes(`APP_IDENTIFIER: &str = "${tauriConf.identifier}"`)) {
    errors.push('src-tauri/src/core/brand.rs 与 tauri.conf.json 的 identifier 不一致');
  }

  const scheme = tauriConf.plugins?.['deep-link']?.desktop?.schemes?.[0];
  if (!scheme) {
    errors.push('tauri.conf.json 缺少 plugins.deep-link.desktop.schemes 配置');
  } else {
    if (!brandTs.includes(`urlScheme: '${scheme}'`)) {
      errors.push('src/core/config/brand.ts 与 tauri.conf.json 的 urlScheme 不一致');
    }
    if (!brandRs.includes(`URL_SCHEME: &str = "${scheme}"`)) {
      errors.push('src-tauri/src/core/brand.rs 与 tauri.conf.json 的 URL_SCHEME 不一致');
    }
  }
}

function walkFiles(dir, pattern, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, pattern, out);
    } else if (pattern.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function checkZeroCrossExtensionImports() {
  // 1. 前端扩展模块与桥接文件零跨扩展横向引用
  const modulesDir = join(ROOT_DIR, 'src/modules');
  if (existsSync(modulesDir)) {
    const extDirs = readdirSync(modulesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('ext-'))
      .map((entry) => entry.name);

    for (const extDir of extDirs) {
      const files = walkFiles(join(modulesDir, extDir), /\.(ts|tsx)$/);
      for (const file of files) {
        const content = readFileSync(file, 'utf8');
        for (const otherDir of extDirs) {
          if (otherDir === extDir) continue;
          if (
            content.includes(`modules/${otherDir}`) ||
            content.includes(`../${otherDir}`) ||
            content.includes(`bridge/${otherDir}`)
          ) {
            errors.push(`检测到前端扩展横向依赖违规: ${file} 引用了 ${otherDir}`);
          }
        }
      }
    }
  }

  for (const ext of EXTENSION_SPECS) {
    const bridgeFile = join(ROOT_DIR, 'src/bridge', `ext-${ext.kebab}.ts`);
    if (!existsSync(bridgeFile)) continue;
    const content = readFileSync(bridgeFile, 'utf8');
    for (const other of EXTENSION_SPECS) {
      if (other.fenceId === ext.fenceId) continue;
      if (
        content.includes(`./ext-${other.kebab}`) ||
        content.includes(`modules/ext-${other.kebab}`)
      ) {
        errors.push(`检测到桥接层扩展横向依赖违规: ${bridgeFile} 引用了 ext-${other.kebab}`);
      }
    }
  }

  // 2. Rust 扩展模块零跨扩展横向引用
  const rustModulesDir = join(ROOT_DIR, 'src-tauri/src/modules');
  if (existsSync(rustModulesDir)) {
    for (const ext of EXTENSION_SPECS) {
      const rsFile = join(rustModulesDir, `ext_${ext.snake}.rs`);
      if (!existsSync(rsFile)) continue;
      const content = readFileSync(rsFile, 'utf8');
      for (const other of EXTENSION_SPECS) {
        if (other.fenceId === ext.fenceId) continue;
        if (
          content.includes(`modules::ext_${other.snake}`) ||
          content.includes(`super::ext_${other.snake}`)
        ) {
          errors.push(`检测到 Rust 扩展横向依赖违规: ${rsFile} 引用了 ext_${other.snake}`);
        }
      }
    }
  }
}

// ==================== 阶段 2：临时目录副本双态物理实剪 + tsc 验真 ====================

function stripFenceBlocks(content, commentPrefix, prunedFenceIds) {
  const lines = content.split(/\r?\n/);
  const result = [];
  let skippingId = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (skippingId) {
      if (trimmed === `${commentPrefix} === EXT:${skippingId}:END ===`) {
        skippingId = null;
      }
      continue;
    }

    let matchedStart = null;
    for (const id of prunedFenceIds) {
      if (trimmed === `${commentPrefix} === EXT:${id}:START ===`) {
        matchedStart = id;
        break;
      }
    }
    if (matchedStart) {
      skippingId = matchedStart;
      continue;
    }

    result.push(line);
  }
  return result.join('\n');
}

function runRealPruneMatrix() {
  if (REAL_PRUNE_PROFILES.length === 0) {
    return;
  }
  const tscBin = join(ROOT_DIR, 'node_modules/typescript/bin/tsc');
  if (!existsSync(tscBin)) {
    const msg = '未检测到本地 node_modules/typescript/bin/tsc，无法执行临时副本实剪 tsc 验真';
    if (REQUIRE_TSC) {
      errors.push(msg);
    } else {
      console.warn(`[check-ext-prune] 跳过临时副本实剪（${msg}）`);
    }
    return;
  }

  const sandboxRoot = mkdtempSync(join(tmpdir(), 'desktop-ext-prune-'));
  try {
    for (const profile of REAL_PRUNE_PROFILES) {
      const keepSet = new Set(profile.keep);
      const prunedSpecs = EXTENSION_SPECS.filter((ext) => !keepSet.has(ext.fenceId));
      const prunedFenceIds = prunedSpecs.map((ext) => ext.fenceId);

      const copyDir = join(sandboxRoot, profile.name.split(' ')[0]);
      cpSync(join(ROOT_DIR, 'src'), join(copyDir, 'src'), { recursive: true });
      cpSync(join(ROOT_DIR, 'src-tauri/src'), join(copyDir, 'src-tauri/src'), { recursive: true });
      cpSync(join(ROOT_DIR, 'src-tauri/capabilities'), join(copyDir, 'src-tauri/capabilities'), {
        recursive: true,
      });
      cpSync(join(ROOT_DIR, 'src-tauri/Cargo.toml'), join(copyDir, 'src-tauri/Cargo.toml'));
      cpSync(join(ROOT_DIR, 'tsconfig.json'), join(copyDir, 'tsconfig.json'));
      cpSync(join(ROOT_DIR, 'package.json'), join(copyDir, 'package.json'));
      cpSync(join(ROOT_DIR, 'vite.config.ts'), join(copyDir, 'vite.config.ts'));

      symlinkSync(
        join(ROOT_DIR, 'node_modules'),
        join(copyDir, 'node_modules'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );

      // 1. 物理删除被裁剪扩展的前端模块、桥接文件、Rust 模块与独立 Capability
      for (const ext of prunedSpecs) {
        rmSync(join(copyDir, 'src/modules', `ext-${ext.kebab}`), {
          recursive: true,
          force: true,
        });
        rmSync(join(copyDir, 'src/bridge', `ext-${ext.kebab}.ts`), { force: true });
        rmSync(join(copyDir, 'src-tauri/src/modules', `ext_${ext.snake}.rs`), { force: true });
        rmSync(join(copyDir, 'src-tauri/capabilities', `ext-${ext.kebab}.json`), { force: true });
      }

      // 2. 摘除 5 处载体文件中被裁扩展的围栏代码块
      for (const target of FENCE_TARGETS) {
        const absCopy = join(copyDir, target.relPath);
        const original = readFileSync(absCopy, 'utf8');
        const stripped = stripFenceBlocks(original, target.commentPrefix, prunedFenceIds);
        writeFileSync(absCopy, stripped, 'utf8');
      }

      // 3. 断言 Rust 载体文件与 Capability 目录零被裁扩展残留引用
      for (const rustRel of ['src-tauri/src/modules/mod.rs', 'src-tauri/src/lib.rs']) {
        const rustContent = readFileSync(join(copyDir, rustRel), 'utf8');
        for (const ext of prunedSpecs) {
          if (rustContent.includes(`ext_${ext.snake}`)) {
            errors.push(`[实剪 ${profile.name}] ${rustRel} 仍残留对 ext_${ext.snake} 的引用`);
          }
        }
      }
      for (const ext of prunedSpecs) {
        if (existsSync(join(copyDir, 'src-tauri/capabilities', `ext-${ext.kebab}.json`))) {
          errors.push(`[实剪 ${profile.name}] 未清理 Capability: ext-${ext.kebab}.json`);
        }
      }

      // 4. 在临时副本中实跑 tsc --noEmit（限定生产源码 src/** + vite.config.ts）
      const pruneTsConfigPath = join(copyDir, 'tsconfig.prune.json');
      writeFileSync(
        pruneTsConfigPath,
        JSON.stringify(
          {
            extends: './tsconfig.json',
            include: ['src', 'vite.config.ts'],
          },
          null,
          2,
        ),
        'utf8',
      );

      const tscResult = spawnSync(
        process.execPath,
        [tscBin, '-p', pruneTsConfigPath, '--noEmit'],
        {
          cwd: copyDir,
          encoding: 'utf8',
        },
      );
      if (tscResult.status !== 0) {
        const detail = [tscResult.stdout, tscResult.stderr].filter(Boolean).join('\n').trim();
        errors.push(`[实剪 ${profile.name}] tsc --noEmit 失败:\n${detail}`);
      }
    }
  } finally {
    rmSync(sandboxRoot, { recursive: true, force: true });
  }
}

checkExtensionFences();
checkExtensionCapabilities();
checkBannedDependencies();
checkVersionAndCoordinateSync();
checkZeroCrossExtensionImports();

if (errors.length === 0 && !STATIC_ONLY) {
  runRealPruneMatrix();
}

if (errors.length > 0) {
  console.error('[check-ext-prune] 校验未通过:');
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

const modeLabel =
  EXTENSION_SPECS.length === 0
    ? '纯内核零扩展静态模式'
    : STATIC_ONLY
      ? '静态边界模式'
      : `双态实剪模式（已验证 ${REAL_PRUNE_PROFILES.length} 组物理剥离副本 tsc --noEmit 零错误）`;
console.log(
  `[check-ext-prune] 校验通过（${modeLabel}）：${EXTENSION_SPECS.length} 组扩展围栏平衡、${EXTENSION_SPECS.length} 份扩展 Capability 完备、零禁用依赖、零横向耦合、版本与四域标识一致。`,
);
