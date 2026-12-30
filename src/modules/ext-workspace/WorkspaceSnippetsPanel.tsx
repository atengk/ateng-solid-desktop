import { Copy, Pencil, Plus, Search, Sparkles, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { normalizeDesktopApiError, type WorkspaceSnippetRecord } from '@/bridge';
import { Button } from '@/core/ui/Button';
import { useExtWorkspaceStore } from './ext-workspace-store';

/**
 * 效率空间子页签 ③：常用文本片段（分类筛选、一键复制累计使用次数、Spotlight 按标题/`shortcut` 秒搜）。
 * 严守合规红线：绝不引入 OS 全局键盘钩子自动监听文本展开，全部通过列表点击或 Spotlight 安全触发。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface WorkspaceSnippetsPanelProps {
  canPushOnline: boolean;
  focusId?: string | null;
}

export function WorkspaceSnippetsPanel({
  canPushOnline,
  focusId,
}: WorkspaceSnippetsPanelProps) {
  const snippets = useExtWorkspaceStore((s) => s.snippets);
  const refreshSnippets = useExtWorkspaceStore((s) => s.refreshSnippets);
  const saveSnippet = useExtWorkspaceStore((s) => s.saveSnippet);
  const copyAndUseSnippet = useExtWorkspaceStore((s) => s.copyAndUseSnippet);
  const removeSnippet = useExtWorkspaceStore((s) => s.removeSnippet);

  const [keyword, setKeyword] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('');
  const [formOpen, setFormOpen] = useState(false);
  const [editingUid, setEditingUid] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [shortcut, setShortcut] = useState('');
  const [category, setCategory] = useState('');
  const [content, setContent] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (!cancelled) {
        void refreshSnippets(keyword, selectedCategory || undefined);
      }
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [keyword, selectedCategory, refreshSnippets]);

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const s of snippets) {
      if (s.category) set.add(s.category);
    }
    return Array.from(set);
  }, [snippets]);

  const openCreateForm = () => {
    setEditingUid(null);
    setTitle('');
    setShortcut('');
    setCategory(selectedCategory || '');
    setContent('');
    setFormOpen(true);
  };

  const openEditForm = (item: WorkspaceSnippetRecord) => {
    setEditingUid(item.clientUid);
    setTitle(item.title);
    setShortcut(item.shortcut ?? '');
    setCategory(item.category ?? '');
    setContent(item.content);
    setFormOpen(true);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim()) return;
    setBusy(true);
    try {
      await saveSnippet(
        {
          clientUid: editingUid,
          title: title.trim(),
          shortcut: shortcut.trim() || null,
          category: category.trim() || null,
          content,
        },
        canPushOnline,
      );
      setFormOpen(false);
      toast.success(editingUid ? '已更新常用片段' : '已新建常用片段');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setBusy(false);
    }
  };

  const handleCopy = async (item: WorkspaceSnippetRecord) => {
    try {
      await copyAndUseSnippet(item.clientUid, canPushOnline);
      toast.success(`已复制片段「${item.title}」到剪贴板`);
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  const handleDelete = async (clientUid: string) => {
    try {
      await removeSnippet(clientUid, canPushOnline);
      toast.success('已删除常用片段');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  return (
    <div data-testid="workspace-snippets-panel" className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="relative min-w-[220px] flex-1 max-w-md">
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-ink-muted"
            aria-hidden="true"
          />
          <input
            type="text"
            aria-label="搜索常用文本片段"
            data-testid="workspace-snippets-search-input"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder="按标题、触发词（如 /sql）或正文搜索…"
            className="h-8 w-full rounded-[var(--solid-desktop-radius-md)] border border-border bg-surface pr-2.5 pl-8 text-xs text-ink outline-none focus:border-brand"
          />
        </div>

        <Button
          type="button"
          variant="primary"
          size="sm"
          data-testid="workspace-snippet-create-btn"
          onClick={openCreateForm}
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          <span>新建片段</span>
        </Button>
      </div>

      {categories.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setSelectedCategory('')}
            className={`cursor-pointer rounded-full px-2.5 py-0.5 text-[11px] ${
              !selectedCategory
                ? 'bg-brand-soft font-medium text-brand'
                : 'bg-subtle text-ink-secondary'
            }`}
          >
            全部分类
          </button>
          {categories.map((cat) => (
            <button
              key={cat}
              type="button"
              onClick={() => setSelectedCategory((prev) => (prev === cat ? '' : cat))}
              className={`cursor-pointer rounded-full px-2.5 py-0.5 text-[11px] ${
                selectedCategory === cat
                  ? 'bg-brand-soft font-medium text-brand'
                  : 'bg-subtle text-ink-secondary'
              }`}
            >
              {cat}
            </button>
          ))}
        </div>
      ) : null}

      {formOpen ? (
        <form
          onSubmit={(e) => void handleSubmit(e)}
          data-testid="workspace-snippet-form"
          className="grid grid-cols-1 gap-2.5 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-3.5 sm:grid-cols-3"
        >
          <div className="flex flex-col gap-1">
            <label htmlFor="ws-snip-title" className="text-[11px] font-medium text-ink-secondary">
              片段标题
            </label>
            <input
              id="ws-snip-title"
              type="text"
              required
              maxLength={128}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="如：审批同意标准话术"
              className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 text-xs text-ink outline-none focus:border-brand"
            />
          </div>

          <div className="flex flex-col gap-1">
            <label
              htmlFor="ws-snip-shortcut"
              className="text-[11px] font-medium text-ink-secondary"
            >
              Spotlight 触发词（可选）
            </label>
            <input
              id="ws-snip-shortcut"
              type="text"
              maxLength={64}
              value={shortcut}
              onChange={(e) => setShortcut(e.target.value)}
              placeholder="如：/ok 或 /sql-user"
              className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 font-mono text-xs text-ink outline-none focus:border-brand"
            />
          </div>

          <div className="flex flex-col gap-1">
            <label
              htmlFor="ws-snip-category"
              className="text-[11px] font-medium text-ink-secondary"
            >
              分组分类（可选）
            </label>
            <input
              id="ws-snip-category"
              type="text"
              maxLength={64}
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              placeholder="如：审批 / SQL / 客服"
              className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 text-xs text-ink outline-none focus:border-brand"
            />
          </div>

          <div className="flex flex-col gap-1 sm:col-span-3">
            <label htmlFor="ws-snip-content" className="text-[11px] font-medium text-ink-secondary">
              片段正文内容
            </label>
            <textarea
              id="ws-snip-content"
              required
              rows={4}
              maxLength={20000}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="输入高频复用的文本、审批语或 SQL 模板…"
              className="rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas p-2.5 font-mono text-xs text-ink outline-none focus:border-brand"
            />
          </div>

          <div className="flex justify-end gap-2 sm:col-span-3">
            <Button type="button" variant="ghost" size="sm" onClick={() => setFormOpen(false)}>
              取消
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={busy}
              data-testid="workspace-snippet-submit-btn"
            >
              {editingUid ? '保存修改' : '保存片段'}
            </Button>
          </div>
        </form>
      ) : null}

      {snippets.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-[var(--solid-desktop-radius-lg)] border border-dashed border-border bg-surface p-8 text-xs text-ink-muted">
          <Sparkles className="h-5 w-5 text-brand" aria-hidden="true" />
          <p>暂无常用文本片段</p>
          <p className="text-[11px]">
            支持配置快捷触发词并在 Spotlight 中回车秒复制（无需系统全局键盘监控权限）
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
          {snippets.map((item) => {
            const highlighted = Boolean(
              focusId && (item.clientUid === focusId || item.serverId === focusId),
            );
            return (
              <article
                key={item.clientUid}
                data-testid={`workspace-snippet-card-${item.clientUid}`}
                className={`flex flex-col justify-between gap-2.5 rounded-[var(--solid-desktop-radius-lg)] border bg-surface p-3.5 ${
                  highlighted ? 'border-brand ring-1 ring-brand/40' : 'border-border'
                }`}
              >
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <h3 className="truncate text-xs font-semibold text-ink">{item.title}</h3>
                      {item.shortcut ? (
                        <code className="rounded bg-brand-soft px-1.5 py-0.5 font-mono text-[10px] text-brand">
                          {item.shortcut}
                        </code>
                      ) : null}
                      {item.category ? (
                        <span className="rounded bg-subtle px-1.5 py-0.5 text-[10px] text-ink-secondary">
                          {item.category}
                        </span>
                      ) : null}
                    </div>
                    <span
                      data-testid={`workspace-snippet-count-${item.clientUid}`}
                      className="shrink-0 font-mono text-[10px] text-ink-muted tabular-nums"
                    >
                      使用 {item.useCount} 次
                    </span>
                  </div>

                  <pre className="max-h-24 overflow-hidden rounded-[var(--solid-desktop-radius-md)] border border-border-light bg-canvas p-2 font-mono text-[11px] whitespace-pre-wrap text-ink-regular">
                    {item.content}
                  </pre>
                </div>

                <div className="flex items-center justify-between gap-2 border-t border-border-light pt-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    data-testid={`workspace-snippet-copy-${item.clientUid}`}
                    onClick={() => void handleCopy(item)}
                  >
                    <Copy className="h-3 w-3" aria-hidden="true" />
                    <span>一键复制</span>
                  </Button>

                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      aria-label={`编辑片段 ${item.title}`}
                      onClick={() => openEditForm(item)}
                      className="cursor-pointer rounded p-1 text-ink-muted hover:bg-subtle hover:text-ink"
                    >
                      <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      aria-label={`删除片段 ${item.title}`}
                      onClick={() => void handleDelete(item.clientUid)}
                      className="cursor-pointer rounded p-1 text-ink-muted hover:bg-danger-soft hover:text-danger"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
