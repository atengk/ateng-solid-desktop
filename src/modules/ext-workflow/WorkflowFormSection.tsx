import { AlertTriangle, ExternalLink, FileText, Loader2, Paperclip } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import {
  normalizeDesktopApiError,
  openWorkflowAttachmentNative,
  type WorkflowAttachmentItemVO,
} from '@/bridge';
import { Button } from '@/core/ui/Button';
import {
  extractAttachmentItems,
  formatAttachmentSize,
  formatReadonlyFieldValue,
  isStandardWritableField,
  type ParsedWorkflowField,
} from './workflow-form-utils';

/**
 * 审批单动态表单渲染区：
 * - 完整渲染只读字段与标准单值可写/必填控件（文本、多行、数字、日期/区间/时间、下拉、单选、多选、开关）；
 * - 审批附件点击触发 Rust 托管下载至当前激活 `Scoped Local Vault` 的 `temp/` 目录并经系统默认软件直开
 *   （纯浏览器 28003 预览态自动降级为安全现签链接下载提示）；
 * - 遇到可写/必填明细子表、附件上传或复杂选择器时，展示一键带上下文外跳配套 Web 后台办理入口。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface WorkflowFormSectionProps {
  fields: readonly ParsedWorkflowField[];
  values: Record<string, unknown>;
  errors: Record<string, string>;
  hasComplexEditableFields: boolean;
  onChangeValue: (key: string, value: unknown) => void;
  onOpenWebFallback: () => void;
}

export function WorkflowFormSection({
  fields,
  values,
  errors,
  hasComplexEditableFields,
  onChangeValue,
  onOpenWebFallback,
}: WorkflowFormSectionProps) {
  const [openingFileId, setOpeningFileId] = useState<string | null>(null);

  const handleOpenAttachment = async (item: WorkflowAttachmentItemVO) => {
    if (openingFileId) return;
    setOpeningFileId(item.fileId);
    try {
      const result = await openWorkflowAttachmentNative(item.fileId, item.fileName);
      if (result.openedWithSystemApp) {
        toast.success(`已通过系统默认软件打开「${result.fileName}」（暂存于账号隔离库）`);
      } else if (result.browserDownloadUrl) {
        toast.info('纯浏览器预览态不支持直接调用本机默认软件，已为你打开安全现签下载链接');
        window.open(result.browserDownloadUrl, '_blank', 'noopener,noreferrer');
      } else {
        toast.info('纯浏览器预览态不支持本机直开，请在 Tauri 桌面客户端中体验');
      }
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setOpeningFileId(null);
    }
  };

  if (fields.length === 0) {
    return (
      <div className="rounded-[var(--solid-desktop-radius-md)] border border-dashed border-border px-4 py-5 text-center text-xs text-ink-muted">
        当前审批节点未配置可见表单字段
      </div>
    );
  }

  return (
    <div data-testid="ext-workflow-form-section" className="flex flex-col gap-3">
      {hasComplexEditableFields ? (
        <div
          data-testid="ext-workflow-complex-form-hint"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--solid-desktop-radius-md)] border border-warning/40 bg-warning-soft px-3 py-2 text-xs text-ink"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
            <span>
              当前审批节点包含可编辑明细子表、附件上传或组织选择器，建议前往配套 Web 管理后台完成完整填报。
            </span>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="ext-workflow-open-web-complex-btn"
            onClick={onOpenWebFallback}
          >
            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            <span>前往 Web 后台办理</span>
          </Button>
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {fields.map((field) => {
          const val = values[field.key];
          const errorMsg = errors[field.key];
          const writable = isStandardWritableField(field);
          const isFullWidth =
            field.type === 'textarea' ||
            field.type === 'subform' ||
            field.type === 'file-upload' ||
            field.type === 'checkbox';

          // 1. 附件字段：支持隔离库本机直开
          if (field.type === 'file-upload') {
            const attachments = extractAttachmentItems(val);
            return (
              <div
                key={field.key}
                className="flex flex-col gap-1.5 rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-canvas p-3 sm:col-span-2"
              >
                <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-ink-secondary">
                  <span className="flex items-center gap-1.5">
                    <Paperclip className="h-3.5 w-3.5 text-brand" aria-hidden="true" />
                    <span>{field.label}</span>
                    {field.permission === 'REQUIRED' ? (
                      <span className="text-danger">*</span>
                    ) : null}
                  </span>
                  <span className="text-[10px] text-ink-muted">
                    点击经隔离库暂存并由系统默认软件直开
                  </span>
                </div>
                {attachments.length === 0 ? (
                  <span className="text-xs text-ink-muted">暂无附件</span>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {attachments.map((att) => {
                      const busy = openingFileId === att.fileId;
                      return (
                        <div
                          key={att.fileId}
                          data-testid={`ext-workflow-attachment-${att.fileId}`}
                          className="flex items-center justify-between gap-2 rounded border border-border bg-surface px-2.5 py-1.5"
                        >
                          <div className="flex min-w-0 items-center gap-2 text-xs text-ink">
                            <FileText className="h-3.5 w-3.5 shrink-0 text-brand" aria-hidden="true" />
                            <span className="truncate font-medium">{att.fileName}</span>
                            {att.fileSize ? (
                              <span className="shrink-0 font-mono text-[10px] text-ink-muted">
                                {formatAttachmentSize(att.fileSize)}
                              </span>
                            ) : null}
                          </div>
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            disabled={busy}
                            data-testid={`ext-workflow-open-attachment-${att.fileId}`}
                            onClick={() => void handleOpenAttachment(att)}
                          >
                            {busy ? (
                              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                            ) : (
                              <ExternalLink className="h-3 w-3" aria-hidden="true" />
                            )}
                            <span>{busy ? '下载打开中…' : '本机直开'}</span>
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          }

          // 2. 明细子表：只读表格展示，内含附件列同样支持直开
          if (field.type === 'subform') {
            const rows = Array.isArray(val) ? val : [];
            return (
              <div
                key={field.key}
                className="flex flex-col gap-1.5 rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-canvas p-3 sm:col-span-2"
              >
                <div className="flex items-center justify-between text-[11px] font-medium text-ink-secondary">
                  <span>{field.label}（明细子表）</span>
                  <span className="font-mono text-[10px] text-ink-muted">共 {rows.length} 行</span>
                </div>
                {rows.length === 0 ? (
                  <span className="text-xs text-ink-muted">暂无明细记录</span>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead>
                        <tr className="border-b border-border text-[11px] text-ink-muted">
                          <th className="px-2 py-1.5 font-medium">#</th>
                          {field.children.map((col) => (
                            <th key={col.key} className="px-2 py-1.5 font-medium">
                              {col.label}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border-light">
                        {rows.map((row, idx) => {
                          const record =
                            row && typeof row === 'object'
                              ? (row as Record<string, unknown>)
                              : {};
                          return (
                            <tr key={`${field.key}-${idx}`}>
                              <td className="px-2 py-1.5 font-mono text-[11px] text-ink-muted">
                                {idx + 1}
                              </td>
                              {field.children.map((col) => {
                                const cellVal = record[col.key];
                                if (col.type === 'file-upload') {
                                  const cellFiles = extractAttachmentItems(cellVal);
                                  return (
                                    <td key={col.key} className="px-2 py-1.5">
                                      {cellFiles.length === 0 ? (
                                        <span className="text-ink-muted">—</span>
                                      ) : (
                                        <div className="flex flex-wrap gap-1">
                                          {cellFiles.map((att) => (
                                            <button
                                              key={att.fileId}
                                              type="button"
                                              onClick={() => void handleOpenAttachment(att)}
                                              className="inline-flex cursor-pointer items-center gap-1 rounded bg-brand-soft px-1.5 py-0.5 text-[11px] text-brand hover:underline"
                                            >
                                              <Paperclip className="h-3 w-3" aria-hidden="true" />
                                              <span>{att.fileName}</span>
                                            </button>
                                          ))}
                                        </div>
                                      )}
                                    </td>
                                  );
                                }
                                return (
                                  <td key={col.key} className="px-2 py-1.5 text-ink">
                                    {formatReadonlyFieldValue(col, cellVal)}
                                  </td>
                                );
                              })}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            );
          }

          // 3. 标准可写/必填控件
          if (writable) {
            return (
              <div
                key={field.key}
                className={`flex flex-col gap-1 ${isFullWidth ? 'sm:col-span-2' : ''}`}
              >
                <label
                  htmlFor={`wf-field-${field.key}`}
                  className="flex items-center gap-1 text-[11px] font-medium text-ink"
                >
                  <span>{field.label}</span>
                  {field.permission === 'REQUIRED' ? (
                    <span className="text-danger" aria-label="必填">
                      *
                    </span>
                  ) : null}
                </label>

                {field.type === 'textarea' ? (
                  <textarea
                    id={`wf-field-${field.key}`}
                    data-testid={`wf-input-${field.key}`}
                    rows={3}
                    placeholder={field.placeholder || `请输入${field.label}`}
                    value={String(val ?? '')}
                    onChange={(e) => onChangeValue(field.key, e.target.value)}
                    className="rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 py-1.5 text-xs text-ink outline-none focus:border-brand"
                  />
                ) : field.type === 'input-number' ? (
                  <input
                    id={`wf-field-${field.key}`}
                    data-testid={`wf-input-${field.key}`}
                    type="number"
                    min={field.min}
                    max={field.max}
                    step={field.step ?? 'any'}
                    placeholder={field.placeholder || `请输入${field.label}`}
                    value={val === null || val === undefined ? '' : String(val)}
                    onChange={(e) => {
                      const raw = e.target.value;
                      onChangeValue(field.key, raw === '' ? '' : Number(raw));
                    }}
                    className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 font-mono text-xs text-ink outline-none focus:border-brand"
                  />
                ) : field.type === 'date-picker' ? (
                  <input
                    id={`wf-field-${field.key}`}
                    data-testid={`wf-input-${field.key}`}
                    type="date"
                    value={String(val ?? '').slice(0, 10)}
                    onChange={(e) => onChangeValue(field.key, e.target.value)}
                    className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 font-mono text-xs text-ink outline-none focus:border-brand"
                  />
                ) : field.type === 'time-picker' ? (
                  <input
                    id={`wf-field-${field.key}`}
                    data-testid={`wf-input-${field.key}`}
                    type="time"
                    value={String(val ?? '')}
                    onChange={(e) => onChangeValue(field.key, e.target.value)}
                    className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 font-mono text-xs text-ink outline-none focus:border-brand"
                  />
                ) : field.type === 'date-range' ? (
                  <div className="flex items-center gap-2">
                    <input
                      id={`wf-field-${field.key}`}
                      data-testid={`wf-input-${field.key}-start`}
                      type="date"
                      value={Array.isArray(val) ? String(val[0] ?? '').slice(0, 10) : ''}
                      onChange={(e) => {
                        const endVal = Array.isArray(val) ? String(val[1] ?? '') : '';
                        onChangeValue(field.key, [e.target.value, endVal]);
                      }}
                      className="h-8 flex-1 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2 font-mono text-xs text-ink outline-none focus:border-brand"
                    />
                    <span className="text-xs text-ink-muted">至</span>
                    <input
                      data-testid={`wf-input-${field.key}-end`}
                      type="date"
                      value={Array.isArray(val) ? String(val[1] ?? '').slice(0, 10) : ''}
                      onChange={(e) => {
                        const startVal = Array.isArray(val) ? String(val[0] ?? '') : '';
                        onChangeValue(field.key, [startVal, e.target.value]);
                      }}
                      className="h-8 flex-1 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2 font-mono text-xs text-ink outline-none focus:border-brand"
                    />
                  </div>
                ) : field.type === 'switch' ? (
                  <label className="inline-flex h-8 cursor-pointer items-center gap-2 text-xs text-ink">
                    <input
                      id={`wf-field-${field.key}`}
                      data-testid={`wf-input-${field.key}`}
                      type="checkbox"
                      checked={Boolean(val)}
                      onChange={(e) => onChangeValue(field.key, e.target.checked)}
                      className="h-4 w-4 accent-[var(--solid-desktop-brand)]"
                    />
                    <span>{val ? '是' : '否'}</span>
                  </label>
                ) : field.type === 'radio' && field.options.length > 0 ? (
                  <div className="flex flex-wrap gap-3 pt-1">
                    {field.options.map((opt) => (
                      <label
                        key={opt.value}
                        className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-ink"
                      >
                        <input
                          type="radio"
                          name={`wf-radio-${field.key}`}
                          data-testid={`wf-input-${field.key}-${opt.value}`}
                          checked={String(val ?? '') === opt.value}
                          onChange={() => onChangeValue(field.key, opt.value)}
                          className="accent-[var(--solid-desktop-brand)]"
                        />
                        <span>{opt.label}</span>
                      </label>
                    ))}
                  </div>
                ) : field.type === 'checkbox' && field.options.length > 0 ? (
                  <div className="flex flex-wrap gap-3 pt-1">
                    {field.options.map((opt) => {
                      const currentArr = Array.isArray(val) ? val.map(String) : [];
                      const checked = currentArr.includes(opt.value);
                      return (
                        <label
                          key={opt.value}
                          className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-ink"
                        >
                          <input
                            type="checkbox"
                            data-testid={`wf-input-${field.key}-${opt.value}`}
                            checked={checked}
                            onChange={(e) => {
                              const next = e.target.checked
                                ? [...currentArr, opt.value]
                                : currentArr.filter((item) => item !== opt.value);
                              onChangeValue(field.key, next);
                            }}
                            className="accent-[var(--solid-desktop-brand)]"
                          />
                          <span>{opt.label}</span>
                        </label>
                      );
                    })}
                  </div>
                ) : (field.type === 'select' || field.type === 'dict-select') &&
                  field.options.length > 0 ? (
                  <select
                    id={`wf-field-${field.key}`}
                    data-testid={`wf-input-${field.key}`}
                    value={String(val ?? '')}
                    onChange={(e) => onChangeValue(field.key, e.target.value)}
                    className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2 text-xs text-ink outline-none focus:border-brand"
                  >
                    <option value="">请选择{field.label}</option>
                    {field.options.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    id={`wf-field-${field.key}`}
                    data-testid={`wf-input-${field.key}`}
                    type="text"
                    placeholder={field.placeholder || `请输入${field.label}`}
                    value={String(val ?? '')}
                    onChange={(e) => onChangeValue(field.key, e.target.value)}
                    className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 text-xs text-ink outline-none focus:border-brand"
                  />
                )}

                {errorMsg ? (
                  <span
                    role="alert"
                    data-testid={`wf-error-${field.key}`}
                    className="text-[11px] text-danger"
                  >
                    {errorMsg}
                  </span>
                ) : null}
              </div>
            );
          }

          // 4. 只读字段展示
          return (
            <div
              key={field.key}
              className={`rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-subtle px-3 py-2 ${
                isFullWidth ? 'sm:col-span-2' : ''
              }`}
            >
              <div className="text-[11px] text-ink-muted">{field.label}</div>
              <div className="mt-0.5 text-xs font-medium break-words whitespace-pre-wrap text-ink">
                {formatReadonlyFieldValue(field, val)}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
