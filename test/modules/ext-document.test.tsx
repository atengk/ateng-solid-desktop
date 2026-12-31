import { clearMocks, mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REGISTERED_EXTENSION_SLICES,
  resolveActiveExtensions,
} from '@/app/extension-wiring';
import {
  DOC_RESULT_CODE_PRINT_LIMIT_EXCEEDED,
  executeNativeDocumentPrint,
  fetchDocumentPreviewPdfBytes,
  listNativePrinters,
  type AdminProfileVO,
  type DocRecordPageItemVO,
  type DocSealOptionVO,
  type DocTemplateOptionVO,
  type ProfileRegistryData,
  type ShellSnapshot,
} from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import { MainWindowShell } from '@/core/shell/MainWindowShell';
import { useShellStore } from '@/core/state/shell-store';
import { CoreHomeView } from '@/core/views/CoreHomeView';

/**
 * 工单 #435 `ext-document` 切片最高 IPC 接缝离线测试：
 * 1. RBAC 三重门控：无权普通员工自动隐藏导航与聚焦卡；按 `record:query` / `template:render` / `govern:execute`
 *    细粒度收敛三子页签与操作按钮，兼容 `*:*:*` 超管通配符，零 `403`；
 * 2. 单条模板套打渲染 ➔ 无缝跳转「生成记录与打印」并经 Rust 二进制流加载零凭据 PDF 预览；
 * 3. 本机原生直打弹窗：自动带入 `printPreset`、`printCount > 0` 强制防重二次确认、遇 `124024` 硬拦截提示、
 *    成功投递后同步刷新累计打印次数与末次打印时间，以及「系统阅读器打开」辅助按钮；
 * 4. 快速 PDF 水印/加盖可用企业印章治理与重型功能安全外跳 Web 后台；
 * 5. 纯浏览器 `28003` 预览态优雅降级行为校验。
 *
 * @author Ateng
 * @since 2026-12-30
 */

function makeUser(
  permissions: string[],
  enabledExtensions: string[] = ['document'],
): AdminProfileVO {
  return {
    userId: '8004005',
    tenantId: '88001',
    tenantName: '华东财务中心',
    username: 'shenmo',
    nickname: '沈墨',
    roles: ['finance'],
    permissions,
    enabledExtensions,
    tenantEnabled: true,
    passwordNeedsChange: false,
  };
}

function makeRegistry(user: AdminProfileVO): ProfileRegistryData {
  return {
    activeProfileId: 'prod',
    profiles: [
      {
        id: 'prod',
        name: '生产环境',
        apiBaseUrl: 'https://api.example.com',
        webAdminUrl: 'https://admin.example.com',
        allowInsecureHttp: false,
        lastLoginSummary: user,
      },
    ],
  };
}

function makeShellSnapshot(user: AdminProfileVO): ShellSnapshot {
  return {
    themeMode: 'light',
    localeMode: 'zh-CN',
    closeBehavior: 'minimize_to_tray',
    platform: 'windows',
    arch: 'x86_64',
    appVersion: '0.1.0',
    urlScheme: BRAND_CONFIG.urlScheme,
    deviceId: 'dt-win-0123456789abcdef0123456789abcdef',
    keyringMode: 'os_native',
    keyringDegradedReason: null,
    activeProfileId: 'prod',
    authStatus: 'authenticated',
    currentUser: user,
    pinEnabled: false,
    pinLocked: false,
    idleLockMinutes: 15,
    clipboardPaused: false,
    isDebugBuild: false,
  };
}

