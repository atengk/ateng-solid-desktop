import { invoke } from '@tauri-apps/api/core';
import { open as openFileDialog } from '@tauri-apps/plugin-dialog';
import { gatewayRequest } from './gateway';
import { isTauriRuntime } from './runtime';
import { DesktopApiException, normalizeDesktopApiError } from './types';

/**
 * `ext-document` 文档套打预览、轻量 PDF 水印/盖章治理与零外挂本机原生直打桥接层。
 *
 * 严格约束：
 * 1. 所有 `@tauri-apps/*` 原生调用收口于本文件，业务模块零直接导入；
 * 2. Tauri 态归档 PDF 预览经 Rust `ext_document_fetch_preview_pdf` 返回原始二进制 `ArrayBuffer`（零 Base64、零令牌暴露 WebView）；
 * 3. 本机直打由 Rust 执行「前置 `print-audit` 校验/扣减额度 ➔ 投递 OS 打印队列」时序，遇 `124024`/`124021` 硬拦截不出纸；
 * 4. 纯浏览器 `28003` 预览态下模板套打、零凭据预览与快速 PDF 治理均真实可用，本机直打给出友好中文降级说明。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export const DOC_RESULT_CODE_PRINT_LIMIT_EXCEEDED = 124024;
export const DOC_RESULT_CODE_ARTIFACT_CLEANED = 124021;
export const DOC_RESULT_CODE_PRINT_PRESET_INVALID = 124023;

export type DocPaperSize = 'A4' | 'A5' | 'LETTER' | 'THERMAL_80MM' | string;
export type DocPrintOrientation = 'PORTRAIT' | 'LANDSCAPE' | string;

/** 模板级打印预设强类型模型（与后端 `DocPrintPresetDTO` 1:1 对齐） */
export interface DocPrintPresetDTO {
  paperSize: DocPaperSize;
  orientation: DocPrintOrientation;
  marginTopMm: number;
  marginRightMm: number;
  marginBottomMm: number;
  marginLeftMm: number;
  defaultCopies: number;
  maxPrintCount?: number | null;
}

/** 本机操作系统打印机项 */
export interface NativePrinterInfo {
  name: string;
  isDefault: boolean;
  status: 'READY' | 'BUSY' | 'OFFLINE' | string;
}

/** 提交 Rust 本机直打请求入参 */
export interface NativePrintRequest {
  recordId: string;
  printerName: string;
  paperSize?: DocPaperSize;
  orientation?: DocPrintOrientation;
  marginTopMm?: number;
  marginRightMm?: number;
  marginBottomMm?: number;
  marginLeftMm?: number;
  copies?: number;
  jobTitle?: string;
}

/** 后端打印防重审计回执（与 `DocPrintAuditVO` 1:1 对齐） */
export interface DocPrintAuditVO {
  recordId: string;
  printCount: number;
  maxPrintCount?: number | null;
  alreadyPrintedBefore: boolean;
  lastPrintedAt?: string | null;
  lastPrintedBy?: string | null;
}

/** Rust 本机直打成功结果 */
export interface NativePrintOutcome {
  audit: DocPrintAuditVO;
  printerName: string;
  copies: number;
  cachedPdfPath: string;
  backendKind: string;
}

/** 系统默认 PDF 阅读器打开结果（不走直打队列、不触发打印审计） */
export interface OpenInReaderResult {
  recordId: string;
  localPath?: string | null;
  byteSize: number;
  browserDownloadUrl?: string | null;
}

/** 本地待治理 PDF 三模上传结果 */
export interface GovernLocalPdfUploadResult {
  uploadToken: string;
  filename: string;
  fileSize: number;
  uploadMode: string;
}

/** 文档台账分页项（与 `DocRecordPageItemVO` 1:1 对齐） */
export interface DocRecordPageItemVO {
  id: string;
  recordNo: string;
  bizType?: string | null;
  bizNo?: string | null;
  operationType: string;
  templateId?: string | null;
  templateCode?: string | null;
  templateName?: string | null;
  templateRevision?: number | null;
  sourceRecordId?: string | null;
  operatorUsername?: string | null;
  sourceFilename?: string | null;
  artifactFilename?: string | null;
  artifactContentType?: string | null;
  artifactFileSize?: number | null;
  pageCount?: number | null;
  retentionPolicy?: string | null;
  artifactExpireTime?: string | null;
  artifactCleaned: boolean;
  printCount: number;
  lastPrintedAt?: string | null;
  lastPrintedBy?: string | null;
  printPreset?: DocPrintPresetDTO | null;
  status: string;
  errorMessage?: string | null;
  durationMs?: number | null;
  createTime?: string | null;
  canPreview: boolean;
  canDownload: boolean;
  canRegovern: boolean;
}

