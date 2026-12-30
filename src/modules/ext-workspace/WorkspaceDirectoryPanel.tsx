import {
  Building2,
  Copy,
  Mail,
  Phone,
  Search,
  ShieldCheck,
  UserRound,
  WifiOff,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  copyPlainTextToClipboard,
  getWorkspaceColleagueDetail,
  listWorkspaceDirectoryDepts,
  normalizeDesktopApiError,
  pageWorkspaceColleagues,
  type WorkspaceColleagueCardVO,
  type WorkspaceDeptOptionVO,
} from '@/bridge';
import { Button } from '@/core/ui/Button';

/**
 * 效率空间子页签 ④：全员只读脱敏同事通讯录（1:1 对齐 `/admin/ext/workspace/directory/**`）。
 *
 * 合规与隐私底线：
 * - 强锁定当前登录员工归属租户 `ownerTenantId`，零后台用户管理权限门槛；
 * - 手机号与电子邮箱均由服务端出界强制脱敏（零明文 PII 流出），前端仅展示与复制脱敏名片摘要；
 * - 支持部门树递归筛选、姓名/账号模糊检索与完整手机号/邮箱精确匹配，以及从 Spotlight 点击同事深链
 *   `/ext/workspace/directory?userId=...` 自动加载并高亮该同事卡片。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface WorkspaceDirectoryPanelProps {
  isOffline: boolean;
  focusUserId?: string | null;
}

interface DeptTreeNodeProps {
  node: WorkspaceDeptOptionVO;
  depth: number;
  selectedDeptId: string | null;
  onSelect: (deptId: string) => void;
}

function DeptTreeNode({ node, depth, selectedDeptId, onSelect }: DeptTreeNodeProps) {
  const active = selectedDeptId === node.id;
  return (
    <li>
      <button
        type="button"
        data-testid={`workspace-dept-${node.id}`}
        style={{ paddingLeft: `${depth * 12 + 10}px` }}
        onClick={() => onSelect(node.id)}
        className={`flex w-full cursor-pointer items-center gap-1.5 rounded-[var(--solid-desktop-radius-md)] py-1.5 pr-2 text-left text-xs transition-colors ${
          active ? 'bg-brand-soft font-medium text-brand' : 'text-ink-regular hover:bg-subtle'
        }`}
      >
        <Building2 className="h-3 w-3 shrink-0 text-ink-muted" aria-hidden="true" />
        <span className="truncate">{node.deptName}</span>
      </button>
      {node.children && node.children.length > 0 ? (
        <ul className="mt-0.5 flex flex-col gap-0.5">
          {node.children.map((child) => (
            <DeptTreeNode
              key={child.id}
              node={child}
              depth={depth + 1}
              selectedDeptId={selectedDeptId}
              onSelect={onSelect}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

export function WorkspaceDirectoryPanel({
  isOffline,
  focusUserId,
}: WorkspaceDirectoryPanelProps) {
  const [depts, setDepts] = useState<WorkspaceDeptOptionVO[]>([]);
  const [selectedDeptId, setSelectedDeptId] = useState<string | null>(null);
  const [keyword, setKeyword] = useState('');
  const [currentPage, setCurrentPage] = useState(1);
  const [records, setRecords] = useState<WorkspaceColleagueCardVO[]>([]);
  const [total, setTotal] = useState(0);
  const [pages, setPages] = useState(1);
  const [focusedDetail, setFocusedDetail] = useState<WorkspaceColleagueCardVO | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // 1. 拉取部门树
  useEffect(() => {
    if (isOffline) return;
    let cancelled = false;
    void listWorkspaceDirectoryDepts()
      .then((rows) => {
        if (!cancelled) setDepts(rows);
      })
      .catch(() => {
        if (!cancelled) setDepts([]);
      });
    return () => {
      cancelled = true;
    };
  }, [isOffline]);

  // 2. 分页拉取脱敏同事卡片（带 200ms 防抖）
  useEffect(() => {
    if (isOffline) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void pageWorkspaceColleagues({
        deptId: selectedDeptId,
        keyword: keyword.trim() || undefined,
        current: currentPage,
        size: 18,
      })
        .then((page) => {
          if (cancelled) return;
          setRecords(page.records);
          setTotal(page.total);
          setPages(Math.max(1, page.pages));
          setErrorMsg(null);
        })
        .catch((err) => {
          if (cancelled) return;
          setErrorMsg(normalizeDesktopApiError(err).msg);
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [isOffline, selectedDeptId, keyword, currentPage]);

  // 3. 若由 Spotlight 深链携带 `userId`，拉取目标同事脱敏详情卡置顶展示
  useEffect(() => {
    if (isOffline || !focusUserId || !/^\d+$/.test(focusUserId)) return;
    let cancelled = false;
    void getWorkspaceColleagueDetail(focusUserId)
      .then((card) => {
        if (!cancelled) setFocusedDetail(card);
      })
      .catch((err) => {
        if (!cancelled) {
          toast.warning(normalizeDesktopApiError(err).msg);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isOffline, focusUserId]);

  const handleCopySummary = async (card: WorkspaceColleagueCardVO) => {
    const summaryParts = [
      `${card.nickname || card.username} (@${card.username})`,
      card.deptName ? `部门：${card.deptName}` : null,
      card.postNames.length > 0 ? `岗位：${card.postNames.join(' / ')}` : null,
      card.phone ? `手机：${card.phone}` : null,
      card.email ? `邮箱：${card.email}` : null,
    ].filter(Boolean);
    try {
      await copyPlainTextToClipboard(summaryParts.join(' · '));
      toast.success(`已复制 ${card.nickname || card.username} 的脱敏名片摘要`);
    } catch {
      toast.error('复制到剪贴板失败');
    }
  };

  if (isOffline) {
    return (
      <div
        data-testid="workspace-directory-offline"
        className="flex flex-1 flex-col items-center justify-center gap-2 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-8 text-center text-xs text-ink-muted"
      >
        <WifiOff className="h-5 w-5 text-warning" aria-hidden="true" />
        <p className="font-medium text-ink">当前处于离线受控工作态</p>
        <p className="text-[11px]">
          同事通讯录按隐私合规策略不落盘离线缓存，恢复网络连接后即可实时查询。
        </p>
      </div>
    );
  }

  return (
    <div
      data-testid="workspace-directory-panel"
      className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-[240px_1fr]"
    >
      {/* 左侧组织部门树 */}
      <aside className="flex min-h-0 flex-col rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-2.5">
        <div className="mb-2 flex items-center justify-between px-1 text-xs font-semibold text-ink">
          <span>组织部门</span>
          <span className="text-[10px] font-normal text-ink-muted">仅本归属租户</span>
        </div>
        <div className="flex-1 overflow-y-auto">
          <ul className="flex flex-col gap-0.5">
            <li>
              <button
                type="button"
                data-testid="workspace-dept-all"
                onClick={() => {
                  setSelectedDeptId(null);
                  setCurrentPage(1);
                }}
                className={`flex w-full cursor-pointer items-center gap-1.5 rounded-[var(--solid-desktop-radius-md)] px-2.5 py-1.5 text-left text-xs transition-colors ${
                  selectedDeptId === null
                    ? 'bg-brand-soft font-medium text-brand'
                    : 'text-ink-regular hover:bg-subtle'
                }`}
              >
                <Building2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>全部在职同事</span>
              </button>
            </li>
            {depts.map((dept) => (
              <DeptTreeNode
                key={dept.id}
                node={dept}
                depth={0}
                selectedDeptId={selectedDeptId}
                onSelect={(id) => {
                  setSelectedDeptId(id);
                  setCurrentPage(1);
                }}
              />
            ))}
          </ul>
        </div>
      </aside>

      {/* 右侧脱敏同事卡片网格 */}
      <div className="flex min-h-0 flex-1 flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="relative min-w-[240px] flex-1 max-w-md">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-ink-muted"
              aria-hidden="true"
            />
            <input
              type="text"
              aria-label="搜索同事"
              data-testid="workspace-directory-search-input"
              value={keyword}
              onChange={(e) => {
                setKeyword(e.target.value);
                setCurrentPage(1);
              }}
              placeholder="按姓名、账号或完整手机号 / 邮箱精确匹配…"
              className="h-8 w-full rounded-[var(--solid-desktop-radius-md)] border border-border bg-surface pr-2.5 pl-8 text-xs text-ink outline-none focus:border-brand"
            />
          </div>

          <div className="inline-flex items-center gap-1.5 rounded-full bg-subtle px-2.5 py-1 text-[11px] text-ink-secondary">
            <ShieldCheck className="h-3.5 w-3.5 text-brand" aria-hidden="true" />
            <span>联系方式已脱敏保护 · 共 {total} 位在职同事</span>
          </div>
        </div>

        {focusedDetail && focusUserId === focusedDetail.userId ? (
          <div
            data-testid={`workspace-colleague-focused-${focusedDetail.userId}`}
            className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--solid-desktop-radius-lg)] border border-brand bg-brand-soft/60 px-4 py-3"
          >
            <div className="flex items-center gap-3">
              <div className="flex h-9 w-9 items-center justify-center rounded-full bg-brand text-xs font-semibold text-brand-ink">
                {(focusedDetail.nickname || focusedDetail.username).slice(0, 1)}
              </div>
              <div>
                <div className="flex items-center gap-2 text-xs font-semibold text-ink">
                  <span>{focusedDetail.nickname || focusedDetail.username}</span>
                  <span className="font-mono text-[11px] font-normal text-ink-muted">
                    @{focusedDetail.username}
                  </span>
                  <span className="rounded bg-surface px-1.5 py-0.5 text-[10px] text-brand">
                    Spotlight 定位
                  </span>
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-3 text-[11px] text-ink-secondary">
                  {focusedDetail.deptName ? <span>{focusedDetail.deptName}</span> : null}
                  {focusedDetail.postNames.length > 0 ? (
                    <span>{focusedDetail.postNames.join(' / ')}</span>
                  ) : null}
                  {focusedDetail.phone ? <span>{focusedDetail.phone}</span> : null}
                  {focusedDetail.email ? <span>{focusedDetail.email}</span> : null}
                </div>
              </div>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => void handleCopySummary(focusedDetail)}
            >
              <Copy className="h-3 w-3" aria-hidden="true" />
              <span>复制脱敏名片</span>
            </Button>
          </div>
        ) : null}

        {errorMsg ? (
          <div
            role="alert"
            className="rounded-[var(--solid-desktop-radius-md)] border border-danger/40 bg-danger-soft px-3 py-2 text-xs text-danger"
          >
            {errorMsg}
          </div>
        ) : null}

        {records.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-[var(--solid-desktop-radius-lg)] border border-dashed border-border bg-surface p-8 text-xs text-ink-muted">
            <UserRound className="h-5 w-5 text-ink-muted" aria-hidden="true" />
            <span>未找到匹配的在职同事</span>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-2.5 overflow-y-auto md:grid-cols-2 xl:grid-cols-3">
            {records.map((card) => (
              <article
                key={card.userId}
                data-testid={`workspace-colleague-card-${card.userId}`}
                className="flex flex-col justify-between gap-2.5 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-3.5 transition-colors hover:border-brand"
              >
                <div className="flex items-start gap-2.5">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-brand-soft text-xs font-semibold text-brand">
                    {(card.nickname || card.username).slice(0, 1)}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-xs font-semibold text-ink">
                        {card.nickname || card.username}
                      </span>
                      <span className="truncate font-mono text-[10px] text-ink-muted">
                        @{card.username}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate text-[11px] text-ink-secondary">
                      {card.deptName || '未分配部门'}
                      {card.postNames.length > 0 ? ` · ${card.postNames.join(' / ')}` : ''}
                    </div>
                  </div>
                </div>

                <div className="flex flex-col gap-1 border-t border-border-light pt-2 text-[11px] text-ink-secondary">
                  <div className="flex items-center gap-1.5">
                    <Phone className="h-3 w-3 shrink-0 text-ink-muted" aria-hidden="true" />
                    <span className="font-mono">{card.phone || '未登记'}</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Mail className="h-3 w-3 shrink-0 text-ink-muted" aria-hidden="true" />
                    <span className="truncate font-mono">{card.email || '未登记'}</span>
                  </div>
                </div>

                <div className="flex justify-end">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid={`workspace-colleague-copy-${card.userId}`}
                    onClick={() => void handleCopySummary(card)}
                  >
                    <Copy className="h-3 w-3" aria-hidden="true" />
                    <span>复制摘要</span>
                  </Button>
                </div>
              </article>
            ))}
          </div>
        )}

        {pages > 1 ? (
          <div className="flex items-center justify-end gap-2 border-t border-border-light pt-2 text-xs">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={currentPage <= 1}
              onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
            >
              上一页
            </Button>
            <span className="font-mono text-[11px] text-ink-secondary tabular-nums">
              {currentPage} / {pages}
            </span>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={currentPage >= pages}
              onClick={() => setCurrentPage((p) => Math.min(pages, p + 1))}
            >
              下一页
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
