import {
  Archive,
  Bookmark,
  ClipboardList,
  ExternalLink,
  LayoutGrid,
  Lock,
  Moon,
  Scissors,
  Search,
  Server,
  Settings,
  Sparkles,
  Sun,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { toast } from 'sonner';
import type {
  ExtensionSpotlightItem,
  ExtensionSpotlightProviderSlot,
} from '@/app/extension-wiring';
import {
  SOLID_EVENTS,
  buildSafeWebAdminBookmarkUrl,
  exportDiagnosticsZip,
  focusMainWindow,
  hideSpotlightWindow,
  listClipboardHistory,
  listWebBookmarks,
  openSafeExternalUrl,
  startScreenCapture,
  useTauriEvent,
  writeClipboardItemToSystem,
  type ClipboardItemVO,
  type ShellSnapshot,
  type WebBookmark,
} from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import { useShellStore } from '@/core/state/shell-store';

/**
 * 全局 `Spotlight` 命令面板浮窗（`#/spotlight`，预热常驻、按鼠标所在屏居中呼出、失焦/`Esc` 仅隐藏）。
 *
 * 采用零 `@radix-ui` 依赖的轻量原生 ARIA `combobox` + `listbox` 原语（严守 `@base-ui/react` 单一生态红线）：
 * 1. 聚合 5 类检索分组：快捷原生动作、连接配置环境切换、Web 后台安全直达书签（零 `satoken-admin`）、
 *    本地剪贴板历史秒搜，以及 `extension-wiring` `spotlightProviders` 声明扩展分组；
 * 2. 完整支持 `↑` / `↓` / `Home` / `End` / `Enter` / `Esc` 键盘导航，并严格内建中文输入法 IME 防误触守卫。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface SpotlightViewProps {
  spotlightProviders: readonly ExtensionSpotlightProviderSlot[];
}

interface SpotlightCommandEntry {
  id: string;
  group: string;
  title: string;
  subtitle?: string;
  badge?: string;
  keywords: string;
  icon: 'action' | 'profile' | 'bookmark' | 'clipboard' | 'extension';
  run: () => Promise<void> | void;
}

export function SpotlightView({ spotlightProviders }: SpotlightViewProps) {
  const listboxId = useId();
  const runtimeMode = useShellStore((s) => s.runtimeMode);
  const authStatus = useShellStore((s) => s.authStatus);
  const profiles = useShellStore((s) => s.profiles);
  const activeProfileId = useShellStore((s) => s.activeProfileId);
  const effectiveTheme = useShellStore((s) => s.effectiveTheme);
  const pinEnabled = useShellStore((s) => s.pinEnabled);
  const pinLocked = useShellStore((s) => s.pinLocked);
  const hydrateFromHost = useShellStore((s) => s.hydrateFromHost);
  const applyHostSnapshot = useShellStore((s) => s.applyHostSnapshot);
  const updateThemeMode = useShellStore((s) => s.updateThemeMode);
  const switchProfile = useShellStore((s) => s.switchProfile);
  const lockNow = useShellStore((s) => s.lockNow);

  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [bookmarks, setBookmarks] = useState<WebBookmark[]>([]);
  const [clipboardHits, setClipboardHits] = useState<ClipboardItemVO[]>([]);
  const [extensionHits, setExtensionHits] = useState<ExtensionSpotlightItem[]>([]);
  const [extensionNotices, setExtensionNotices] = useState<string[]>([]);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const activeProfile = profiles.find((p) => p.id === activeProfileId) ?? null;
  const isSignedIn = authStatus === 'authenticated' || authStatus === 'offline';

  useEffect(() => {
    void hydrateFromHost();
  }, [hydrateFromHost]);

  useTauriEvent<ShellSnapshot>(SOLID_EVENTS.STATE_CHANGED, (snapshot) => {
    applyHostSnapshot(snapshot);
  });

  useEffect(() => {
    let cancelled = false;
    void listWebBookmarks()
      .then((rows) => {
        if (!cancelled) {
          setBookmarks(rows);
        }
      })
      .catch(() => {
        // ignore
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 按输入词检索本地剪贴板历史（仅已登录且原生桌面态）
  useEffect(() => {
    if (!isSignedIn || runtimeMode !== 'tauri') {
      return;
    }
    let cancelled = false;
    void listClipboardHistory({
      keyword: query.trim() || undefined,
      limit: 6,
    })
      .then((resp) => {
        if (!cancelled) {
          setClipboardHits(resp.items);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setClipboardHits([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isSignedIn, runtimeMode, query]);

  // 并发聚合 extension-wiring spotlightProviders 扩展检索分组（按提供者声明的 debounceMs 精准防抖）
  useEffect(() => {
    if (spotlightProviders.length === 0) {
      return;
    }
    let cancelled = false;
    const trimmedQuery = query.trim();
    const maxDebounce = spotlightProviders.reduce(
      (acc, provider) => Math.max(acc, provider.debounceMs ?? 0),
      0,
    );

    const runProviders = () => {
      void Promise.allSettled(
        spotlightProviders.map((provider) => Promise.resolve(provider.search(trimmedQuery))),
      ).then((settled) => {
        if (cancelled) return;
        const merged: ExtensionSpotlightItem[] = [];
        const notices: string[] = [];
        for (const result of settled) {
          if (result.status !== 'fulfilled') continue;
          const val = result.value;
          if (Array.isArray(val)) {
            merged.push(...val);
          } else if (val && typeof val === 'object') {
            if (Array.isArray(val.items)) {
              merged.push(...val.items);
            }
            if (typeof val.notice === 'string' && val.notice.trim()) {
              notices.push(val.notice.trim());
            }
          }
        }
        setExtensionHits(merged);
        setExtensionNotices(notices);
      });
    };

    if (maxDebounce > 0 && trimmedQuery.length > 0) {
      const timer = window.setTimeout(runProviders, maxDebounce);
      return () => {
        cancelled = true;
        window.clearTimeout(timer);
      };
    }

    runProviders();
    return () => {
      cancelled = true;
    };
  }, [spotlightProviders, query]);

  const entries = useMemo<SpotlightCommandEntry[]>(() => {
    const q = query.trim().toLowerCase();
    const list: SpotlightCommandEntry[] = [];

    // 1. 快捷原生动作
    const nativeActions: SpotlightCommandEntry[] = [
      {
        id: 'act-capture',
        group: '快捷原生动作',
        title: '全局截屏与选区标注',
        subtitle: '冻结当前屏幕、4 项标注工具与复制/另存 PNG',
        badge: 'Alt+Shift+A',
        keywords: 'capture screenshot 截屏 截图 标注',
        icon: 'action',
        run: async () => {
          await hideSpotlightWindow();
          await startScreenCapture();
        },
      },
      {
        id: 'act-theme',
        group: '快捷原生动作',
        title: effectiveTheme === 'dark' ? '切换为浅色 Cobalt 主题' : '切换为深色 Cobalt 主题',
        subtitle: '跨窗口实时广播同步主题偏好',
        keywords: 'theme dark light 主题 浅色 深色 外观',
        icon: 'action',
        run: async () => {
          await updateThemeMode(effectiveTheme === 'dark' ? 'light' : 'dark');
          await hideSpotlightWindow();
        },
      },
      {
        id: 'act-diagnostics',
        group: '快捷原生动作',
        title: '一键导出脱敏诊断排障包 (.zip)',
        subtitle: '自动剥离令牌、密码与签名并另存 ZIP',
        keywords: 'diagnostics zip log 诊断 排障 日志 导出',
        icon: 'action',
        run: async () => {
          await hideSpotlightWindow();
          await exportDiagnosticsZip();
        },
      },
      {
        id: 'act-nav-home',
        group: '快捷原生动作',
        title: '打开「今日聚焦」主工作台',
        subtitle: '聚焦主窗并切换至今日聚焦视图',
        keywords: 'home focus 聚焦 主窗口 首页',
        icon: 'action',
        run: async () => {
          await focusMainWindow('/main/home');
        },
      },
      {
        id: 'act-nav-clipboard',
        group: '快捷原生动作',
        title: '打开「本地剪贴板历史」',
        subtitle: '仅存本机 · 零上云 FTS5 秒搜',
        badge: 'Alt+Shift+V',
        keywords: 'clipboard 剪贴板 历史 复制',
        icon: 'action',
        run: async () => {
          await focusMainWindow('/main/clipboard');
        },
      },
      {
        id: 'act-nav-settings',
        group: '快捷原生动作',
        title: '打开「系统设置」',
        subtitle: '外观、账号设备、6 位 PIN、全局快捷键与诊断',
        badge: 'Ctrl+,',
        keywords: 'settings preferences 设置 快捷键 安全',
        icon: 'action',
        run: async () => {
          await focusMainWindow('/main/settings');
        },
      },
    ];

    if (isSignedIn && pinEnabled) {
      nativeActions.splice(1, 0, {
        id: 'act-lock',
        group: '快捷原生动作',
        title: '立即锁屏（6 位离线快捷 PIN）',
        subtitle: '全窗遮蔽并暂停剪贴板后台采集',
        badge: 'Ctrl+Shift+L',
        keywords: 'lock pin 锁屏 防窥 安全',
        icon: 'action',
        run: async () => {
          await lockNow();
          await hideSpotlightWindow();
        },
      });
    }

    for (const act of nativeActions) {
      if (!q || `${act.title} ${act.subtitle ?? ''} ${act.keywords}`.toLowerCase().includes(q)) {
        list.push(act);
      }
    }

    // 2. 连接配置环境切换
    for (const profile of profiles) {
      const hay = `${profile.name} ${profile.apiBaseUrl} 环境 切换 profile`.toLowerCase();
      if (!q || hay.includes(q)) {
        list.push({
          id: `profile-${profile.id}`,
          group: '连接配置环境',
          title: `切换至「${profile.name}」`,
          subtitle: profile.apiBaseUrl,
          badge: profile.id === activeProfileId ? '当前环境' : undefined,
          keywords: hay,
          icon: 'profile',
          run: async () => {
            if (profile.id !== activeProfileId) {
              await switchProfile(profile.id);
            }
            await focusMainWindow('/main/home');
          },
        });
      }
    }

    // 3. Web 后台安全直达书签（严禁拼接 satoken-admin）
    const webBase = (activeProfile?.webAdminUrl || BRAND_CONFIG.defaultWebAdminUrl || '').trim();
    for (const bm of bookmarks) {
      const hay = `${bm.title} ${bm.path} ${bm.description} web 后台 书签`.toLowerCase();
      if (!q || hay.includes(q)) {
        list.push({
          id: `bookmark-${bm.id}`,
          group: 'Web 后台快捷书签',
          title: bm.title,
          subtitle: bm.path,
          badge: bm.builtin ? '内置' : '自定义',
          keywords: hay,
          icon: 'bookmark',
          run: async () => {
            if (!webBase) {
              toast.info('请先在连接配置中填写配套 Web 后台地址');
              return;
            }
            const safeUrl = buildSafeWebAdminBookmarkUrl(webBase, bm.path);
            await openSafeExternalUrl(safeUrl);
            await hideSpotlightWindow();
          },
        });
      }
    }

    // 4. 本地剪贴板历史
    if (isSignedIn && runtimeMode === 'tauri') {
      for (const clip of clipboardHits) {
        list.push({
          id: `clip-${clip.id}`,
          group: '本地剪贴板历史（零上云）',
          title: clip.title,
          subtitle: clip.kind === 'image' ? '图片条目 · 回车回写系统剪贴板' : clip.textContent ?? '',
          badge: clip.pinned ? '置顶' : clip.kind.toUpperCase(),
          keywords: clip.title,
          icon: 'clipboard',
          run: async () => {
            await writeClipboardItemToSystem(clip.id);
            await hideSpotlightWindow();
          },
        });
      }
    }

    // 5. 扩展检索分组槽位（仅在激活扩展提供结果时出现）
    if (spotlightProviders.length > 0) {
      for (const ext of extensionHits) {
        list.push({
          id: `ext-${ext.id}`,
          group: ext.group,
          title: ext.title,
          subtitle: ext.subtitle,
          badge: ext.badge,
          keywords: `${ext.title} ${ext.subtitle ?? ''}`,
          icon: 'extension',
          run: async () => {
            await ext.onSelect();
            await hideSpotlightWindow();
          },
        });
      }
    }

    return list;
  }, [
    query,
    effectiveTheme,
    isSignedIn,
    pinEnabled,
    profiles,
    activeProfileId,
    activeProfile?.webAdminUrl,
    bookmarks,
    runtimeMode,
    clipboardHits,
    spotlightProviders.length,
    extensionHits,
    updateThemeMode,
    lockNow,
    switchProfile,
  ]);

  const safeActiveIndex = entries.length === 0 ? 0 : Math.min(activeIndex, entries.length - 1);

  const groupedEntries = useMemo(() => {
    const map = new Map<string, Array<{ item: SpotlightCommandEntry; flatIndex: number }>>();
    entries.forEach((item, flatIndex) => {
      const bucket = map.get(item.group) ?? [];
      bucket.push({ item, flatIndex });
      map.set(item.group, bucket);
    });
    return Array.from(map.entries());
  }, [entries]);

  const executeEntry = useCallback(async (entry: SpotlightCommandEntry) => {
    try {
      await entry.run();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      void hideSpotlightWindow();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (entries.length > 0) {
        setActiveIndex((prev) => (prev + 1) % entries.length);
      }
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (entries.length > 0) {
        setActiveIndex((prev) => (prev - 1 + entries.length) % entries.length);
      }
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      setActiveIndex(0);
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      if (entries.length > 0) setActiveIndex(entries.length - 1);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      // 遵循 Modern Web Guidance IME 防误触守卫（兼容 macOS WKWebView keyCode === 229）
      if (event.nativeEvent.isComposing || event.keyCode === 229) {
        return;
      }
      const selected = entries[safeActiveIndex];
      if (selected) {
        void executeEntry(selected);
      }
    }
  };

  if (pinLocked) {
    return (
      <div
        data-testid="spotlight-locked"
        className="flex h-full w-full flex-col items-center justify-center gap-2 bg-surface p-6 text-center text-ink"
      >
        <Lock className="h-5 w-5 text-brand" aria-hidden="true" />
        <p className="text-xs font-medium text-ink-secondary">
          工作台处于锁屏保护状态，请在主窗口输入 6 位 PIN 解锁。
        </p>
      </div>
    );
  }

  return (
    <div
      data-testid="spotlight-root"
      className="flex h-full w-full flex-col overflow-hidden bg-surface text-ink"
    >
      {/* 顶部检索输入框 */}
      <div className="flex items-center gap-2.5 border-b border-border px-4 py-3">
        <Search className="h-4 w-4 shrink-0 text-brand" aria-hidden="true" />
        <label htmlFor="spotlight-search-input" className="sr-only">
          全局命令与快速检索
        </label>
        <input
          ref={inputRef}
          id="spotlight-search-input"
          data-testid="spotlight-input"
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls={listboxId}
          aria-activedescendant={entries[safeActiveIndex]?.id}
          autoFocus
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActiveIndex(0);
          }}
          onKeyDown={handleInputKeyDown}
          placeholder="搜索原生动作、连接环境、Web 后台书签、剪贴板历史…"
          className="h-7 flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-ink-muted"
        />
        <kbd className="rounded border border-border bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-ink-muted">
          Esc
        </kbd>
      </div>

      {/* 分组结果列表 */}
      <div
        id={listboxId}
        role="listbox"
        aria-label="Spotlight 命令结果"
        data-testid="spotlight-listbox"
        className="flex-1 overflow-y-auto px-2 py-2"
      >
        {groupedEntries.length === 0 ? (
          <div className="flex h-full items-center justify-center py-10 text-xs text-ink-muted">
            未找到匹配命令或历史记录
          </div>
        ) : (
          groupedEntries.map(([groupName, groupItems]) => (
            <div key={groupName} className="mb-2 last:mb-0">
              <div className="px-2.5 py-1 text-[10px] font-semibold tracking-wide text-ink-muted">
                {groupName}
              </div>
              <div className="flex flex-col gap-0.5">
                {groupItems.map(({ item, flatIndex }) => {
                  const selected = flatIndex === safeActiveIndex;
                  return (
                    <button
                      key={item.id}
                      id={item.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      data-testid={`spotlight-item-${item.id}`}
                      onMouseEnter={() => setActiveIndex(flatIndex)}
                      onClick={() => void executeEntry(item)}
                      className={`flex w-full cursor-pointer items-center justify-between gap-3 rounded-[var(--solid-desktop-radius-md)] px-2.5 py-2 text-left transition-colors ${
                        selected
                          ? 'bg-brand-soft text-brand'
                          : 'text-ink hover:bg-subtle'
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        {item.icon === 'profile' ? (
                          <Server className="h-3.5 w-3.5 shrink-0 text-brand" aria-hidden="true" />
                        ) : item.icon === 'bookmark' ? (
                          <Bookmark className="h-3.5 w-3.5 shrink-0 text-brand" aria-hidden="true" />
                        ) : item.icon === 'clipboard' ? (
                          <ClipboardList className="h-3.5 w-3.5 shrink-0 text-brand" aria-hidden="true" />
                        ) : item.icon === 'extension' ? (
                          <Sparkles className="h-3.5 w-3.5 shrink-0 text-brand" aria-hidden="true" />
                        ) : item.id === 'act-capture' ? (
                          <Scissors className="h-3.5 w-3.5 shrink-0 text-brand" aria-hidden="true" />
                        ) : item.id === 'act-diagnostics' ? (
                          <Archive className="h-3.5 w-3.5 shrink-0 text-brand" aria-hidden="true" />
                        ) : item.id === 'act-nav-settings' ? (
                          <Settings className="h-3.5 w-3.5 shrink-0 text-brand" aria-hidden="true" />
                        ) : item.id === 'act-nav-home' ? (
                          <LayoutGrid className="h-3.5 w-3.5 shrink-0 text-brand" aria-hidden="true" />
                        ) : item.id === 'act-theme' ? (
                          effectiveTheme === 'dark' ? (
                            <Sun className="h-3.5 w-3.5 shrink-0 text-brand" aria-hidden="true" />
                          ) : (
                            <Moon className="h-3.5 w-3.5 shrink-0 text-brand" aria-hidden="true" />
                          )
                        ) : (
                          <Lock className="h-3.5 w-3.5 shrink-0 text-brand" aria-hidden="true" />
                        )}

                        <div className="min-w-0">
                          <div className="truncate text-xs font-medium text-ink">{item.title}</div>
                          {item.subtitle ? (
                            <div className="truncate text-[11px] text-ink-muted">
                              {item.subtitle}
                            </div>
                          ) : null}
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {item.icon === 'bookmark' ? (
                          <ExternalLink className="h-3 w-3 text-ink-muted" aria-hidden="true" />
                        ) : null}
                        {item.badge ? (
                          <span className="rounded bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-ink-secondary">
                            {item.badge}
                          </span>
                        ) : null}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          ))
        )}
      </div>

      {/* 扩展聚合检索降级温和提示条（如慢源超时或离线自动回退本机隔离库） */}
      {spotlightProviders.length > 0 && extensionNotices.length > 0 ? (
        <div
          role="status"
          data-testid="spotlight-extension-notice"
          className="border-t border-warning/30 bg-warning-soft px-4 py-1.5 text-[11px] text-ink-secondary"
        >
          {extensionNotices.join(' · ')}
        </div>
      ) : null}

      {/* 底部快捷键提示条 */}
      <footer className="flex items-center justify-between border-t border-border bg-subtle/60 px-4 py-1.5 text-[11px] text-ink-muted">
        <span>↑↓ 选择 · Enter 执行 · Esc 隐藏</span>
        <span>{BRAND_CONFIG.shortName} Spotlight</span>
      </footer>
    </div>
  );
}