/** 文档台账详情（与 `DocRecordDetailVO` 1:1 对齐） */
export interface DocRecordDetailVO extends DocRecordPageItemVO {
  paramsSnapshotJson?: string | null;
  previewUrl?: string | null;
}

/** 文档短链下载响应（与 `DocRecordDownloadUrlVO` 1:1 对齐） */
export interface DocRecordDownloadUrlVO {
  recordId: string;
  url: string;
  filename?: string | null;
  fileSize?: number | null;
  expireAt?: string | null;
}

/** 模板变量 Schema 项（与 `DocTemplateFieldSchema` 1:1 对齐） */
export interface DocTemplateFieldSchema {
  name: string;
  label?: string | null;
  renderKind?: 'TEXT' | 'IMAGE' | 'FLOATING_SEAL' | 'LOOP_ROW' | 'LOOP_COLUMN' | 'CONDITION' | string | null;
  required?: boolean | null;
  defaultValue?: string | null;
  exampleValue?: string | null;
  childFields?: DocTemplateFieldSchema[] | null;
}

/** 启用模板下拉选项（与 `DocTemplateOptionVO` 1:1 对齐） */
export interface DocTemplateOptionVO {
  id: string;
  tenantId?: string | null;
  templateCode: string;
  templateName: string;
  templateType: 'WORD_DOCX' | 'PDF_FORM' | string;
  category?: string | null;
  templateRevision?: number | null;
  defaultRetentionPolicy?: string | null;
  isShared?: boolean;
  fieldSchema: DocTemplateFieldSchema[];
  printPreset?: DocPrintPresetDTO | null;
}

/** 可用启用视觉印章选项（与 `DocSealOptionVO` 1:1 对齐） */
export interface DocSealOptionVO {
  id: string;
  sealCode: string;
  sealName: string;
  sealScope: 'TENANT_PUBLIC' | 'PERSONAL' | string;
  contentType?: string | null;
  defaultWidthPt?: number | null;
  defaultHeightPt?: number | null;
  imageUrl?: string | null;
  visualSealDisclaimer?: string | null;
}

/** 模板单条套打或治理完成结果（与 `DocOperationResultVO` 1:1 对齐） */
export interface DocOperationResultVO {
  recordId: string;
  recordNo: string;
  operationType: string;
  filename: string;
  contentType: string;
  fileSize: number;
  sha256?: string | null;
  pageCount: number;
  retentionPolicy?: string | null;
  artifactExpireTime?: string | null;
  previewUrl?: string | null;
}

/** 文档中心运行时能力探测（与 `DocCapabilitiesVO` 1:1 对齐） */
export interface DocCapabilitiesVO {
  pdfConvertAvailable: boolean;
  asyncBatchAvailable: boolean;
  uploadMode?: string | null;
  maxTemplateBytes: number;
  maxSealBytes: number;
  maxPdfInputBytes: number;
  maxPdfPages: number;
  maxWatermarkTextLength: number;
  visualSealDisclaimer?: string | null;
}

export interface DocumentWatermarkSpec {
  text?: string | null;
  imageSealId?: string | number | null;
  layer?: 'OVERLAY' | 'UNDERLAY';
  opacity?: number;
  rotation?: number;
  fontSize?: number;
  colorHex?: string;
  targetPages?: number[];
  skipPages?: number[];
}

export interface DocumentSealSpec {
  sealId: string | number;
  positionMode: 'COORDINATE' | 'KEYWORD' | 'CROSS_PAGE';
  pageNo?: number;
  x?: number;
  y?: number;
  widthPt?: number;
  heightPt?: number;
  keyword?: string;
  ignoreCase?: boolean;
  matchMode?: 'FIRST' | 'LAST' | 'ALL';
  offsetX?: number;
  offsetY?: number;
  targetPages?: number[];
}