function resetShell(user: AdminProfileVO): void {
  useShellStore.setState({
    initialized: true,
    runtimeMode: 'tauri',
    platform: 'windows',
    arch: 'x86_64',
    appVersion: '0.1.0',
    urlScheme: BRAND_CONFIG.urlScheme,
    deviceId: 'dt-win-0123456789abcdef0123456789abcdef',
    keyringMode: 'os_native',
    keyringDegradedReason: null,
    isDebugBuild: false,
    themeMode: 'light',
    effectiveTheme: 'light',
    systemPrefersDark: false,
    localeMode: 'zh-CN',
    effectiveLocale: 'zh-CN',
    closeBehavior: 'minimize_to_tray',
    isMaximized: false,
    profiles: makeRegistry(user).profiles,
    activeProfileId: 'prod',
    authStatus: 'authenticated',
    currentUser: user,
    enabledExtensions: user.enabledExtensions,
    userPermissions: user.permissions,
    extensionBadges: {},
    extensionTrayFeeds: {},
    drawerOpen: false,
    activeDrawerTabId: null,
    drawerFocusId: null,
    pinEnabled: false,
    pinLocked: false,
    idleLockMinutes: 15,
    clipboardPaused: false,
    pendingRecoveryCodes: null,
    profileModalOpen: false,
    deviceFingerprintResetSuggested: false,
  });
}

