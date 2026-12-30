import {
  MESSAGE_CATALOG,
  type EffectiveLocale,
  type LocaleMode,
  type MessageKey,
} from './messages';

/**
 * 轻量静态双语解析与翻译辅助函数。
 * 当偏好为 `system` 时按宿主语言自动解析，非中/英文语言默认回落 `zh-CN`。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export type { EffectiveLocale, LocaleMode, MessageKey };

/**
 * 将三态语言设置解析为实际生效语种（`zh-CN` 或 `en-US`）。
 */
export function resolveEffectiveLocale(
  mode: LocaleMode,
  systemLanguage?: string,
): EffectiveLocale {
  if (mode === 'zh-CN' || mode === 'en-US') {
    return mode;
  }
  const candidate = (
    systemLanguage ??
    (typeof navigator !== 'undefined' ? navigator.language : 'zh-CN')
  ).toLowerCase();
  if (candidate.startsWith('en')) {
    return 'en-US';
  }
  return 'zh-CN';
}

/**
 * 将生效语种同步到文档 `<html lang="...">`。
 */
export function applyLocaleToDocument(mode: LocaleMode): EffectiveLocale {
  const effective = resolveEffectiveLocale(mode);
  if (typeof document !== 'undefined') {
    document.documentElement.lang = effective;
  }
  return effective;
}

/**
 * 读取指定消息键在当前生效语种下的本地化文案。
 */
export function translate(locale: EffectiveLocale, key: MessageKey): string {
  return MESSAGE_CATALOG[locale][key];
}
