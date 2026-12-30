import { toast } from 'sonner';
import type {
  ExtensionSpotlightItem,
  ExtensionSpotlightProviderSlot,
  ExtensionSpotlightSearchResult,
} from '@/app/extension-wiring';
import {
  copyPlainTextToClipboard,
  copyWorkspaceSnippet,
  listWorkspaceSnippets,
  searchLocalWorkspace,
  searchWorkspaceGlobal,
  type WorkspaceGlobalSearchHitVO,
  type WorkspaceLocalSearchHit,
} from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import { dispatchBizUrl } from '@/core/routing/biz-url';
import { useShellStore } from '@/core/state/shell-store';

/**
 * `ext-workspace` Spotlight 唯一服务端 6 源防抖聚合检索提供者 + 离线本机隔离库自动回退。
 *
 * 契约对齐（Spec 13D 第 4.3 节）：
 * 1. `debounceMs: 200`，输入至少 1 字符后按在线态调用 `GET /admin/ext/workspace/search`（6 源并发聚合）；
 * 2. 若后端返回 `degradedCategories` 非空，在底部输出温和降级提示而不阻断其他结果展示；
 * 3. 当处于离线受控工作态（`authStatus === 'offline'`）或网络请求失败时，自动无缝回退检索本机隔离库
 *    （便签 FTS5/LIKE + 待办 + 常用片段）；
 * 4. 命中常用片段支持回车直接复制正文并累加使用次数（优先匹配本地隔离库片段），其余结果统一经
 *    Core `dispatchBizUrl` 分发（已启扩展直达主窗对应页或右侧抽屉，未启用外跳 Web 后台）。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const CATEGORY_LABELS: Record<string, string> = {
  COLLEAGUE: '同事通讯录',
  NOTICE: '通知公告',
  WORKFLOW: '审批工作流',
  FILE: '文件中心',
  DOCUMENT: '文档与打印',
  WORKSPACE: '效率空间',
};

function formatCategoryLabel(category: string): string {
  const upper = category.trim().toUpperCase();
  return CATEGORY_LABELS[upper] ?? upper;
}

async function routeHitToTarget(bizUrl?: string | null): Promise<void> {
  if (!bizUrl) return;
  const shell = useShellStore.getState();
  const activeProfile = shell.profiles.find((p) => p.id === shell.activeProfileId) ?? null;
  const webAdminUrl = activeProfile?.webAdminUrl || BRAND_CONFIG.defaultWebAdminUrl || '';
  await dispatchBizUrl(bizUrl, {
    activeExtensionIds: shell.enabledExtensions,
    webAdminUrl,
  });
}

async function tryCopySnippetHit(hit: WorkspaceGlobalSearchHitVO): Promise<boolean> {
  // 后端 WorkspacePersonalGlobalSearchProvider 的片段命中 ID 格式为 `snippet:<serverId>`
  if (!hit.id.startsWith('snippet:')) return false;
  const serverId = hit.id.slice('snippet:'.length).trim();
  if (!serverId) return false;
  try {
    const localSnippets = await listWorkspaceSnippets();
    const matched = localSnippets.find(
      (s) => s.serverId === serverId || s.clientUid === serverId,
    );
    if (matched) {
      await copyWorkspaceSnippet(matched.clientUid);
      toast.success(`已复制片段「${matched.title}」`);
      return true;
    }
  } catch {
    // 回退路由跳转至片段页
  }
  return false;
}

function mapLocalHitToSpotlightItem(hit: WorkspaceLocalSearchHit): ExtensionSpotlightItem {
  const groupName =
    hit.entityType === 'SNIPPET'
      ? '效率空间 · 常用片段（本机离线）'
      : '效率空间（本机离线隔离库）';

  return {
    id: `ws-local-${hit.entityType.toLowerCase()}-${hit.clientUid}`,
    group: groupName,
    title: hit.title,
    subtitle: hit.subtitle ?? undefined,
    badge: hit.badge,
    onSelect: async () => {
      if (hit.entityType === 'SNIPPET') {
        try {
          await copyWorkspaceSnippet(hit.clientUid);
          toast.success(`已复制片段「${hit.title}」`);
          return;
        } catch {
          if (hit.snippetContent) {
            await copyPlainTextToClipboard(hit.snippetContent);
            toast.success(`已复制片段「${hit.title}」`);
            return;
          }
        }
      }
      await routeHitToTarget(hit.bizUrl);
    },
  };
}

async function searchWorkspaceSpotlight(
  rawKeyword: string,
): Promise<ExtensionSpotlightSearchResult> {
  const keyword = rawKeyword.trim();
  if (!keyword) {
    return { items: [], notice: null };
  }

  const shell = useShellStore.getState();
  const isSignedIn = shell.authStatus === 'authenticated' || shell.authStatus === 'offline';
  if (!isSignedIn) {
    return { items: [], notice: null };
  }

  // 1. 离线受控工作态直接回退本机隔离库（便签 FTS5/LIKE + 待办 + 常用片段）
  if (shell.authStatus === 'offline') {
    const localHits = await searchLocalWorkspace(keyword, 5).catch(() => []);
    return {
      items: localHits.map(mapLocalHitToSpotlightItem),
      notice: '当前处于离线受控工作态，已自动切换为本机隔离库检索（便签、待办、常用片段）',
    };
  }

  // 2. 在线态：调用后端 6 源并发全局聚合检索（同时前置本地片段快捷触发词精确命中）
  try {
    const [globalRes, localSnippets] = await Promise.all([
      searchWorkspaceGlobal(keyword, { limit: 5 }),
      listWorkspaceSnippets(keyword).catch(() => []),
    ]);

    const items: ExtensionSpotlightItem[] = [];
    const seenIds = new Set<string>();

    // 若本地常用片段命中快捷触发词（如 `/sql`）或标题，置顶提供一键回车复制体验
    for (const snip of localSnippets.slice(0, 3)) {
      const hitKey = `snippet:${snip.serverId ?? snip.clientUid}`;
      seenIds.add(hitKey);
      items.push({
        id: `ws-snippet-${snip.clientUid}`,
        group: '常用文本片段（回车即复制）',
        title: snip.title,
        subtitle: [snip.shortcut, snip.category].filter(Boolean).join(' · ') || '点击或回车直接复制',
        badge: snip.shortcut || '片段',
        onSelect: async () => {
          await copyWorkspaceSnippet(snip.clientUid);
          toast.success(`已复制片段「${snip.title}」`);
        },
      });
    }

    const sortedGroups = [...globalRes.groups].sort((a, b) => a.order - b.order);
    for (const group of sortedGroups) {
      const groupTitle = formatCategoryLabel(group.category);
      for (const hit of group.hits) {
        if (seenIds.has(hit.id)) continue;
        seenIds.add(hit.id);
        items.push({
          id: `ws-global-${group.category.toLowerCase()}-${hit.id}`,
          group: groupTitle,
          title: hit.title,
          subtitle: hit.subtitle ?? undefined,
          badge: hit.badge ?? undefined,
          onSelect: async () => {
            const copied = await tryCopySnippetHit(hit);
            if (copied) return;
            await routeHitToTarget(hit.bizUrl);
          },
        });
      }
    }

    const degradedNotice =
      globalRes.degradedCategories.length > 0
        ? `部分检索源响应较慢已自动降级：${globalRes.degradedCategories.map(formatCategoryLabel).join('、')}`
        : null;

    return { items, notice: degradedNotice };
  } catch {
    // 网络抖动或服务暂不可达时无缝回退本机隔离库检索
    const localHits = await searchLocalWorkspace(keyword, 5).catch(() => []);
    return {
      items: localHits.map(mapLocalHitToSpotlightItem),
      notice: '云端聚合检索暂不可用，已自动回退本机隔离库检索',
    };
  }
}

export const EXT_WORKSPACE_SPOTLIGHT_PROVIDER: ExtensionSpotlightProviderSlot = {
  id: 'ext-workspace-global-search',
  extensionId: 'workspace',
  order: 10,
  debounceMs: 200,
  search: searchWorkspaceSpotlight,
};