function renderDocumentShell(initialPath: string, user: AdminProfileVO) {
  const wiring = resolveActiveExtensions(
    user.enabledExtensions,
    REGISTERED_EXTENSION_SLICES,
    user.permissions,
  );
  return {
    wiring,
    ...render(
      <MemoryRouter initialEntries={[initialPath]}>
        <Routes>
          <Route path="/main" element={<MainWindowShell wiring={wiring} />}>
            <Route
              path="home"
              element={
                <CoreHomeView
                  focusCards={wiring.focusCards}
                  activeExtensionIds={wiring.activeExtensionIds}
                />
              }
            />
            {wiring.navItems.map((slot) => {
              const Comp = slot.component;
              return (
                <Route
                  key={slot.id}
                  path={slot.path.replace(/^\/main\//, '')}
                  element={<Comp />}
                />
              );
            })}
          </Route>
        </Routes>
      </MemoryRouter>,
    ),
  };
}

const SAMPLE_PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n1 0 obj <<>> endobj\n%%EOF');

describe('工单 #435 ext-document 套打预览、轻量治理与零外挂本机直打离线验证', () => {
  beforeEach(() => {
    clearMocks();
    mockWindows('main');
  });

  afterEach(() => {
    clearMocks();
    vi.restoreAllMocks();
  });

  it('严格执行 RBAC 三重门控：无权隐藏入口、部分权限按子页签收敛、支持 *:*:* 通配', async () => {
    const setupEmptyMocks = (user: AdminProfileVO) => {
      mockIPC((cmd) => {
        if (cmd === 'shell_get_snapshot') return makeShellSnapshot(user);
        if (cmd === 'profile_list') return makeRegistry(user);
        if (cmd === 'ext_hub_get_snapshot') return { badges: {}, trayFeeds: {} };
        if (cmd === 'gateway_request') {
          return { records: [], total: 0, size: 15, current: 1, pages: 1 };
        }
        return null;
      });
    };

    // 1. 无任何 ext:document:* 权限的普通员工：导航与聚焦卡片彻底隐藏
    const noPermUser = makeUser([]);
    setupEmptyMocks(noPermUser);
    resetShell(noPermUser);
    const noPermRender = renderDocumentShell('/main/home', noPermUser);
    expect(screen.queryByTestId('nav-item-ext-document')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ext-document-focus-card')).not.toBeInTheDocument();
    noPermRender.unmount();

    // 2. 仅持 ext:document:record:query：只显示「生成记录与打印」，隐藏套打与治理页签
    const recordOnlyUser = makeUser(['ext:document:record:query']);
    setupEmptyMocks(recordOnlyUser);
    resetShell(recordOnlyUser);
    const recordOnlyRender = renderDocumentShell('/main/document', recordOnlyUser);
    expect(await screen.findByTestId('ext-doc-tab-records')).toBeInTheDocument();
    expect(screen.queryByTestId('ext-doc-tab-render')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ext-doc-tab-govern')).not.toBeInTheDocument();
    recordOnlyRender.unmount();

    // 3. 超管 *:*:* 通配符：3 个子页签全部显示
    const adminUser = makeUser(['*:*:*']);
    setupEmptyMocks(adminUser);
    resetShell(adminUser);
    const adminRender = renderDocumentShell('/main/document', adminUser);
    expect(await screen.findByTestId('ext-doc-tab-records')).toBeInTheDocument();
    expect(screen.getByTestId('ext-doc-tab-render')).toBeInTheDocument();
    expect(screen.getByTestId('ext-doc-tab-govern')).toBeInTheDocument();
    adminRender.unmount();
  });

  it('模板单条套打 ➔ 无缝跳零凭据预览 ➔ 防重确认本机直打（含 124024 阻断与计数刷新）与快速治理', async () => {
    const user = makeUser([
      'ext:document:record:query',
      'ext:document:template:render',
      'ext:document:govern:execute',
    ]);

    const templates: DocTemplateOptionVO[] = [
      {
        id: '3001',
        templateCode: 'FIN_RECEIPT',
        templateName: '财务收款凭证',
        templateType: 'WORD_DOCX',
        fieldSchema: [
          {
            name: 'payeeName',
            label: '收款单位',
            renderKind: 'TEXT',
            required: true,
            defaultValue: '上海阿腾科技有限公司',
          },
          {
            name: 'financeSeal',
            label: '财务专用章',
            renderKind: 'FLOATING_SEAL',
            required: false,
          },
        ],
        printPreset: {
          paperSize: 'THERMAL_80MM',
          orientation: 'LANDSCAPE',
          marginTopMm: 4,
          marginRightMm: 6,
          marginBottomMm: 4,
          marginLeftMm: 6,
          defaultCopies: 2,
          maxPrintCount: 5,
        },
      },
    ];
    const seals: DocSealOptionVO[] = [
      {
        id: '4001',
        sealCode: 'SEAL_FIN_01',
        sealName: '财务专用章',
        sealScope: 'TENANT_PUBLIC',
      },
    ];

    let records: DocRecordPageItemVO[] = [
      {
        id: '6001',
        recordNo: 'DOC-20261230-001',
        operationType: 'TEMPLATE_RENDER',
        templateId: '3001',
        templateName: '财务收款凭证',
        artifactFilename: '财务收款凭证-001.pdf',
        artifactContentType: 'application/pdf',
        artifactFileSize: SAMPLE_PDF_BYTES.byteLength,
        artifactCleaned: false,
        printCount: 1,
        lastPrintedAt: '2026-12-30 14:20:00',
        lastPrintedBy: 'shenmo',
        printPreset: templates[0]!.printPreset,
        status: 'SUCCESS',
        canPreview: true,
        canDownload: true,
        canRegovern: true,
      },
    ];

    let failFirstPrintWithLimit = true;
    const renderPayloads: Array<Record<string, unknown>> = [];
    const governPayloads: Array<Record<string, unknown>> = [];
    const previewFetchedIds: string[] = [];
    let readerOpenedId: string | null = null;

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return makeShellSnapshot(user);
      if (cmd === 'profile_list') return makeRegistry(user);
      if (cmd === 'ext_hub_get_snapshot') return { badges: {}, trayFeeds: {} };
      if (cmd === 'ext_document_list_printers') {
        return [
          { name: 'HP_Finance_M404', isDefault: true, status: 'READY' },
          { name: 'Epson_Thermal_80', isDefault: false, status: 'READY' },
        ];
      }
      if (cmd === 'ext_document_fetch_preview_pdf') {
        const payload = args as { recordId: string };
        previewFetchedIds.push(payload.recordId);
        return SAMPLE_PDF_BYTES.buffer;
      }
      if (cmd === 'ext_document_open_in_reader') {
        const payload = args as { recordId: string };
        readerOpenedId = payload.recordId;
        return {
          recordId: payload.recordId,
          localPath: 'C:\\vault\\temp\\doc-preview-6001.pdf',
          byteSize: SAMPLE_PDF_BYTES.byteLength,
        };
      }
      if (cmd === 'ext_document_native_print') {
        if (failFirstPrintWithLimit) {
          failFirstPrintWithLimit = false;
          throw {
            kind: 'Business',
            code: DOC_RESULT_CODE_PRINT_LIMIT_EXCEEDED,
            msg: '本次打印份数将超出模板设定的最大打印次数上限',
          };
        }
        const payload = args as { request: { recordId: string; printerName: string; copies: number } };
        return {
          audit: {
            recordId: payload.request.recordId,
            printCount: 3,
            maxPrintCount: 5,
            alreadyPrintedBefore: true,
            lastPrintedAt: '2026-12-30 18:15:00',
            lastPrintedBy: 'shenmo',
          },
          printerName: payload.request.printerName,
          copies: payload.request.copies,
          cachedPdfPath: 'C:\\vault\\temp\\doc-preview-6001.pdf',
          backendKind: 'windows-winrt-gdi',
        };
      }
      if (cmd === 'gateway_request') {
        const req = args as { method: string; path: string; body?: Record<string, unknown> };
        if (req.method === 'GET' && req.path.startsWith('/admin/ext/document/records/page')) {
          return { records, total: records.length, size: 15, current: 1, pages: 1 };
        }
        if (req.method === 'GET' && req.path.startsWith('/admin/ext/document/templates/options')) {
          return templates;
        }
        if (req.method === 'GET' && req.path === '/admin/ext/document/seals/available') {
          return seals;
        }
        if (req.method === 'POST' && req.path === '/admin/ext/document/templates/3001/render') {
          renderPayloads.push(req.body ?? {});
          const newRec: DocRecordPageItemVO = {
            ...records[0]!,
            id: '6002',
            recordNo: 'DOC-20261230-002',
            artifactFilename: '财务收款凭证-002.pdf',
            printCount: 0,
            lastPrintedAt: null,
          };
          records = [newRec, ...records];
          return {
            recordId: '6002',
            recordNo: 'DOC-20261230-002',
            operationType: 'TEMPLATE_RENDER',
            filename: '财务收款凭证-002.pdf',
            contentType: 'application/pdf',
            fileSize: SAMPLE_PDF_BYTES.byteLength,
            pageCount: 1,
          };
        }
        if (req.method === 'POST' && req.path === '/admin/ext/document/govern/execute') {
          governPayloads.push(req.body ?? {});
          return {
            recordId: '6003',
            recordNo: 'DOC-20261230-003',
            operationType: 'PDF_GOVERN',
            filename: '财务收款凭证-001-已盖章.pdf',
            contentType: 'application/pdf',
            fileSize: SAMPLE_PDF_BYTES.byteLength,
            pageCount: 1,
          };
        }
      }
      return null;
    });

    resetShell(user);
    renderDocumentShell('/main/document?tab=records', user);

    // 1. 断言首条记录自动经 Rust 二进制流加载预览
    expect(await screen.findByTestId('ext-doc-record-item-6001')).toBeInTheDocument();
    await waitFor(() => {
      expect(previewFetchedIds).toContain('6001');
      expect(screen.getByTestId('ext-doc-pdf-preview-ready')).toBeInTheDocument();
    });

    // 2. 点击「系统阅读器打开」辅助入口
    fireEvent.click(screen.getByTestId('ext-doc-preview-open-reader-btn'));
    await waitFor(() => {
      expect(readerOpenedId).toBe('6001');
    });

    // 3. 打开本机直打弹窗：自动带入模板 printPreset，且 printCount=1 强制防重二次确认
    fireEvent.click(screen.getByTestId('ext-doc-open-print-modal-btn'));
    expect(await screen.findByTestId('ext-doc-print-modal')).toBeInTheDocument();
    expect(screen.getByTestId('ext-doc-paper-select')).toHaveValue('THERMAL_80MM');
    expect(screen.getByTestId('ext-doc-orientation-select')).toHaveValue('LANDSCAPE');
    expect(screen.getByTestId('ext-doc-copies-input')).toHaveValue(2);
    expect(screen.getByTestId('ext-doc-reprint-warning')).toBeInTheDocument();

    const submitPrintBtn = screen.getByTestId('ext-doc-print-submit-btn');
    expect(submitPrintBtn).toBeDisabled();

    // 勾选防重确认后提交 -> 首次模拟服务端 124024 超限阻断不出纸
    fireEvent.click(screen.getByTestId('ext-doc-reprint-confirm-checkbox'));
    await waitFor(() => {
      expect(submitPrintBtn).not.toBeDisabled();
    });
    fireEvent.click(submitPrintBtn);
    expect(await screen.findByTestId('ext-doc-print-block-error')).toHaveTextContent('124024');

    // 再次提交准入通过 -> 弹窗关闭并刷新累计打印次数与末次打印时间
    fireEvent.click(submitPrintBtn);
    await waitFor(() => {
      expect(screen.queryByTestId('ext-doc-print-modal')).not.toBeInTheDocument();
      expect(screen.getByTestId('ext-doc-record-print-count-6001')).toHaveTextContent('已打印 3 次');
      expect(screen.getByTestId('ext-doc-record-last-printed-6001')).toHaveTextContent(
        '2026-12-30 18:15:00',
      );
    });

    // 4. 切换至「模板套打」执行单条套打并无缝跳转回预览
    fireEvent.click(screen.getByTestId('ext-doc-tab-render'));
    expect(await screen.findByTestId('ext-doc-render-tab')).toBeInTheDocument();
    expect(screen.getByTestId('ext-doc-open-web-templates-btn')).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('ext-doc-field-seal-financeSeal'), {
      target: { value: '4001' },
    });
    fireEvent.click(screen.getByTestId('ext-doc-render-submit-btn'));
    await waitFor(() => {
      expect(renderPayloads).toHaveLength(1);
      expect(renderPayloads[0]).toMatchObject({
        outputFormat: 'PDF',
        sealBindings: { financeSeal: '4001' },
      });
      expect(screen.getByTestId('ext-doc-records-tab')).toBeInTheDocument();
    });

    // 5. 切换至「快速 PDF 处理」执行水印 + 关键字盖章
    fireEvent.click(screen.getByTestId('ext-doc-tab-govern'));
    expect(await screen.findByTestId('ext-doc-govern-tab')).toBeInTheDocument();
    expect(screen.getByTestId('ext-doc-open-web-seals-btn')).toBeInTheDocument();
    expect(screen.getByTestId('ext-doc-open-web-decrypt-btn')).toBeInTheDocument();

    // 等待归档记录下拉完成异步水合后再提交治理请求
    await waitFor(() => {
      expect(
        (screen.getByTestId('ext-doc-govern-record-select') as HTMLSelectElement).value,
      ).not.toBe('');
    });

    fireEvent.click(screen.getByTestId('ext-doc-govern-seal-toggle'));
    await waitFor(() => {
      expect((screen.getByTestId('ext-doc-govern-seal-select') as HTMLSelectElement).value).toBe(
        '4001',
      );
    });
    fireEvent.change(screen.getByTestId('ext-doc-govern-seal-mode'), {
      target: { value: 'KEYWORD' },
    });
    fireEvent.change(screen.getByTestId('ext-doc-govern-seal-keyword'), {
      target: { value: '财务盖章处' },
    });
    fireEvent.click(screen.getByTestId('ext-doc-govern-submit-btn'));

    await waitFor(() => {
      expect(governPayloads).toHaveLength(1);
      expect(governPayloads[0]).toMatchObject({
        sourceRecordId: expect.any(String),
        governance: {
          watermark: { text: '内部资料 · 严禁外传' },
          seals: [{ sealId: '4001', positionMode: 'KEYWORD', keyword: '财务盖章处' }],
        },
      });
    });
  });

  it('纯浏览器 28003 预览态安全降级：同源拉取 PDF 二进制流、空打印机列表与温和直打提示', async () => {
    clearMocks();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;

    expect(await listNativePrinters()).toEqual([]);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(SAMPLE_PDF_BYTES, {
        status: 200,
        headers: { 'Content-Type': 'application/pdf' },
      }),
    );
    const bytes = await fetchDocumentPreviewPdfBytes('6001');
    expect(bytes.byteLength).toBe(SAMPLE_PDF_BYTES.byteLength);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    await expect(
      executeNativeDocumentPrint({
        recordId: '6001',
        printerName: 'HP_Office',
      }),
    ).rejects.toThrow('纯浏览器预览模式无法直连操作系统本机打印队列');
  });
});