export interface DocumentGovernanceSpec {
  sourcePassword?: string | null;
  flattenForms?: boolean;
  seals?: DocumentSealSpec[];
  watermark?: DocumentWatermarkSpec | null;
}

export interface DocTemplateRenderRequest {
  variables?: Record<string, unknown>;
  sealBindings?: Record<string, string | number>;
  outputFormat?: 'ORIGINAL' | 'PDF';
  governance?: DocumentGovernanceSpec;
  trial?: boolean;
  retentionPolicy?: string;
  bizType?: string;
  bizNo?: string;
}

export interface DocGovernExecuteRequest {
  uploadToken?: string;
  sourceRecordId?: string;
  governance: DocumentGovernanceSpec;
  retentionPolicy?: string;
  bizType?: string;
  bizNo?: string;
}

export interface DocRecordPageQuery {
  current?: number;
  size?: number;
  recordNo?: string;
  operationType?: string;
  keyword?: string;
  status?: string;
  artifactCleaned?: 0 | 1;
}

export interface DocPageResult<T> {
  records: T[];
  total: number;
  size: number;
  current: number;
  pages: number;
}

interface GovernUploadInitVO {
  uploadToken: string;
  uploadMode: string;
  partSize: number;
  totalParts: number;
  uploadUrl?: string | null;
  uploadHeaders?: Record<string, string>;
  partUrls?: Array<{
    partNumber: number;
    uploadUrl: string;
    headers?: Record<string, string>;
  }>;
}

const DOC_BASE = '/admin/ext/document';

function normalizePreset(raw?: DocPrintPresetDTO | null): DocPrintPresetDTO | null {
  if (!raw || typeof raw !== 'object') return null;
  return {
    paperSize: raw.paperSize || 'A4',
    orientation: raw.orientation || 'PORTRAIT',
    marginTopMm: Number(raw.marginTopMm ?? 10),
    marginRightMm: Number(raw.marginRightMm ?? 10),
    marginBottomMm: Number(raw.marginBottomMm ?? 10),
    marginLeftMm: Number(raw.marginLeftMm ?? 10),
    defaultCopies: Math.max(1, Number(raw.defaultCopies ?? 1)),
    maxPrintCount: raw.maxPrintCount != null ? Number(raw.maxPrintCount) : null,
  };
}

function normalizeRecord(raw: DocRecordPageItemVO): DocRecordPageItemVO {
  return {
    ...raw,
    id: String(raw.id ?? ''),
    templateId: raw.templateId != null ? String(raw.templateId) : null,
    sourceRecordId: raw.sourceRecordId != null ? String(raw.sourceRecordId) : null,
    artifactFileSize: raw.artifactFileSize != null ? Number(raw.artifactFileSize) : null,
    pageCount: raw.pageCount != null ? Number(raw.pageCount) : null,
    artifactCleaned: Boolean(raw.artifactCleaned),
    printCount: Number(raw.printCount ?? 0),
    printPreset: normalizePreset(raw.printPreset),
    canPreview: Boolean(raw.canPreview),
    canDownload: Boolean(raw.canDownload),
    canRegovern: Boolean(raw.canRegovern),
  };
}

function normalizeTemplateOption(raw: DocTemplateOptionVO): DocTemplateOptionVO {
  return {
    ...raw,
    id: String(raw.id ?? ''),
    tenantId: raw.tenantId != null ? String(raw.tenantId) : null,
    isShared: Boolean(raw.isShared),
    fieldSchema: Array.isArray(raw.fieldSchema) ? raw.fieldSchema : [],
    printPreset: normalizePreset(raw.printPreset),
  };
}

function normalizeSealOption(raw: DocSealOptionVO): DocSealOptionVO {
  return {
    ...raw,
    id: String(raw.id ?? ''),
    defaultWidthPt: raw.defaultWidthPt != null ? Number(raw.defaultWidthPt) : null,
    defaultHeightPt: raw.defaultHeightPt != null ? Number(raw.defaultHeightPt) : null,
  };
}

