import { CheckCircle2, ExternalLink, FileUp, ShieldCheck, Stamp } from 'lucide-react';
import { useEffect, useState, type ChangeEvent, type FormEvent } from 'react';
import { toast } from 'sonner';
import {
  buildSafeWebAdminBookmarkUrl,
  executeDocGovernance,
  isTauriRuntime,
  listAvailableDocSeals,
  normalizeDesktopApiError,
  openSafeExternalUrl,
  pageDocRecords,
  pickLocalPdfForGovern,
  uploadBrowserPdfFileForGovern,
  uploadLocalPdfForGovern,
  type DocOperationResultVO,
  type DocRecordPageItemVO,
  type DocSealOptionVO,
  type DocumentGovernanceSpec,
  type GovernLocalPdfUploadResult,
} from '@/bridge';

/**
 * `ext-document` 子页签 3：「快速 PDF 处理」（受 `ext:document:govern:execute` 权限门控）。
 * 支持对已有未清理归档记录或本地 `<= 20 MB` PDF 施加文字水印与加盖可用企业视觉印章；
 * 印章建档与高危 PDF 去密提供一键安全外跳配套 Web 管理后台入口。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface ExtDocumentGovernTabProps {
  webAdminUrl: string;
  initialSourceRecordId?: string | null;
  canQueryRecords: boolean;
  onGovernedRecord: (result: DocOperationResultVO) => void;
}

export function ExtDocumentGovernTab({
  webAdminUrl,
  initialSourceRecordId,
  canQueryRecords,
  onGovernedRecord,
}: ExtDocumentGovernTabProps) {
  const tauriMode = isTauriRuntime();

  const [sourceMode, setSourceMode] = useState<'record' | 'local'>(
    initialSourceRecordId || canQueryRecords ? 'record' : 'local',
  );
  const [records, setRecords] = useState<DocRecordPageItemVO[]>([]);
  const [sourceRecordId, setSourceRecordId] = useState(initialSourceRecordId ?? '');
  const [uploadedLocal, setUploadedLocal] = useState<GovernLocalPdfUploadResult | null>(null);
  const [uploadingLocal, setUploadingLocal] = useState(false);

  const [seals, setSeals] = useState<DocSealOptionVO[]>([]);
  const [enableWatermark, setEnableWatermark] = useState(true);
  const [watermarkText, setWatermarkText] = useState('内部资料 · 严禁外传');
  const [watermarkOpacity, setWatermarkOpacity] = useState(0.25);
  const [watermarkRotation, setWatermarkRotation] = useState(35);

  const [enableSeal, setEnableSeal] = useState(false);
  const [selectedSealId, setSelectedSealId] = useState('');
  const [sealPositionMode, setSealPositionMode] = useState<'COORDINATE' | 'KEYWORD' | 'CROSS_PAGE'>(
    'COORDINATE',
  );
  const [sealPageNo, setSealPageNo] = useState(1);
  const [sealX, setSealX] = useState(360);
  const [sealY, setSealY] = useState(120);
  const [sealKeyword, setSealKeyword] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [lastResult, setLastResult] = useState<DocOperationResultVO | null>(null);

  useEffect(() => {
    let cancelled = false;
    void listAvailableDocSeals()
      .then((list) => {
        if (cancelled) return;
        setSeals(list);
        if (list[0]) {
          setSelectedSealId(list[0].id);
        }
      })
      .catch(() => {
        // ignore if no seals available
      });

    if (canQueryRecords) {
      void pageDocRecords({ current: 1, size: 20, artifactCleaned: 0 })
        .then((res) => {
          if (cancelled) return;
          const valid = res.records.filter((r) => !r.artifactCleaned);
          setRecords(valid);
          if (!initialSourceRecordId && valid[0]) {
            setSourceRecordId(valid[0].id);
          }
        })
        .catch(() => {
          // ignore
        });
    }

    return () => {
      cancelled = true;
    };
  }, [canQueryRecords, initialSourceRecordId]);

  const handlePickNativeLocalPdf = async () => {
    try {
      const picked = await pickLocalPdfForGovern();
      if (!picked) return;
      setUploadingLocal(true);
      const uploaded = await uploadLocalPdfForGovern(picked);
      setUploadedLocal(uploaded);
      toast.success(`已安全上传本地 PDF：${uploaded.filename}`);
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setUploadingLocal(false);
    }
  };

  const handleBrowserFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setUploadingLocal(true);
    try {
      const uploaded = await uploadBrowserPdfFileForGovern(file);
      setUploadedLocal(uploaded);
      toast.success(`已上传本地 PDF：${uploaded.filename}`);
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setUploadingLocal(false);
    }
  };

  const handleOpenWebPage = async (path: string) => {
    if (!webAdminUrl.trim()) {
      toast.info('当前连接配置未设置 Web 管理后台地址');
      return;
    }
    try {
      await openSafeExternalUrl(buildSafeWebAdminBookmarkUrl(webAdminUrl, path));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;

    if (!enableWatermark && !enableSeal) {
      toast.error('请至少开启「防泄密文字水印」或「加盖可用企业印章」其中一项处理');
      return;
    }
    if (sourceMode === 'record' && !sourceRecordId.trim()) {
      toast.error('请选择一条未清理的归档 PDF 记录');
      return;
    }
    if (sourceMode === 'local' && !uploadedLocal?.uploadToken) {
      toast.error('请先选择并上传一份待处理的本地 PDF 文档');
      return;
    }
    if (enableWatermark && !watermarkText.trim()) {
      toast.error('请输入文字水印内容');
      return;
    }
    if (enableWatermark && (watermarkOpacity < 0.05 || watermarkOpacity > 1)) {
      toast.error('水印不透明度须在 0.05 至 1 之间');
      return;
    }
    if (enableWatermark && (watermarkRotation < -90 || watermarkRotation > 90)) {
      toast.error('水印倾角须在 -90° 至 90° 之间');
      return;
    }
    if (enableSeal && !selectedSealId.trim()) {
      toast.error('请选择要加盖的可用企业/个人视觉印章');
      return;
    }
    if (enableSeal && sealPositionMode === 'KEYWORD' && !sealKeyword.trim()) {
      toast.error('关键字盖章模式必须填写锚点关键字');
      return;
    }

    const governance: DocumentGovernanceSpec = {
      ...(enableWatermark
        ? {
            watermark: {
              text: watermarkText.trim(),
              layer: 'OVERLAY',
              opacity: watermarkOpacity,
              rotation: watermarkRotation,
              fontSize: 28,
              colorHex: '#64748B',
            },
          }
        : {}),
      ...(enableSeal
        ? {
            seals: [
              {
                sealId: selectedSealId,
                positionMode: sealPositionMode,
                ...(sealPositionMode === 'COORDINATE'
                  ? { pageNo: sealPageNo, x: sealX, y: sealY }
                  : sealPositionMode === 'KEYWORD'
                    ? { keyword: sealKeyword.trim(), matchMode: 'FIRST' }
                    : {}),
              },
            ],
          }
        : {}),
    };

    setSubmitting(true);
    try {
      const result = await executeDocGovernance({
        ...(sourceMode === 'record'
          ? { sourceRecordId: sourceRecordId.trim() }
          : { uploadToken: uploadedLocal!.uploadToken }),
        governance,
      });
      setLastResult(result);
      toast.success(`PDF 快速处理完成：${result.filename}`);
      onGovernedRecord(result);
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div data-testid="ext-doc-govern-tab" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-canvas px-4 py-3">
        <div className="flex items-center gap-2 text-xs text-ink-secondary">
          <ShieldCheck className="h-4 w-4 text-brand" aria-hidden="true" />
          <span>轻量支持平铺文字水印与加盖可用视觉印章；印章建档与高危 PDF 去密请前往 Web 管理后台。</span>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid="ext-doc-open-web-seals-btn"
            onClick={() => void handleOpenWebPage('/ext/document/seals')}
            className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--solid-desktop-radius-md)] border border-border bg-surface px-2.5 py-1 text-xs font-medium text-brand hover:bg-subtle"
          >
            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            <span>印章建档</span>
          </button>
          <button
            type="button"
            data-testid="ext-doc-open-web-decrypt-btn"
            onClick={() => void handleOpenWebPage('/ext/document/govern')}
            className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--solid-desktop-radius-md)] border border-border bg-surface px-2.5 py-1 text-xs font-medium text-brand hover:bg-subtle"
          >
            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            <span>高危去密 (Web)</span>
          </button>
        </div>
      </div>

      <form
        noValidate
        onSubmit={(e) => void handleSubmit(e)}
        className="space-y-4 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4"
      >
        {/* 来源选择：已有归档记录 vs 本地 PDF 上传 */}
        <div>
          <span className="mb-1.5 block text-xs font-medium text-ink">待处理 PDF 来源</span>
          <div className="flex flex-wrap items-center gap-2">
            {canQueryRecords ? (
              <button
                type="button"
                data-testid="ext-doc-govern-source-record"
                onClick={() => setSourceMode('record')}
                className={`cursor-pointer rounded-[var(--solid-desktop-radius-md)] border px-3 py-1.5 text-xs font-medium ${
                  sourceMode === 'record'
                    ? 'border-brand bg-brand-soft text-brand'
                    : 'border-border bg-canvas text-ink-secondary hover:text-ink'
                }`}
              >
                已有归档 PDF 记录
              </button>
            ) : null}
            <button
              type="button"
              data-testid="ext-doc-govern-source-local"
              onClick={() => setSourceMode('local')}
              className={`cursor-pointer rounded-[var(--solid-desktop-radius-md)] border px-3 py-1.5 text-xs font-medium ${
                sourceMode === 'local'
                  ? 'border-brand bg-brand-soft text-brand'
                  : 'border-border bg-canvas text-ink-secondary hover:text-ink'
              }`}
            >
              本地 PDF 文件（≤ 20 MB）
            </button>
          </div>

          <div className="mt-2.5">
            {sourceMode === 'record' && canQueryRecords ? (
              <select
                aria-label="选择归档 PDF 记录"
                data-testid="ext-doc-govern-record-select"
                value={sourceRecordId}
                onChange={(e) => setSourceRecordId(e.target.value)}
                className="w-full rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 py-1.5 text-xs text-ink outline-none focus:border-brand"
              >
                <option value="">请选择一条未清理的归档记录</option>
                {records.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.artifactFilename || r.recordNo}（{r.recordNo}）
                  </option>
                ))}
              </select>
            ) : (
              <div className="flex flex-wrap items-center gap-3">
                {tauriMode ? (
                  <button
                    type="button"
                    disabled={uploadingLocal}
                    data-testid="ext-doc-govern-pick-local-btn"
                    onClick={() => void handlePickNativeLocalPdf()}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-3 py-1.5 text-xs font-medium text-ink hover:bg-subtle disabled:opacity-50"
                  >
                    <FileUp className="h-3.5 w-3.5 text-brand" aria-hidden="true" />
                    <span>{uploadingLocal ? '上传会话中…' : '选择并上传本地 PDF'}</span>
                  </button>
                ) : (
                  <input
                    type="file"
                    accept="application/pdf,.pdf"
                    data-testid="ext-doc-govern-browser-file-input"
                    disabled={uploadingLocal}
                    onChange={(e) => void handleBrowserFileChange(e)}
                    className="text-xs text-ink"
                  />
                )}
                {uploadedLocal ? (
                  <span
                    data-testid="ext-doc-govern-uploaded-badge"
                    className="rounded bg-emerald-500/15 px-2 py-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-300"
                  >
                    已就绪：{uploadedLocal.filename}（{uploadedLocal.uploadMode}）
                  </span>
                ) : null}
              </div>
            )}
          </div>
        </div>

        {/* 1. 防泄密文字水印配置 */}
        <div className="space-y-2.5 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas p-3">
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-semibold text-ink">
            <input
              type="checkbox"
              data-testid="ext-doc-govern-watermark-toggle"
              checked={enableWatermark}
              onChange={(e) => setEnableWatermark(e.target.checked)}
              className="h-3.5 w-3.5 accent-brand"
            />
            <span>施加防泄密平铺文字水印</span>
          </label>

          {enableWatermark ? (
            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
              <div className="md:col-span-2">
                <label className="mb-1 block text-[11px] text-ink-secondary">水印文案</label>
                <input
                  type="text"
                  data-testid="ext-doc-govern-watermark-text"
                  value={watermarkText}
                  onChange={(e) => setWatermarkText(e.target.value)}
                  maxLength={100}
                  className="w-full rounded border border-border bg-surface px-2.5 py-1.5 text-xs text-ink outline-none focus:border-brand"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="mb-1 block text-[11px] text-ink-secondary">不透明度</label>
                  <input
                    type="number"
                    min={0.05}
                    max={1}
                    step={0.05}
                    value={watermarkOpacity}
                    onChange={(e) => setWatermarkOpacity(Number(e.target.value) || 0.25)}
                    className="w-full rounded border border-border bg-surface px-2 py-1.5 font-mono text-xs text-ink"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-ink-secondary">倾角(°)</label>
                  <input
                    type="number"
                    min={-90}
                    max={90}
                    value={watermarkRotation}
                    onChange={(e) => setWatermarkRotation(Number(e.target.value) || 0)}
                    className="w-full rounded border border-border bg-surface px-2 py-1.5 font-mono text-xs text-ink"
                  />
                </div>
              </div>
            </div>
          ) : null}
        </div>

        {/* 2. 加盖可用企业视觉印章配置 */}
        <div className="space-y-2.5 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas p-3">
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-semibold text-ink">
            <input
              type="checkbox"
              data-testid="ext-doc-govern-seal-toggle"
              checked={enableSeal}
              onChange={(e) => setEnableSeal(e.target.checked)}
              className="h-3.5 w-3.5 accent-brand"
            />
            <span>加盖可用企业/个人视觉印章（仅版式视觉盖章，非 CA 电签）</span>
          </label>

          {enableSeal ? (
            <div className="space-y-2.5">
              <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[11px] text-ink-secondary">选择可用印章</label>
                  <select
                    data-testid="ext-doc-govern-seal-select"
                    value={selectedSealId}
                    onChange={(e) => setSelectedSealId(e.target.value)}
                    className="w-full rounded border border-border bg-surface px-2.5 py-1.5 text-xs text-ink outline-none focus:border-brand"
                  >
                    {seals.length === 0 ? (
                      <option value="">暂无可用视觉印章</option>
                    ) : (
                      seals.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.sealName}（{s.sealScope === 'PERSONAL' ? '个人章' : '企业公章'}）
                        </option>
                      ))
                    )}
                  </select>
                </div>

                <div>
                  <label className="mb-1 block text-[11px] text-ink-secondary">盖章定位模式</label>
                  <select
                    data-testid="ext-doc-govern-seal-mode"
                    value={sealPositionMode}
                    onChange={(e) =>
                      setSealPositionMode(
                        e.target.value as 'COORDINATE' | 'KEYWORD' | 'CROSS_PAGE',
                      )
                    }
                    className="w-full rounded border border-border bg-surface px-2.5 py-1.5 text-xs text-ink outline-none focus:border-brand"
                  >
                    <option value="COORDINATE">指定页码与坐标</option>
                    <option value="KEYWORD">按正文关键字定位</option>
                    <option value="CROSS_PAGE">跨页骑缝章</option>
                  </select>
                </div>
              </div>

              {sealPositionMode === 'COORDINATE' ? (
                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label className="mb-1 block text-[11px] text-ink-secondary">页码(1-based)</label>
                    <input
                      type="number"
                      min={1}
                      value={sealPageNo}
                      onChange={(e) => setSealPageNo(Math.max(1, Number(e.target.value) || 1))}
                      className="w-full rounded border border-border bg-surface px-2 py-1 font-mono text-xs text-ink"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-ink-secondary">X 坐标(pt)</label>
                    <input
                      type="number"
                      value={sealX}
                      onChange={(e) => setSealX(Number(e.target.value) || 0)}
                      className="w-full rounded border border-border bg-surface px-2 py-1 font-mono text-xs text-ink"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-ink-secondary">Y 坐标(pt)</label>
                    <input
                      type="number"
                      value={sealY}
                      onChange={(e) => setSealY(Number(e.target.value) || 0)}
                      className="w-full rounded border border-border bg-surface px-2 py-1 font-mono text-xs text-ink"
                    />
                  </div>
                </div>
              ) : sealPositionMode === 'KEYWORD' ? (
                <div>
                  <label className="mb-1 block text-[11px] text-ink-secondary">锚点关键字</label>
                  <input
                    type="text"
                    data-testid="ext-doc-govern-seal-keyword"
                    value={sealKeyword}
                    onChange={(e) => setSealKeyword(e.target.value)}
                    placeholder="如：盖章处 / 甲方签章"
                    className="w-full rounded border border-border bg-surface px-2.5 py-1.5 text-xs text-ink outline-none focus:border-brand"
                  />
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="flex items-center justify-end">
          <button
            type="submit"
            disabled={submitting}
            data-testid="ext-doc-govern-submit-btn"
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--solid-desktop-radius-md)] bg-brand px-4 py-1.5 text-xs font-medium text-brand-ink hover:opacity-90 disabled:opacity-50"
          >
            <Stamp className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{submitting ? '正在执行 PDF 治理…' : '执行快速水印 / 盖章'}</span>
          </button>
        </div>
      </form>

      {lastResult && !canQueryRecords ? (
        <div
          data-testid="ext-doc-govern-result-card"
          className="flex items-center gap-2 rounded-[var(--solid-desktop-radius-lg)] border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-700 dark:text-emerald-300"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>
            PDF 处理完成：{lastResult.filename}（记录号：{lastResult.recordNo}）
          </span>
        </div>
      ) : null}
    </div>
  );
}
