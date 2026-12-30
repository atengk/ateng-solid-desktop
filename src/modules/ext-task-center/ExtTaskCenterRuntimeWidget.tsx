import { useEffect } from 'react';
import { useShellStore } from '@/core/state/shell-store';
import { useExtTaskCenterStore } from './ext-task-center-store';

/**
 * `ext-task-center` 顶栏无感轻量状态守护挂件：
 * 1. 登录态初始化拉取 `GET /admin/ext/task-center/my/tasks/recent` 同步进行中任务数至 Core `ExtensionRuntimeHub`；
 * 2. 仅当存在进行中任务（`runningCount > 0`）时以 5 秒节拍轻量轮询，零活跃任务时完全停表零功耗。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const ACTIVE_POLL_INTERVAL_MS = 5000;

export function ExtTaskCenterRuntimeWidget() {
  const authStatus = useShellStore((s) => s.authStatus);
  const runningCount = useExtTaskCenterStore((s) => s.runningCount);
  const refreshRecent = useExtTaskCenterStore((s) => s.refreshRecent);

  const isSignedIn = authStatus === 'authenticated';

  useEffect(() => {
    if (!isSignedIn) {
      return;
    }
    void refreshRecent();
  }, [isSignedIn, refreshRecent]);

  useEffect(() => {
    if (!isSignedIn || runningCount <= 0) {
      return;
    }
    const timer = window.setInterval(() => {
      void refreshRecent();
    }, ACTIVE_POLL_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [isSignedIn, runningCount, refreshRecent]);

  return null;
}
