import Link from '@tiptap/extension-link';
import TaskItem from '@tiptap/extension-task-item';
import TaskList from '@tiptap/extension-task-list';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import {
  Bold,
  CheckSquare,
  Code,
  Heading2,
  Italic,
  List,
  ListOrdered,
  Pin,
  Plus,
  Quote,
  Search,
  Tag,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { normalizeDesktopApiError, type WorkspaceNoteRecord } from '@/bridge';
import { Button } from '@/core/ui/Button';
import { useExtWorkspaceStore } from './ext-workspace-store';
import { markdownToTiptapDoc, tiptapDocToMarkdown } from './markdown-codec';

/**
 * 效率空间子页签 ①：Local-First Markdown 便签（Tiptap 所见即所得 + 规范 Markdown 真源 + FTS5/LIKE 秒搜）。
 *
 * 核心特性：
 * - 使用 `@tiptap/react`、`@tiptap/starter-kit`、`@tiptap/extension-task-list`/`task-item`、`@tiptap/extension-link`
 *   渲染所见即所得富文本编辑区，读写隔离库时经 `markdown-codec` 双向转换为规范 Markdown 纯文本；
 * - 支持 `>= 3` 字符走 Rust FTS5 `trigram`、`1~2` 字符自动走参数化 `LIKE` 实时检索、置顶、最多 10 个标签与 `Cmd/Ctrl+N` 快捷键新建；
 * - 严格遵守 React 19 `react-hooks/set-state-in-effect`：URL 定位 `focusId` 与编辑态草稿切换经事件与受控键协调。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface WorkspaceNotesPanelProps {
  canPushOnline: boolean;
  focusId?: string | null;
}

interface NoteEditorSurfaceProps {
  note: WorkspaceNoteRecord;
  canPushOnline: boolean;
  onDelete: (clientUid: string) => Promise<void>;
}

function NoteEditorSurface({ note, canPushOnline, onDelete }: NoteEditorSurfaceProps) {
  const saveNote = useExtWorkspaceStore((s) => s.saveNote);

  const [title, setTitle] = useState(note.title);
  const [pinned, setPinned] = useState(note.pinned);
  const [tags, setTags] = useState<string[]>(note.tags);
  const [tagInput, setTagInput] = useState('');
  const [markdownSource, setMarkdownSource] = useState(note.content);
  const [sourceMode, setSourceMode] = useState(false);
  const [saving, setSaving] = useState(false);

  const titleRef = useRef(title);
  const pinnedRef = useRef(pinned);
  const tagsRef = useRef(tags);
  const markdownRef = useRef(markdownSource);

  useEffect(() => {
    titleRef.current = title;
  }, [title]);
  useEffect(() => {
    pinnedRef.current = pinned;
  }, [pinned]);
  useEffect(() => {
    tagsRef.current = tags;
  }, [tags]);
  useEffect(() => {
    markdownRef.current = markdownSource;
  }, [markdownSource]);

  const persistCurrentNote = useCallback(
    async (overrides?: {
      title?: string;
      content?: string;
      pinned?: boolean;
      tags?: string[];
    }) => {
      const nextTitle = (overrides?.title ?? titleRef.current).trim() || '未命名便签';
      const nextContent = overrides?.content ?? markdownRef.current;
      const nextPinned = overrides?.pinned ?? pinnedRef.current;
      const nextTags = overrides?.tags ?? tagsRef.current;
      setSaving(true);
      try {
        await saveNote(
          {
            clientUid: note.clientUid,
            title: nextTitle,
            content: nextContent,
            pinned: nextPinned,
            tags: nextTags,
          },
          canPushOnline,
        );
      } catch (err) {
        toast.error(normalizeDesktopApiError(err).msg);
      } finally {
        setSaving(false);
      }
    },
    [saveNote, note.clientUid, canPushOnline],
  );

  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleLocalPersist = useCallback(
    (overrides?: { title?: string; content?: string; pinned?: boolean; tags?: string[] }) => {
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
      }
      autoSaveTimerRef.current = setTimeout(() => {
        autoSaveTimerRef.current = null;
        void persistCurrentNote(overrides);
      }, 400);
    },
    [persistCurrentNote],
  );

  useEffect(() => {
    return () => {
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
      }
    };
  }, []);

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        heading: { levels: [1, 2, 3] },
        link: false,
      }),
      Link.configure({
        openOnClick: false,
        autolink: true,
        protocols: ['http', 'https', 'mailto'],
      }),
      TaskList,
      TaskItem.configure({ nested: true }),
    ],
    content: markdownToTiptapDoc(note.content),
    immediatelyRender: false,
    onUpdate: ({ editor: ed }) => {
      const nextMd = tiptapDocToMarkdown(ed.getJSON());
      markdownRef.current = nextMd;
      setMarkdownSource(nextMd);
      scheduleLocalPersist({ content: nextMd });
    },
  });

  const handleTogglePin = async () => {
    const nextPinned = !pinned;
    setPinned(nextPinned);
    pinnedRef.current = nextPinned;
    await persistCurrentNote({ pinned: nextPinned });
  };

  const handleAddTag = async () => {
    const clean = tagInput.trim();
    if (!clean) return;
    if (clean.length > 32) {
      toast.warning('单个标签长度不能超过 32 字符');
      return;
    }
    if (tags.includes(clean)) {
      setTagInput('');
      return;
    }
    if (tags.length >= 10) {
      toast.warning('单条便签最多支持 10 个标签');
      return;
    }
    const nextTags = [...tags, clean];
    setTags(nextTags);
    tagsRef.current = nextTags;
    setTagInput('');
    await persistCurrentNote({ tags: nextTags });
  };

  const handleRemoveTag = async (target: string) => {
    const nextTags = tags.filter((t) => t !== target);
    setTags(nextTags);
    tagsRef.current = nextTags;
    await persistCurrentNote({ tags: nextTags });
  };

  const handleSwitchMode = () => {
    if (sourceMode && editor) {
      editor.commands.setContent(markdownToTiptapDoc(markdownRef.current), {
        emitUpdate: false,
      });
    }
    setSourceMode((prev) => !prev);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface">
      {/* 标题与操作头 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <input
          type="text"
          aria-label="便签标题"
          data-testid="workspace-note-title-input"
          value={title}
          maxLength={200}
          onChange={(e) => {
            setTitle(e.target.value);
            titleRef.current = e.target.value;
            scheduleLocalPersist({ title: e.target.value });
          }}
          onBlur={() => void persistCurrentNote()}
          placeholder="输入便签标题…"
          className="min-w-0 flex-1 bg-transparent text-sm font-semibold text-ink outline-none placeholder:text-ink-muted"
        />

        <div className="flex shrink-0 items-center gap-1.5">
          <span className="text-[10px] text-ink-muted">
            {saving ? '保存中…' : note.dirty ? '待同步' : `v${note.version}`}
          </span>
          <Button
            type="button"
            variant={pinned ? 'primary' : 'secondary'}
            size="sm"
            data-testid="workspace-note-pin-btn"
            onClick={() => void handleTogglePin()}
          >
            <Pin className="h-3 w-3" aria-hidden="true" />
            <span>{pinned ? '已置顶' : '置顶'}</span>
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="workspace-note-mode-btn"
            onClick={handleSwitchMode}
          >
            {sourceMode ? '富文本视图' : 'Markdown 源码'}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="workspace-note-save-btn"
            onClick={() => void persistCurrentNote()}
          >
            保存
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="删除当前便签"
            data-testid="workspace-note-delete-btn"
            onClick={() => void onDelete(note.clientUid)}
            className="text-danger hover:bg-danger-soft"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        </div>
      </div>

      {/* 标签栏（最多 10 个） */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border-light bg-subtle/40 px-4 py-2">
        <Tag className="h-3 w-3 shrink-0 text-ink-muted" aria-hidden="true" />
        {tags.map((item) => (
          <span
            key={item}
            className="inline-flex items-center gap-1 rounded-full bg-brand-soft px-2 py-0.5 text-[11px] font-medium text-brand"
          >
            <span>{item}</span>
            <button
              type="button"
              aria-label={`移除标签 ${item}`}
              onClick={() => void handleRemoveTag(item)}
              className="cursor-pointer rounded-full hover:bg-brand/15"
            >
              <X className="h-2.5 w-2.5" aria-hidden="true" />
            </button>
          </span>
        ))}
        {tags.length < 10 ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleAddTag();
            }}
            className="inline-flex items-center gap-1"
          >
            <input
              type="text"
              aria-label="新增便签标签"
              data-testid="workspace-note-tag-input"
              value={tagInput}
              maxLength={32}
              onChange={(e) => setTagInput(e.target.value)}
              placeholder="+ 标签（回车添加）"
              className="h-6 w-32 rounded border border-border bg-canvas px-2 text-[11px] text-ink outline-none focus:border-brand"
            />
          </form>
        ) : (
          <span className="text-[10px] text-ink-muted">已达 10 个标签上限</span>
        )}
      </div>

      {/* Tiptap 格式化工具栏 */}
      {!sourceMode && editor ? (
        <div
          role="toolbar"
          aria-label="Markdown 格式工具栏"
          className="flex flex-wrap items-center gap-1 border-b border-border-light px-3 py-1.5"
        >
          <button
            type="button"
            title="二级标题"
            onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}
            className={`cursor-pointer rounded p-1 text-ink-secondary hover:bg-subtle ${
              editor.isActive('heading', { level: 2 }) ? 'bg-brand-soft text-brand' : ''
            }`}
          >
            <Heading2 className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            title="加粗"
            onClick={() => editor.chain().focus().toggleBold().run()}
            className={`cursor-pointer rounded p-1 text-ink-secondary hover:bg-subtle ${
              editor.isActive('bold') ? 'bg-brand-soft text-brand' : ''
            }`}
          >
            <Bold className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            title="斜体"
            onClick={() => editor.chain().focus().toggleItalic().run()}
            className={`cursor-pointer rounded p-1 text-ink-secondary hover:bg-subtle ${
              editor.isActive('italic') ? 'bg-brand-soft text-brand' : ''
            }`}
          >
            <Italic className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            title="代码块"
            onClick={() => editor.chain().focus().toggleCodeBlock().run()}
            className={`cursor-pointer rounded p-1 text-ink-secondary hover:bg-subtle ${
              editor.isActive('codeBlock') ? 'bg-brand-soft text-brand' : ''
            }`}
          >
            <Code className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            title="无序列表"
            onClick={() => editor.chain().focus().toggleBulletList().run()}
            className={`cursor-pointer rounded p-1 text-ink-secondary hover:bg-subtle ${
              editor.isActive('bulletList') ? 'bg-brand-soft text-brand' : ''
            }`}
          >
            <List className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            title="有序列表"
            onClick={() => editor.chain().focus().toggleOrderedList().run()}
            className={`cursor-pointer rounded p-1 text-ink-secondary hover:bg-subtle ${
              editor.isActive('orderedList') ? 'bg-brand-soft text-brand' : ''
            }`}
          >
            <ListOrdered className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            title="任务复选列表"
            onClick={() => editor.chain().focus().toggleTaskList().run()}
            className={`cursor-pointer rounded p-1 text-ink-secondary hover:bg-subtle ${
              editor.isActive('taskList') ? 'bg-brand-soft text-brand' : ''
            }`}
          >
            <CheckSquare className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            title="引用块"
            onClick={() => editor.chain().focus().toggleBlockquote().run()}
            className={`cursor-pointer rounded p-1 text-ink-secondary hover:bg-subtle ${
              editor.isActive('blockquote') ? 'bg-brand-soft text-brand' : ''
            }`}
          >
            <Quote className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {/* 编辑主体：所见即所得 Tiptap 或规范 Markdown 源码编辑 */}
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {sourceMode ? (
          <textarea
            aria-label="Markdown 正文源码"
            data-testid="workspace-note-markdown-textarea"
            value={markdownSource}
            onChange={(e) => {
              setMarkdownSource(e.target.value);
              markdownRef.current = e.target.value;
              scheduleLocalPersist({ content: e.target.value });
            }}
            onBlur={() => void persistCurrentNote()}
            placeholder="在此编写规范 Markdown 正文…"
            className="h-full min-h-[280px] w-full resize-none bg-transparent font-mono text-xs leading-relaxed text-ink outline-none"
          />
        ) : (
          <div
            data-testid="workspace-note-tiptap-surface"
            className="prose-sm min-h-[280px] text-xs leading-relaxed text-ink [&_.ProseMirror]:min-h-[260px] [&_.ProseMirror]:outline-none [&_.ProseMirror_blockquote]:border-l-2 [&_.ProseMirror_blockquote]:border-brand [&_.ProseMirror_blockquote]:pl-3 [&_.ProseMirror_blockquote]:text-ink-secondary [&_.ProseMirror_code]:rounded [&_.ProseMirror_code]:bg-subtle [&_.ProseMirror_code]:px-1 [&_.ProseMirror_code]:font-mono [&_.ProseMirror_h1]:text-base [&_.ProseMirror_h1]:font-bold [&_.ProseMirror_h2]:text-sm [&_.ProseMirror_h2]:font-semibold [&_.ProseMirror_h3]:text-xs [&_.ProseMirror_h3]:font-semibold [&_.ProseMirror_pre]:rounded [&_.ProseMirror_pre]:bg-subtle [&_.ProseMirror_pre]:p-2.5 [&_.ProseMirror_ul[data-type='taskList']]:list-none [&_.ProseMirror_ul[data-type='taskList']]:pl-0 [&_.ProseMirror_ul[data-type='taskList']_li]:flex [&_.ProseMirror_ul[data-type='taskList']_li]:items-start [&_.ProseMirror_ul[data-type='taskList']_li]:gap-2"
          >
            <EditorContent editor={editor} />
          </div>
        )}
      </div>
    </div>
  );
}