function normalizeOperationResult(raw: DocOperationResultVO): DocOperationResultVO {
  return {
    ...raw,
    recordId: String(raw.recordId ?? ''),
    fileSize: Number(raw.fileSize ?? 0),
    pageCount: Number(raw.pageCount ?? 0),
  };
}

// ==================== Rust 原生直打、零凭据 PDF 二进制流与本地 PDF 选择上传 ====================

export async function listNativePrinters(): Promise<NativePrinterInfo[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  try {
    const rows = await invoke<NativePrinterInfo[]>('ext_document_list_printers');
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/**
 * 获取归档记录原始 PDF 二进制字节流（零 Base64、零令牌暴露 WebView）：
 * - Tauri 态经 Rust `ipc::Response` 直传并自动复用隔离库 `temp/` 缓存；
 * - 纯浏览器 `28003` 预览态走 Vite 同源代理拉取 `ArrayBuffer` 供 `pdfjs-dist` 渲染。
 */
export async function fetchDocumentPreviewPdfBytes(
  recordId: string,
  forceRefresh = false,
): Promise<Uint8Array> {
  const cleanId = recordId.trim();
  if (isTauriRuntime()) {
    try {
      const raw = await invoke<ArrayBuffer | number[] | Uint8Array>(
        'ext_document_fetch_preview_pdf',
        {
          recordId: cleanId,
          forceRefresh,
        },
      );
      if (raw instanceof Uint8Array) return raw;
      if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
      if (Array.isArray(raw)) return new Uint8Array(raw);
      return new Uint8Array();
    } catch (err) {
      throw normalizeDesktopApiError(err);
    }
  }

  const resp = await fetch(
    `${DOC_BASE}/records/${encodeURIComponent(cleanId)}/preview`,
    {
      method: 'GET',
      credentials: 'include',
    },
  );
  const contentType = resp.headers.get('content-type') ?? '';
  if (!resp.ok || contentType.toLowerCase().includes('application/json')) {
    const text = await resp.text();
    try {
      const parsed = JSON.parse(text) as { code?: number; msg?: string };
      throw new DesktopApiException({
        kind: resp.status === 401 || parsed.code === 401 ? 'Unauthorized' : 'Business',
        code: parsed.code ?? resp.status,
        msg: parsed.msg || `加载归档 PDF 预览流失败 (HTTP ${resp.status})`,
        httpStatus: resp.status,
      });
    } catch (inner) {
      if (inner instanceof DesktopApiException) throw inner;
      throw new DesktopApiException({
        kind: 'Http',
        code: resp.status,
        msg: `加载归档 PDF 预览流失败 (HTTP ${resp.status})`,
        httpStatus: resp.status,
      });
    }
  }
  const buf = await resp.arrayBuffer();
  return new Uint8Array(buf);
}

/**
 * 执行本机原生直打（Rust 侧强制先调用 `print-audit` 扣减校验额度，通过后再投递 OS 打印队列）。
 */
export async function executeNativeDocumentPrint(
  request: NativePrintRequest,
): Promise<NativePrintOutcome> {
  if (!isTauriRuntime()) {
    throw new DesktopApiException({
      kind: 'Business',
      code: 400,
      msg: '纯浏览器预览模式无法直连操作系统本机打印队列，请在 Tauri 原生桌面客户端中使用零外挂本机直打，或点击「下载/阅读器打开」打印。',
    });
  }
  try {
    return await invoke<NativePrintOutcome>('ext_document_native_print', { request });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/**
 * 辅助功能：用系统默认 PDF 阅读器打开归档记录（明确不走本机直打队列、不触发 `print-audit`）。
 */
export async function openDocumentInSystemReader(recordId: string): Promise<OpenInReaderResult> {
  const cleanId = recordId.trim();
  if (!isTauriRuntime()) {
    const meta = await getDocRecordDownloadUrl(cleanId);
    return {
      recordId: meta.recordId,
      localPath: null,
      byteSize: Number(meta.fileSize ?? 0),
      browserDownloadUrl: meta.url,
    };
  }
  try {
    return await invoke<OpenInReaderResult>('ext_document_open_in_reader', {
      recordId: cleanId,
    });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 弹出系统原生文件选择框选取本地待治理 PDF（仅 Tauri 原生态） */
export async function pickLocalPdfForGovern(): Promise<string | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  const picked = await openFileDialog({
    title: '选择待处理的本地 PDF 文档（最大 20 MB）',
    multiple: false,
    directory: false,
    filters: [{ name: 'PDF 文档', extensions: ['pdf'] }],
  });
  if (!picked || Array.isArray(picked)) {
    return null;
  }
  const trimmed = String(picked).trim();
  return trimmed || null;
}

/** 经 Rust 三模上传本地 `<= 20 MB` PDF 获取 `uploadToken` */
export async function uploadLocalPdfForGovern(
  localPath: string,
): Promise<GovernLocalPdfUploadResult> {
  if (!isTauriRuntime()) {
    throw new DesktopApiException({
      kind: 'Business',
      code: 400,
      msg: '浏览器预览模式请通过文件选择器直接上传 PDF 文件。',
    });
  }
  try {
    return await invoke<GovernLocalPdfUploadResult>('ext_document_upload_local_pdf', {
      localPath: localPath.trim(),
    });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 纯浏览器 `28003` 预览态专用：通过三模会话上传浏览器选中的本地 PDF `File` */
export async function uploadBrowserPdfFileForGovern(
  file: File,
): Promise<GovernLocalPdfUploadResult> {
  const initVo = await gatewayRequest<GovernUploadInitVO>(
    'POST',
    `${DOC_BASE}/govern/upload-init`,
    {
      body: {
        filename: file.name,
        fileSize: file.size,
        contentType: file.type || 'application/pdf',
      },
    },
  );
  const partSize = Math.max(1, Number(initVo.partSize || file.size));
  const totalParts = Math.max(1, Number(initVo.totalParts || 1));

  if (initVo.uploadMode === 'PRESIGNED_SINGLE' && initVo.uploadUrl) {
    const resp = await fetch(initVo.uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/pdf',
        ...(initVo.uploadHeaders ?? {}),
      },
      body: file,
    });
    if (!resp.ok) {
      throw new DesktopApiException({
        kind: 'Http',
        code: resp.status,
        msg: `直传待治理 PDF 失败 (HTTP ${resp.status})`,
        httpStatus: resp.status,
      });
    }
  } else if (initVo.uploadMode === 'PRESIGNED_MULTIPART' && Array.isArray(initVo.partUrls)) {
    for (const part of initVo.partUrls) {
      const start = (part.partNumber - 1) * partSize;
      const chunk = file.slice(start, Math.min(start + partSize, file.size));
      const resp = await fetch(part.uploadUrl, {
        method: 'PUT',
        headers: part.headers ?? {},
        body: chunk,
      });
      if (!resp.ok) {
        throw new DesktopApiException({
          kind: 'Http',
          code: resp.status,
          msg: `分片直传待治理 PDF 失败 #${part.partNumber} (HTTP ${resp.status})`,
          httpStatus: resp.status,
        });
      }
    }
  } else {
    for (let partNum = 1; partNum <= totalParts; partNum += 1) {
      const start = (partNum - 1) * partSize;
      const chunk = file.slice(start, Math.min(start + partSize, file.size));
      const resp = await fetch(
        `${DOC_BASE}/govern/upload-parts/${encodeURIComponent(initVo.uploadToken)}/${partNum}`,
        {
          method: 'PUT',
          credentials: 'include',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: chunk,
        },
      );
      if (!resp.ok) {
        throw new DesktopApiException({
          kind: 'Http',
          code: resp.status,
          msg: `代理分片上传待治理 PDF 失败 #${partNum} (HTTP ${resp.status})`,
          httpStatus: resp.status,
        });
      }
    }
  }

  return {
    uploadToken: initVo.uploadToken,
    filename: file.name,
    fileSize: file.size,
    uploadMode: initVo.uploadMode,
  };
}

// ==================== 后端 HTTP 业务接口（Tauri / 浏览器 28003 双态可用） ====================

export async function pageDocRecords(
  query: DocRecordPageQuery = {},
): Promise<DocPageResult<DocRecordPageItemVO>> {
  const current = query.current ?? 1;
  const size = query.size ?? 15;
  const params = new URLSearchParams({
    current: String(current),
    size: String(size),
  });
  if (query.recordNo?.trim()) params.set('recordNo', query.recordNo.trim());
  if (query.operationType?.trim()) params.set('operationType', query.operationType.trim());
  if (query.keyword?.trim()) params.set('keyword', query.keyword.trim());
  if (query.status?.trim()) params.set('status', query.status.trim());
  if (query.artifactCleaned != null) params.set('artifactCleaned', String(query.artifactCleaned));

  const raw = await gatewayRequest<Partial<DocPageResult<DocRecordPageItemVO>>>(
    'GET',
    `${DOC_BASE}/records/page?${params.toString()}`,
  );
  const records = Array.isArray(raw?.records) ? raw.records.map(normalizeRecord) : [];
  return {
    records,
    total: Number(raw?.total ?? records.length),
    size: Number(raw?.size ?? size),
    current: Number(raw?.current ?? current),
    pages: Math.max(1, Number(raw?.pages ?? 1)),
  };
}

export async function getDocRecordDetail(recordId: string): Promise<DocRecordDetailVO> {
  const raw = await gatewayRequest<DocRecordDetailVO>(
    'GET',
    `${DOC_BASE}/records/${encodeURIComponent(recordId.trim())}`,
  );
  return {
    ...normalizeRecord(raw),
    paramsSnapshotJson: raw.paramsSnapshotJson ?? null,
    previewUrl: raw.previewUrl ?? null,
  };
}

export async function getDocRecordDownloadUrl(recordId: string): Promise<DocRecordDownloadUrlVO> {
  const raw = await gatewayRequest<DocRecordDownloadUrlVO>(
    'GET',
    `${DOC_BASE}/records/${encodeURIComponent(recordId.trim())}/download-url`,
  );
  return {
    ...raw,
    recordId: String(raw.recordId ?? recordId),
    fileSize: raw.fileSize != null ? Number(raw.fileSize) : null,
  };
}

export async function listDocTemplateOptions(templateType?: string): Promise<DocTemplateOptionVO[]> {
  const suffix = templateType?.trim()
    ? `?templateType=${encodeURIComponent(templateType.trim())}`
    : '';
  const raw = await gatewayRequest<DocTemplateOptionVO[]>(
    'GET',
    `${DOC_BASE}/templates/options${suffix}`,
  );
  return Array.isArray(raw) ? raw.map(normalizeTemplateOption) : [];
}

export async function renderDocTemplate(
  templateId: string,
  request: DocTemplateRenderRequest,
): Promise<DocOperationResultVO> {
  const raw = await gatewayRequest<DocOperationResultVO>(
    'POST',
    `${DOC_BASE}/templates/${encodeURIComponent(templateId.trim())}/render`,
    { body: request },
  );
  return normalizeOperationResult(raw);
}

export async function listAvailableDocSeals(): Promise<DocSealOptionVO[]> {
  const raw = await gatewayRequest<DocSealOptionVO[]>('GET', `${DOC_BASE}/seals/available`);
  return Array.isArray(raw) ? raw.map(normalizeSealOption) : [];
}

export async function executeDocGovernance(
  request: DocGovernExecuteRequest,
): Promise<DocOperationResultVO> {
  const raw = await gatewayRequest<DocOperationResultVO>('POST', `${DOC_BASE}/govern/execute`, {
    body: request,
  });
  return normalizeOperationResult(raw);
}

export async function getDocCapabilities(): Promise<DocCapabilitiesVO> {
  const raw = await gatewayRequest<Partial<DocCapabilitiesVO>>('GET', `${DOC_BASE}/capabilities`);
  return {
    pdfConvertAvailable: Boolean(raw?.pdfConvertAvailable),
    asyncBatchAvailable: Boolean(raw?.asyncBatchAvailable),
    uploadMode: raw?.uploadMode ?? null,
    maxTemplateBytes: Number(raw?.maxTemplateBytes ?? 5 * 1024 * 1024),
    maxSealBytes: Number(raw?.maxSealBytes ?? 2 * 1024 * 1024),
    maxPdfInputBytes: Number(raw?.maxPdfInputBytes ?? 20 * 1024 * 1024),
    maxPdfPages: Number(raw?.maxPdfPages ?? 50),
    maxWatermarkTextLength: Number(raw?.maxWatermarkTextLength ?? 100),
    visualSealDisclaimer: raw?.visualSealDisclaimer ?? null,
  };
}
