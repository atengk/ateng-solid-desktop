import type { DesktopExtensionSlice } from '@/app/extension-wiring';
import { ExtDocumentFocusCard } from './ExtDocumentFocusCard';
import { ExtDocumentWorkbenchView } from './ExtDocumentWorkbenchView';

/**
 * `ext-document` 官方桌面扩展声明式切片清单。
 *
 * 权限门控不变量：
 * - 顶层及各槽位均受 `['ext:document:record:query', 'ext:document:template:render', 'ext:document:govern:execute']`
 *   （`permissionMode: 'any'`，兼容 `*:*:*`）三重门控；
 * - 无任一权限的普通员工自动隐藏「文档与打印」导航与聚焦卡，零 `403` 报错；
 * - 与其余 6 项扩展严格零横向导入。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const DOCUMENT_ENTRY_PERMS = [
  'ext:document:record:query',
  'ext:document:template:render',
  'ext:document:govern:execute',
] as const;

export const EXT_DOCUMENT_SLICE: DesktopExtensionSlice = {
  id: 'document',
  requiredPermissions: DOCUMENT_ENTRY_PERMS,
  permissionMode: 'any',
  navItems: [
    {
      id: 'ext-document-workbench',
      extensionId: 'document',
      path: '/main/document',
      label: '文档与打印',
      shortcutDigit: 6,
      order: 60,
      iconName: 'printer',
      requiredPermissions: DOCUMENT_ENTRY_PERMS,
      permissionMode: 'any',
      component: ExtDocumentWorkbenchView,
    },
  ],
  focusCards: [
    {
      id: 'ext-document-focus-card',
      extensionId: 'document',
      order: 60,
      requiredPermissions: DOCUMENT_ENTRY_PERMS,
      permissionMode: 'any',
      component: ExtDocumentFocusCard,
    },
  ],
};