export function WorkspaceNotesPanel({ canPushOnline, focusId }: WorkspaceNotesPanelProps) {
  const notes = useExtWorkspaceStore((s) => s.notes);
  const refreshNotes = useExtWorkspaceStore((s) => s.refreshNotes);
  const saveNote = useExtWorkspaceStore((s) => s.saveNote);
  const removeNote = useExtWorkspaceStore((s) => s.removeNote);

  const [keyword, setKeyword] = useState('');
  const [selectedTag, setSelectedTag] = useState<string>('');
  const [selectedUid, setSelectedUid] = useState<string | null>(null);

  // 搜索词或标签过滤实时触发隔离库 FTS5 / LIKE 查询
  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (!cancelled) {
        void refreshNotes(keyword, selectedTag || undefined);
      }
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [keyword, selectedTag, refreshNotes]);

  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const n of notes) {
      for (const t of n.tags) set.add(t);
    }
    return Array.from(set);
  }, [notes]);

  const handleCreateNote = useCallback(async () => {
    try {
      const created = await saveNote(
        {
          title: '未命名便签',
          content: '',
          pinned: false,
          tags: selectedTag ? [selectedTag] : [],
        },
        canPushOnline,
      );
      setSelectedUid(created.clientUid);
      toast.success('已新建本地便签');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  }, [saveNote, selectedTag, canPushOnline]);

  // 快捷键 Cmd/Ctrl+N 快速新建便签
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === 'n') {
        event.preventDefault();
        void handleCreateNote();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleCreateNote]);

  // 优先响应显式点选 -> URL focusId（匹配 clientUid 或 serverId）-> 列表首条
  const activeNote = useMemo(() => {
    if (selectedUid) {
      const hit = notes.find((n) => n.clientUid === selectedUid);
      if (hit) return hit;
    }
    if (focusId) {
      const hit = notes.find((n) => n.clientUid === focusId || n.serverId === focusId);
      if (hit) return hit;
    }
    return notes[0] ?? null;
  }, [notes, selectedUid, focusId]);

  const handleDeleteNote = async (clientUid: string) => {
    try {
      await removeNote(clientUid, canPushOnline);
      if (selectedUid === clientUid) {
        setSelectedUid(null);
      }
      toast.success('已删除便签');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  return (
    <div data-testid="workspace-notes-panel" className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-[280px_1fr]">
      {/* 左侧便签列表与 FTS5 搜索栏 */}
      <aside className="flex min-h-0 flex-col rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface">
        <div className="flex items-center gap-2 border-b border-border p-2.5">
          <div className="relative flex-1">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-ink-muted"
              aria-hidden="true"
            />
            <input
              type="text"
              aria-label="搜索便签"
              data-testid="workspace-notes-search-input"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="搜索标题或正文（FTS5 秒搜）…"
              className="h-8 w-full rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas pr-2.5 pl-8 text-xs text-ink outline-none focus:border-brand"
            />
          </div>
          <Button
            type="button"
            variant="primary"
            size="sm"
            data-testid="workspace-note-create-btn"
            title="新建便签 (Ctrl+N)"
            onClick={() => void handleCreateNote()}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            <span>新建</span>
          </Button>
        </div>

        {allTags.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1 border-b border-border-light px-2.5 py-1.5">
            <button
              type="button"
              onClick={() => setSelectedTag('')}
              className={`cursor-pointer rounded-full px-2 py-0.5 text-[10px] ${
                !selectedTag ? 'bg-brand-soft font-medium text-brand' : 'bg-subtle text-ink-secondary'
              }`}
            >
              全部
            </button>
            {allTags.map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setSelectedTag((prev) => (prev === t ? '' : t))}
                className={`cursor-pointer rounded-full px-2 py-0.5 text-[10px] ${
                  selectedTag === t
                    ? 'bg-brand-soft font-medium text-brand'
                    : 'bg-subtle text-ink-secondary'
                }`}
              >
                {t}
              </button>
            ))}
          </div>
        ) : null}

        <div className="flex-1 overflow-y-auto p-2">
          {notes.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-12 text-center text-xs text-ink-muted">
              <span>暂无匹配便签</span>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => void handleCreateNote()}
              >
                新建第一条 Markdown 便签
              </Button>
            </div>
          ) : (
            <ul className="flex flex-col gap-1">
              {notes.map((item) => {
                const isSelected = activeNote?.clientUid === item.clientUid;
                const isConflict = item.title.includes('（冲突副本 ');
                return (
                  <li key={item.clientUid}>
                    <button
                      type="button"
                      data-testid={`workspace-note-item-${item.clientUid}`}
                      onClick={() => setSelectedUid(item.clientUid)}
                      className={`flex w-full cursor-pointer flex-col gap-1 rounded-[var(--solid-desktop-radius-md)] border px-2.5 py-2 text-left transition-colors ${
                        isSelected
                          ? 'border-brand bg-brand-soft'
                          : 'border-transparent hover:bg-subtle'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="truncate text-xs font-medium text-ink">
                          {item.pinned ? '📌 ' : ''}
                          {item.title}
                        </span>
                        {isConflict ? (
                          <span className="shrink-0 rounded bg-warning-soft px-1.5 py-0.5 text-[10px] font-medium text-warning">
                            冲突副本
                          </span>
                        ) : item.dirty ? (
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning" title="待同步" />
                        ) : null}
                      </div>
                      <p className="line-clamp-2 text-[11px] text-ink-muted">
                        {item.content.replace(/[#>*`[\]-]/g, ' ').trim() || '空白便签'}
                      </p>
                      {item.tags.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {item.tags.slice(0, 3).map((tag) => (
                            <span
                              key={tag}
                              className="rounded bg-subtle px-1.5 py-0.5 text-[10px] text-ink-secondary"
                            >
                              {tag}
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </aside>

      {/* 右侧 Markdown 编辑器（key 绑定 clientUid + version 保障云端收敛后干净重挂载） */}
      {activeNote ? (
        <NoteEditorSurface
          key={`${activeNote.clientUid}:${activeNote.version}:${activeNote.syncSeq}`}
          note={activeNote}
          canPushOnline={canPushOnline}
          onDelete={handleDeleteNote}
        />
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-[var(--solid-desktop-radius-lg)] border border-dashed border-border bg-surface p-8 text-xs text-ink-muted">
          <p>选择左侧便签或按 Ctrl+N 新建一条 Markdown 便签</p>
          <p className="text-[11px]">支持离线编辑、FTS5 秒搜与多端并发冲突副本自动保留</p>
        </div>
      )}
    </div>
  );
}
