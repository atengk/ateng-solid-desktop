import { useEffect } from 'react';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import {
  SOLID_EVENTS,
  useTauriEvent,
  type CaptureQuickShareResult,
  type FileUploadTaskRecord,
} from '@/bridge';
import { useShellStore } from '@/core/state/shell-store';
import { useExtFileStore } from './ext-file-store';

/**
 * `ext-file` 顶栏无感运行时守护挂件：
 * 1. 登录就绪后加载隔离库 `file_upload_tasks`（唤醒重启残留收敛为 `PAUSED` 的可续传任务并同步角标）；
 * 2. 订阅 Rust `solid://ext-file-upload-updated` 进度与状态机广播；
 * 3. 订阅 `solid://ext-file-capture-shared` 截屏一键出链完成事件，弹出成功通知并提供直达「我的外链」入口。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export function ExtFileRuntimeWidget() {
  const navigate = useNavigate();
  const authStatus = useShellStore((s) => s.authStatus);
  const loadUploadTasks = useExtFileStore((s) => s.loadUploadTasks);
  const applyTaskUpdate = useExtFileStore((s) => s.applyTaskUpdate);

  const isSignedIn = authStatus === 'authenticated' || authStatus === 'offline';

  useEffect(() => {
    if (!isSignedIn) {
      return;
    }
    void loadUploadTasks();
  }, [isSignedIn, loadUploadTasks]);

  useTauriEvent<FileUploadTaskRecord>(
    SOLID_EVENTS.EXT_FILE_UPLOAD_UPDATED,
    (record) => {
      applyTaskUpdate(record);
    },
    isSignedIn,
  );

  useTauriEvent<CaptureQuickShareResult>(
    SOLID_EVENTS.EXT_FILE_CAPTURE_SHARED,
    (shared) => {
      toast.success(`截屏已快传并复制 7 天外链：${shared.shareCode}`, {
        description: shared.shareUrl,
        action: {
          label: '查看我的外链',
          onClick: () => {
            void navigate('/main/file?tab=shares');
          },
        },
      });
      void loadUploadTasks();
    },
    isSignedIn,
  );

  return null;
}
