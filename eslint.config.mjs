import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import globals from 'globals';
import tseslint from 'typescript-eslint';

/**
 * ESLint 10 严格边界守卫配置：
 * 1. 显式排除 scripts/customize/**（根仓同步的单仓脱壳工具）；
 * 2. 全局禁入 @atengk/* 与 radix-ui；
 * 3. 业务代码严禁绕过 src/bridge/** 直接导入 @tauri-apps/api 或插件。
 *
 * @author Ateng
 * @since 2026-12-30
 */
export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'coverage/**',
      'node_modules/**',
      'src-tauri/**',
      'scripts/customize/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2023,
      globals: {
        ...globals.browser,
        ...globals.es2023,
      },
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@atengk/*'],
              message: 'ateng-solid-desktop 依据 ADR-0015 永久不引入 ateng-ui (@atengk/*)。',
            },
            {
              group: ['radix-ui', '@radix-ui/*'],
              message: 'UI 无头原语唯一锁定 @base-ui/react，严禁混用 radix-ui。',
            },
            {
              group: ['@tauri-apps/api', '@tauri-apps/api/*', '@tauri-apps/plugin-*'],
              message: '业务代码严禁裸调 Tauri IPC/插件，必须统一经 src/bridge/ 封装层访问。',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/bridge/**/*.{ts,tsx}', 'test/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@atengk/*'],
              message: 'ateng-solid-desktop 依据 ADR-0015 永久不引入 ateng-ui (@atengk/*)。',
            },
            {
              group: ['radix-ui', '@radix-ui/*'],
              message: 'UI 无头原语唯一锁定 @base-ui/react，严禁混用 radix-ui。',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['scripts/**/*.{js,mjs}'],
    languageOptions: {
      ecmaVersion: 2023,
      globals: {
        ...globals.node,
      },
    },
  },
);
