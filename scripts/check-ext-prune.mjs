#!/usr/bin/env node
/**
 * 桌面扩展围栏平衡性、零横向依赖、禁用黑名单与四域标识一致性静态校验脚本。
 * 供本地 `pnpm check:ext-prune`、Git 钩子与 CI `boundary-guard` 共同调用。
 *
 * @author Ateng
 * @since 2026-12-30
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)));

const EXTENSION_FENCE_IDS = [
  'DESKTOP',
  'WORKSPACE',
  'NOTICE',
  'WORKFLOW',
  'FILE',
  'DOCUMENT',
  'TASK_CENTER',
];

const FENCE_TARGETS = [
  { relPath: 'src/app/extension-wiring.ts', commentPrefix: '//' },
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

const errors = [];

function checkExtensionFences() {
  for (const target of FENCE_TARGETS) {
    const absPath = join(ROOT_DIR, target.relPath);
    if (!existsSync(absPath)) {
      errors.push(`缺少围栏载体文件: ${target.relPath}`);
      continue;
    }
    const content = readFileSync(absPath, 'utf8');
    const lines = content.split(/\r?\n/);
    for (const id of EXTENSION_FENCE_IDS) {
      const startToken = `${target.commentPrefix} === EXT:${id}:START ===`;
      const endToken = `${target.commentPrefix} === EXT:${id}:END ===`;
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
          `${target.relPath} 中围栏 EXT:${id} 成对顺序校验失败（pairs=${pairCount}, unclosedDepth=${depth}）`,
        );
      }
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

function walkTsFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function checkZeroCrossExtensionImports() {
  const modulesDir = join(ROOT_DIR, 'src/modules');
  if (!existsSync(modulesDir)) return;
  const extDirs = readdirSync(modulesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('ext-'))
    .map((entry) => entry.name);

  for (const extDir of extDirs) {
    const files = walkTsFiles(join(modulesDir, extDir));
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      for (const otherDir of extDirs) {
        if (otherDir === extDir) continue;
        if (content.includes(`modules/${otherDir}`) || content.includes(`../${otherDir}`)) {
          errors.push(`检测到扩展横向依赖违规: ${file} 引用了 ${otherDir}`);
        }
      }
    }
  }
}

checkExtensionFences();
checkBannedDependencies();
checkVersionAndCoordinateSync();
checkZeroCrossExtensionImports();

if (errors.length > 0) {
  console.error('[check-ext-prune] 校验未通过:');
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `[check-ext-prune] 校验通过：${EXTENSION_FENCE_IDS.length} 组扩展围栏平衡、零禁用依赖、零横向耦合、版本与四域标识一致。`,
);
