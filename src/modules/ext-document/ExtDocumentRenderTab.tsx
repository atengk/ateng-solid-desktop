import { CheckCircle2, ExternalLink, FileCode2, Play, Sparkles } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import {
  buildSafeWebAdminBookmarkUrl,
  listAvailableDocSeals,
  listDocTemplateOptions,
  normalizeDesktopApiError,
  openSafeExternalUrl,
  renderDocTemplate,
  type DocOperationResultVO,
  type DocSealOptionVO,
  type DocTemplateOptionVO,
} from '@/bridge';

/**
 * `ext-document` 子页签 2：「模板套打」（受 `ext:document:template:render` 权限门控）。
 * 消费 `GET /admin/ext/document/templates/options` 动态生成单条套打表单并提交 `POST /admin/ext/document/templates/{id}/render`，
 * 完成后无缝跳转至「生成记录与打印」预览（若无记录查询权则原地展示结果摘要）；重型建档与批量 Excel 渲染一键外跳 Web 后台。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface ExtDocumentRenderTabProps {
  webAdminUrl: string;
  canQueryRecords: boolean;
  onRenderedRecord: (result: DocOperationResultVO) => void;
}

export function ExtDocumentRenderTab({
  webAdminUrl,
  canQueryRecords,
  onRenderedRecord,
}: ExtDocumentRenderTabProps) {
  const [templates, setTemplates] = useState<DocTemplateOptionVO[]>([]);
  const [seals, setSeals] = useState<DocSealOptionVO[]>([]);
  const [selectedTemplateId, setSelectedTemplateId] = useState('');
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [sealBindings, setSealBindings] = useState<Record<string, string>>({});
  const [outputFormat, setOutputFormat] = useState<'PDF' | 'ORIGINAL'>('PDF');
  const [trialMode, setTrialMode] = useState(false);
  const [bizNo, setBizNo] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [lastResult, setLastResult] = useState<DocOperationResultVO | null>(null);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      listDocTemplateOptions(),
      listAvailableDocSeals().catch(() => []),
    ])
      .then(([tplList, sealList]) => {
        if (cancelled) return;
        setTemplates(tplList);
        setSeals(sealList);
        const first = tplList[0];
        if (first) {
          setSelectedTemplateId(first.id);
          const defaults: Record<string, string> = {};
          for (const f of first.fieldSchema) {
            defaults[f.name] = f.defaultValue ?? '';
          }
          setFieldValues(defaults);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          toast.error(normalizeDesktopApiError(err).msg);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const currentTemplate = templates.find((t) => t.id === selectedTemplateId) ?? null;

  const handleTemplateChange = (nextId: string) => {
    setSelectedTemplateId(nextId);
    const tpl = templates.find((t) => t.id === nextId);
    const defaults: Record<string, string> = {};
    if (tpl) {
      for (const f of tpl.fieldSchema) {
        defaults[f.name] = f.defaultValue ?? '';
      }
    }
    setFieldValues(defaults);
    setSealBindings({});
    setLastResult(null);
  };

  const handleOpenWebTemplates = async () => {
    if (!webAdminUrl.trim()) {
      toast.info('当前连接配置未设置 Web 管理后台地址');
      return;
    }
    try {
      await openSafeExternalUrl(
        buildSafeWebAdminBookmarkUrl(webAdminUrl, '/ext/document/templates'),
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!currentTemplate || submitting) return;

    const variables: Record<string, unknown> = {};
    const resolvedSeals: Record<string, string> = {};

    for (const field of currentTemplate.fieldSchema) {
      const isSeal = field.renderKind === 'IMAGE' || field.renderKind === 'FLOATING_SEAL';
      if (isSeal) {
        const chosenSealId = (sealBindings[field.name] ?? '').trim();
        if (field.required && !chosenSealId) {
          toast.error(`请为必填印章字段「${field.label || field.name}」选择可用视觉印章`);
          return;
        }
        if (chosenSealId) {
          resolvedSeals[field.name] = chosenSealId;
        }
      } else {
        const val = (fieldValues[field.name] ?? '').trim();
        if (field.required && !val) {
          toast.error(`请填写必填字段「${field.label || field.name}」`);
          return;
        }
        if (val) {
          variables[field.name] = val;
        }
      }
    }

    setSubmitting(true);
    try {
      const result = await renderDocTemplate(currentTemplate.id, {
        variables,
        ...(Object.keys(resolvedSeals).length > 0 ? { sealBindings: resolvedSeals } : {}),
        outputFormat,
        trial: trialMode,
        ...(bizNo.trim() ? { bizNo: bizNo.trim() } : {}),
      });
      setLastResult(result);
      toast.success(`模板套打生成成功：${result.filename}`);
      onRenderedRecord(result);
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div data-testid="ext-doc-render-tab" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-canvas px-4 py-3">
        <div className="flex items-center gap-2 text-xs text-ink-secondary">
          <Sparkles className="h-4 w-4 text-brand" aria-hidden="true" />
          <span>单条参数套打生成 PDF 后可立即预览与本机直打；模板建档与批量 Excel 套打请前往 Web 后台。</span>
        </div>
        <button
          type="button"
          data-testid="ext-doc-open-web-templates-btn"
          onClick={() => void handleOpenWebTemplates()}
          className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--solid-desktop-radius-md)] border border-border bg-surface px-2.5 py-1 text-xs font-medium text-brand hover:bg-subtle"
        >
          <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
          <span>前往 Web 后台（模板建档 / 批量渲染）</span>
        </button>
      </div>

      {templates.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-2 rounded-[var(--solid-desktop-radius-lg)] border border-dashed border-border bg-surface py-12 text-xs text-ink-secondary">
          <FileCode2 className="h-7 w-7 text-ink-tertiary" aria-hidden="true" />
          <span>暂无可用的启用文档模板</span>
        </div>
      ) : (
        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="space-y-4 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4"
        >
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <div className="md:col-span-2">
              <label
                htmlFor="ext-doc-template-select"
                className="mb-1 block text-xs font-medium text-ink"
              >
                选择可用模板
              </label>
              <select
                id="ext-doc-template-select"
                data-testid="ext-doc-template-select"
                value={selectedTemplateId}
                onChange={(e) => handleTemplateChange(e.target.value)}
                className="w-full rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 py-1.5 text-xs text-ink outline-none focus:border-brand"
              >
                {templates.map((tpl) => (
                  <option key={tpl.id} value={tpl.id}>
                    {tpl.templateName} ({tpl.templateCode} · {tpl.templateType})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor="ext-doc-output-format"
                className="mb-1 block text-xs font-medium text-ink"
              >
                输出格式
              </label>
              <select
                id="ext-doc-output-format"
                data-testid="ext-doc-output-format"
                value={outputFormat}
                onChange={(e) => setOutputFormat(e.target.value as 'PDF' | 'ORIGINAL')}
                className="w-full rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 py-1.5 text-xs text-ink outline-none focus:border-brand"
              >
                <option value="PDF">PDF（推荐，支持高清预览与本机直打）</option>
                <option value="ORIGINAL">保留模板原格式</option>
              </select>
            </div>
          </div>

          {currentTemplate ? (
            <div className="space-y-3 border-t border-border pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink-secondary">
                <span>
                  模板变量字段（共 {currentTemplate.fieldSchema.length} 项）
                </span>
                {currentTemplate.printPreset ? (
                  <span className="rounded bg-brand-soft px-2 py-0.5 text-brand">
                    打印预设：{currentTemplate.printPreset.paperSize} ·{' '}
                    {currentTemplate.printPreset.orientation}
                    {currentTemplate.printPreset.maxPrintCount
                      ? ` · 上限 ${currentTemplate.printPreset.maxPrintCount} 次`
                      : ''}
                  </span>
                ) : null}
              </div>

              {currentTemplate.fieldSchema.length === 0 ? (
                <p className="text-xs text-ink-secondary">该模板无必填动态参数，可直接渲染。</p>
              ) : (
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  {currentTemplate.fieldSchema.map((field) => {
                    const isSeal =
                      field.renderKind === 'IMAGE' || field.renderKind === 'FLOATING_SEAL';
                    return (
                      <div key={field.name}>
                        <label
                          htmlFor={`ext-doc-field-${field.name}`}
                          className="mb-1 block text-xs font-medium text-ink"
                        >
                          {field.label || field.name}
                          {field.required ? <span className="ml-0.5 text-danger">*</span> : null}
                        </label>
                        {isSeal ? (
                          <select
                            id={`ext-doc-field-${field.name}`}
                            data-testid={`ext-doc-field-seal-${field.name}`}
                            value={sealBindings[field.name] ?? ''}
                            onChange={(e) =>
                              setSealBindings((prev) => ({
                                ...prev,
                                [field.name]: e.target.value,
                              }))
                            }
                            className="w-full rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 py-1.5 text-xs text-ink outline-none focus:border-brand"
                          >
                            <option value="">不盖章</option>
                            {seals.map((seal) => (
                              <option key={seal.id} value={seal.id}>
                                {seal.sealName}（{seal.sealScope === 'PERSONAL' ? '个人章' : '企业公章'}）
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            id={`ext-doc-field-${field.name}`}
                            data-testid={`ext-doc-field-input-${field.name}`}
                            type="text"
                            value={fieldValues[field.name] ?? ''}
                            onChange={(e) =>
                              setFieldValues((prev) => ({
                                ...prev,
                                [field.name]: e.target.value,
                              }))
                            }
                            placeholder={field.exampleValue || `请输入 ${field.label || field.name}`}
                            className="w-full rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 py-1.5 text-xs text-ink outline-none focus:border-brand"
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="grid grid-cols-1 gap-3 border-t border-border pt-3 md:grid-cols-2">
                <div>
                  <label htmlFor="ext-doc-biz-no" className="mb-1 block text-xs font-medium text-ink">
                    关联业务单据号（可选）
                  </label>
                  <input
                    id="ext-doc-biz-no"
                    type="text"
                    value={bizNo}
                    onChange={(e) => setBizNo(e.target.value)}
                    placeholder="如：ORD-20261230-001"
                    className="w-full rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 py-1.5 text-xs text-ink outline-none focus:border-brand"
                  />
                </div>
                <div className="flex items-end pb-1">
                  <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-ink">
                    <input
                      type="checkbox"
                      checked={trialMode}
                      onChange={(e) => setTrialMode(e.target.checked)}
                      className="h-3.5 w-3.5 accent-brand"
                    />
                    <span>试渲染（24 小时临时保留策略）</span>
                  </label>
                </div>
              </div>
            </div>
          ) : null}

          <div className="flex items-center justify-end gap-2">
            <button
              type="submit"
              disabled={submitting || !currentTemplate}
              data-testid="ext-doc-render-submit-btn"
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--solid-desktop-radius-md)] bg-brand px-4 py-1.5 text-xs font-medium text-brand-ink hover:opacity-90 disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{submitting ? '正在套打生成…' : '立即单条套打生成'}</span>
            </button>
          </div>
        </form>
      )}

      {lastResult && !canQueryRecords ? (
        <div
          data-testid="ext-doc-render-result-card"
          className="flex items-center gap-2 rounded-[var(--solid-desktop-radius-lg)] border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-700 dark:text-emerald-300"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>
            套打完成：{lastResult.filename}（记录号：{lastResult.recordNo}，页数：{lastResult.pageCount}）
          </span>
        </div>
      ) : null}
    </div>
  );
}
