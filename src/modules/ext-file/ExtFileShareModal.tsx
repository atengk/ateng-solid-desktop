import { Check, Copy, KeyRound, Link2, Sparkles, X } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import {
  buildPublicFileShareUrl,
  copyFileShareText,
  createMyFileShare,
  formatFileSize,
  normalizeDesktopApiError,
  type ExtFileVO,
  type FileShareVO,
} from '@/bridge';

/**
 * 个人快传文件创建受控外链对话框：
 * 支持选择有效期（1/7/30 天或永久）、可选 4~8 位字母数字提取码及最大下载次数，
 * 生成后立即展示 `<apiBaseUrl>/public/ext/file/share/{shareCode}` 与一键复制按钮。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface ExtFileShareModalProps {
  file: ExtFileVO;
  apiBaseUrl: string;
  onClose: () => void;
  onCreated: (share: FileShareVO) => void;
}

const EXTRACT_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateRandomExtractCode(): string {
  let out = '';
  for (let i = 0; i < 4; i += 1) {
    out += EXTRACT_CODE_CHARS[Math.floor(Math.random() * EXTRACT_CODE_CHARS.length)] ?? 'A';
  }
  return out;
}

export function ExtFileShareModal({
  file,
  apiBaseUrl,
  onClose,
  onCreated,
}: ExtFileShareModalProps) {
  const [expireChoice, setExpireChoice] = useState<'1' | '7' | '30' | 'permanent'>('7');
  const [extractCode, setExtractCode] = useState('');
  const [maxDownloads, setMaxDownloads] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [createdShare, setCreatedShare] = useState<FileShareVO | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;

    const trimmedCode = extractCode.trim();
    if (trimmedCode && !/^[A-Za-z0-9]{4,8}$/.test(trimmedCode)) {
      toast.error('提取码仅允许 4~8 位字母或数字');
      return;
    }

    const parsedMax = maxDownloads.trim() ? Number(maxDownloads.trim()) : null;
    if (parsedMax !== null && (!Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > 99999)) {
      toast.error('最大下载次数需为 1~99999 之间的整数');
      return;
    }

    setSubmitting(true);
    try {
      const share = await createMyFileShare({
        fileId: file.id,
        ...(expireChoice === 'permanent'
          ? { permanent: true }
          : { expireDays: Number(expireChoice), permanent: false }),
        ...(trimmedCode ? { extractCode: trimmedCode } : {}),
        ...(parsedMax !== null ? { maxDownloads: parsedMax } : {}),
      });
      setCreatedShare(share);
      onCreated(share);
      toast.success('受控外链创建成功');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setSubmitting(false);
    }
  };

  const shareUrl = createdShare ? buildPublicFileShareUrl(apiBaseUrl, createdShare.shareCode) : '';

  const handleCopyShare = async (includeCode: boolean) => {
    if (!createdShare) return;
    const text =
      includeCode && createdShare.extractCode
        ? `链接：${shareUrl}\n提取码：${createdShare.extractCode}`
        : shareUrl;
    try {
      await copyFileShareText(text);
      setCopied(true);
      toast.success(includeCode && createdShare.extractCode ? '已复制外链与提取码' : '已复制公开外链');
      window.setTimeout(() => setCopied(false), 1800);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '复制失败');
    }
  };

  return (
    <div
      data-testid="ext-file-share-modal-backdrop"
      className="fixed inset-0 z-40 flex items-center justify-center bg-slate-950/35 p-4 backdrop-blur-[1px]"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="创建受控外链"
        data-testid="ext-file-share-modal"
        className="w-full max-w-[440px] rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface shadow-2xl"
      >
        <header className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2 text-xs font-semibold text-ink">
            <Link2 className="h-4 w-4 text-brand" aria-hidden="true" />
            <span>创建受控外链</span>
          </div>
          <button
            type="button"
            aria-label="关闭创建外链弹窗"
            onClick={onClose}
            className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded text-ink-secondary hover:bg-subtle hover:text-ink"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </header>

        <div className="p-4">
          <div className="mb-3 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-3 py-2">
            <p className="truncate text-xs font-medium text-ink" title={file.originalName}>
              {file.originalName}
            </p>
            <p className="mt-0.5 text-[11px] text-ink-secondary tabular-nums">
              大小：{formatFileSize(file.fileSize)}
            </p>
          </div>

          {createdShare ? (
            <div data-testid="ext-file-share-created-panel" className="space-y-3">
              <div className="rounded-[var(--solid-desktop-radius-md)] border border-emerald-500/30 bg-emerald-500/10 p-3">
                <p className="text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                  外链已生效（凭提取链接即可免登录访问）
                </p>
                <p
                  data-testid="ext-file-created-share-url"
                  className="mt-1.5 break-all rounded bg-surface px-2 py-1.5 font-mono text-[11px] text-ink"
                >
                  {shareUrl}
                </p>
                {createdShare.extractCode ? (
                  <div className="mt-2 flex items-center gap-2 text-xs text-ink">
                    <KeyRound className="h-3.5 w-3.5 text-brand" aria-hidden="true" />
                    <span>提取码：</span>
                    <span
                      data-testid="ext-file-created-extract-code"
                      className="rounded bg-surface px-2 py-0.5 font-mono font-semibold text-brand"
                    >
                      {createdShare.extractCode}
                    </span>
                  </div>
                ) : null}
              </div>

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  data-testid="ext-file-copy-created-url"
                  onClick={() => void handleCopyShare(false)}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-3 py-1.5 text-xs font-medium text-ink hover:bg-subtle"
                >
                  {copied ? (
                    <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <span>复制链接</span>
                </button>
                {createdShare.extractCode ? (
                  <button
                    type="button"
                    data-testid="ext-file-copy-created-with-code"
                    onClick={() => void handleCopyShare(true)}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--solid-desktop-radius-md)] bg-brand px-3 py-1.5 text-xs font-medium text-brand-ink hover:opacity-90"
                  >
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>复制链接 + 提取码</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={onClose}
                  className="inline-flex cursor-pointer items-center rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-1.5 text-xs font-medium text-ink hover:opacity-90"
                >
                  完成
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-ink">有效期</label>
                <div className="grid grid-cols-4 gap-1.5">
                  {(
                    [
                      { value: '1', label: '1 天' },
                      { value: '7', label: '7 天' },
                      { value: '30', label: '30 天' },
                      { value: 'permanent', label: '永久有效' },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      data-testid={`ext-file-share-expire-${opt.value}`}
                      onClick={() => setExpireChoice(opt.value)}
                      className={`cursor-pointer rounded-[var(--solid-desktop-radius-md)] border px-2 py-1.5 text-xs font-medium transition-colors ${
                        expireChoice === opt.value
                          ? 'border-brand bg-brand-soft text-brand'
                          : 'border-border bg-canvas text-ink-secondary hover:bg-subtle hover:text-ink'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label
                    htmlFor="ext-file-extract-code-input"
                    className="text-xs font-medium text-ink"
                  >
                    提取码（可选，4~8 位字母数字）
                  </label>
                  <button
                    type="button"
                    data-testid="ext-file-share-gen-code"
                    onClick={() => setExtractCode(generateRandomExtractCode())}
                    className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-brand hover:underline"
                  >
                    <Sparkles className="h-3 w-3" aria-hidden="true" />
                    <span>随机生成</span>
                  </button>
                </div>
                <input
                  id="ext-file-extract-code-input"
                  data-testid="ext-file-share-extract-code-input"
                  type="text"
                  maxLength={8}
                  value={extractCode}
                  onChange={(e) => setExtractCode(e.target.value)}
                  placeholder="留空则免提取码直接下载"
                  className="w-full rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-ink outline-none focus:border-brand"
                />
              </div>

              <div>
                <label
                  htmlFor="ext-file-max-downloads-input"
                  className="mb-1 block text-xs font-medium text-ink"
                >
                  最大下载次数（可选，留空不限制）
                </label>
                <input
                  id="ext-file-max-downloads-input"
                  data-testid="ext-file-share-max-downloads-input"
                  type="number"
                  min={1}
                  max={99999}
                  value={maxDownloads}
                  onChange={(e) => setMaxDownloads(e.target.value)}
                  placeholder="例如：10"
                  className="w-full rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 py-1.5 text-xs text-ink outline-none focus:border-brand"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="cursor-pointer rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-3 py-1.5 text-xs font-medium text-ink-secondary hover:bg-subtle hover:text-ink"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  data-testid="ext-file-share-submit-btn"
                  className="cursor-pointer rounded-[var(--solid-desktop-radius-md)] bg-brand px-3.5 py-1.5 text-xs font-medium text-brand-ink hover:opacity-90 disabled:opacity-50"
                >
                  {submitting ? '生成中…' : '生成受控外链'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
