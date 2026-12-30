import { create } from 'zustand';
import {
  checkExtDesktopUpdatePolicy,
  clearExtDesktopSecurityNotice,
  flushExtDesktopPendingWipeAcks,
  getExtDesktopSnapshot,
  installExtDesktopUpdate,
  openSafeExternalUrl,
  relaunchExtDesktopApp,
  setExtDesktopUpdateChannel,
  triggerExtDesktopHeartbeat,
  type DesktopUpdateChannel,
  type DesktopUpdatePolicySnapshot,
  type DeviceSecurityNotice,
  type ExtDesktopRuntimeSnapshot,
  type UpdateInstallOutcome,
  type UpdateProgressPayload,
  type UpdaterCapabilityInfo,
} from '@/bridge';

/**
 * `ext-desktop` 前端独立状态镜像（零横向耦合其他扩展）。
 * 统一承载更新通道（`stable` / `beta`）、三态更新策略快照（`UP_TO_DATE` / `OPTIONAL` / `FORCE`）、
 * 安装进度、可选更新弹层开关以及 `129009`/`129010`/`129011` 终端安全拦截告知。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface ExtDesktopStoreState {
  channel: DesktopUpdateChannel;
  capability: UpdaterCapabilityInfo | null;
  updatePolicy: DesktopUpdatePolicySnapshot | null;
  securityNotice: DeviceSecurityNotice | null;
  pendingWipeAckCount: number;
  checkingPolicy: boolean;
  installingUpdate: boolean;
  installProgress: UpdateProgressPayload | null;
  lastInstallOutcome: UpdateInstallOutcome | null;
  updateModalOpen: boolean;

  hydrate: () => Promise<ExtDesktopRuntimeSnapshot | null>;
  applyUpdatePolicy: (policy: DesktopUpdatePolicySnapshot | null) => void;
  applySecurityNotice: (notice: DeviceSecurityNotice | null) => void;
  applyInstallProgress: (progress: UpdateProgressPayload | null) => void;
  setUpdateModalOpen: (open: boolean) => void;
  switchChannel: (channel: DesktopUpdateChannel) => Promise<ExtDesktopRuntimeSnapshot>;
  checkUpdatePolicy: (channel?: DesktopUpdateChannel) => Promise<DesktopUpdatePolicySnapshot>;
  runHeartbeat: () => Promise<void>;
  flushPendingWipeAcks: () => Promise<number>;
  executeInstallOrFallbackDownload: () => Promise<UpdateInstallOutcome>;
  relaunchAfterInstall: () => Promise<void>;
  dismissSecurityNotice: () => Promise<void>;
}

export const useExtDesktopStore = create<ExtDesktopStoreState>((set, get) => ({
  channel: 'stable',
  capability: null,
  updatePolicy: null,
  securityNotice: null,
  pendingWipeAckCount: 0,
  checkingPolicy: false,
  installingUpdate: false,
  installProgress: null,
  lastInstallOutcome: null,
  updateModalOpen: false,

  hydrate: async () => {
    try {
      const snap = await getExtDesktopSnapshot();
      if (!snap || typeof snap !== 'object') {
        return null;
      }
      set({
        channel: snap.channel ?? 'stable',
        capability: snap.capability ?? null,
        updatePolicy: snap.updatePolicy ?? null,
        securityNotice: snap.lastSecurityNotice ?? null,
        pendingWipeAckCount: snap.pendingWipeAckCount ?? 0,
      });
      return snap;
    } catch {
      return null;
    }
  },

  applyUpdatePolicy: (policy) => {
    set((state) => ({
      updatePolicy: policy,
      capability: policy?.capability ?? state.capability,
    }));
  },

  applySecurityNotice: (notice) => {
    set({ securityNotice: notice });
  },

  applyInstallProgress: (progress) => {
    set({ installProgress: progress });
  },

  setUpdateModalOpen: (open) => set({ updateModalOpen: open }),

  switchChannel: async (channel) => {
    const snap = await setExtDesktopUpdateChannel(channel);
    set({
      channel: snap.channel,
      capability: snap.capability,
      updatePolicy: snap.updatePolicy ?? get().updatePolicy,
      pendingWipeAckCount: snap.pendingWipeAckCount,
    });
    return snap;
  },

  checkUpdatePolicy: async (channel) => {
    set({ checkingPolicy: true });
    try {
      const policy = await checkExtDesktopUpdatePolicy(channel);
      if (policy && typeof policy === 'object') {
        set({
          channel: policy.channel ?? get().channel,
          capability: policy.capability ?? get().capability,
          updatePolicy: policy,
        });
      }
      return policy;
    } finally {
      set({ checkingPolicy: false });
    }
  },

  runHeartbeat: async () => {
    const outcome = await triggerExtDesktopHeartbeat();
    if (!outcome || typeof outcome !== 'object') {
      return;
    }
    if (outcome.updatePolicy) {
      set((state) => ({
        updatePolicy: outcome.updatePolicy ?? state.updatePolicy,
        capability: outcome.updatePolicy?.capability ?? state.capability,
      }));
    }
    if (outcome.securityNotice) {
      set({ securityNotice: outcome.securityNotice });
    }
  },

  flushPendingWipeAcks: async () => {
    const count = await flushExtDesktopPendingWipeAcks();
    if (count > 0) {
      void get().hydrate();
    }
    return count;
  },

  executeInstallOrFallbackDownload: async () => {
    set({ installingUpdate: true, installProgress: null });
    try {
      const outcome = await installExtDesktopUpdate();
      set({ lastInstallOutcome: outcome });
      if (outcome.mode === 'browser_download_fallback' && outcome.fallbackDownloadUrl) {
        await openSafeExternalUrl(outcome.fallbackDownloadUrl);
      }
      return outcome;
    } finally {
      set({ installingUpdate: false });
    }
  },

  relaunchAfterInstall: async () => {
    await relaunchExtDesktopApp();
  },

  dismissSecurityNotice: async () => {
    set({ securityNotice: null });
    await clearExtDesktopSecurityNotice().catch(() => {});
  },
}));
