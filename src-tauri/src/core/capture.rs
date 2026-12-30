//! 纯本地全局截屏与单屏冻结帧内存管理（`xcap 0.11` + 零磁盘临时文件 + 二进制直传）。
//!
//! 核心不变量：
//! - 不依赖登录态与云端扩展，任意阶段可触发当前鼠标所在显示器的单屏冻结抓帧，规避跨屏异构 DPI 撕裂；
//! - 冻结帧 PNG 字节严格暂存于 Rust `CaptureSessionState` 进程内存槽，经 `tauri::ipc::Response`
//!   原始二进制字节流直传 `capture-overlay` Canvas，严禁落盘临时图与 Base64 JSON 序列化卡顿；
//! - 覆盖窗完成复制、另存或取消/销毁后立即 `drop` 释放内存帧，零残留；
//! - macOS 无录屏权限返回结构化权限引导状态，Linux Wayland 采集受限时返回结构化降级提示。
//!
//! @author Ateng
//! @since 2026-12-30

use std::fs;
use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::brand::APP_DISPLAY_NAME;
use super::clipboard_history::encode_rgba_to_png;

/// 标准 PNG 文件头 8 字节魔数
const PNG_MAGIC_HEADER: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
/// 单张输出截图上限（32 MB，防异常超大缓冲写盘）
const MAX_OUTPUT_PNG_BYTES: usize = 32 * 1024 * 1024;

/// 结构化截屏错误类别
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CaptureErrorKind {
    PermissionDenied,
    WaylandRestricted,
    CaptureFailed,
    SessionNotFound,
    InvalidPath,
}

/// 暴露给前端渲染层的结构化截屏异常（驱动权限引导弹窗与 Wayland 优雅降级）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CaptureError {
    pub kind: CaptureErrorKind,
    pub code: String,
    pub message: String,
    pub can_open_system_settings: bool,
}

impl CaptureError {
    pub fn macos_permission_denied() -> Self {
        Self {
            kind: CaptureErrorKind::PermissionDenied,
            code: "MACOS_SCREEN_RECORDING_DENIED".to_string(),
            message: format!(
                "尚未授予 macOS「屏幕录制与系统录音」权限，请前往系统设置勾选 {APP_DISPLAY_NAME} 后重试。"
            ),
            can_open_system_settings: true,
        }
    }

    pub fn wayland_restricted(detail: impl Into<String>) -> Self {
        Self {
            kind: CaptureErrorKind::WaylandRestricted,
            code: "LINUX_WAYLAND_RESTRICTED".to_string(),
            message: detail.into(),
            can_open_system_settings: false,
        }
    }

    pub fn capture_failed(detail: impl Into<String>) -> Self {
        Self {
            kind: CaptureErrorKind::CaptureFailed,
            code: "CAPTURE_FAILED".to_string(),
            message: detail.into(),
            can_open_system_settings: false,
        }
    }

    pub fn session_not_found() -> Self {
        Self {
            kind: CaptureErrorKind::SessionNotFound,
            code: "SESSION_NOT_FOUND".to_string(),
            message: "当前截屏会话已失效或内存帧已释放，请重新发起截屏。".to_string(),
            can_open_system_settings: false,
        }
    }

    pub fn invalid_path(detail: impl Into<String>) -> Self {
        Self {
            kind: CaptureErrorKind::InvalidPath,
            code: "INVALID_PATH".to_string(),
            message: detail.into(),
            can_open_system_settings: false,
        }
    }
}

/// 显示器原始几何参数（用于统一换算物理/逻辑坐标与 DPI 缩放比）
#[derive(Debug, Clone)]
pub struct RawMonitorMetrics {
    pub monitor_id: u32,
    pub monitor_name: String,
    pub raw_x: i32,
    pub raw_y: i32,
    pub reported_width: u32,
    pub reported_height: u32,
    pub physical_width: u32,
    pub physical_height: u32,
    pub raw_scale_factor: f64,
}

/// 捕获目标显示器的逻辑坐标、物理分辨率与 DPI 缩放比
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CapturedMonitorGeometry {
    pub monitor_id: u32,
    pub monitor_name: String,
    pub x: i32,
    pub y: i32,
    pub logical_width: u32,
    pub logical_height: u32,
    pub physical_width: u32,
    pub physical_height: u32,
    pub scale_factor: f64,
}

/// 单次截屏会话元数据（严禁包含图像字节，图像经 `tauri::ipc::Response` 二进制直传）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CaptureSessionMeta {
    pub capture_id: String,
    pub monitor: CapturedMonitorGeometry,
    pub byte_size: usize,
    pub created_at: i64,
}

struct CapturedFrameSlot {
    meta: CaptureSessionMeta,
    png_bytes: Vec<u8>,
}

/// 最外缘屏幕采集薄 Trait 接缝（便于零 GUI 单测注入内存抓帧桩与权限/Wayland 错误桩）
pub trait CaptureBackend: Send + Sync {
    /// 采集前置权限检查（macOS 录屏权限等）
    fn check_permission(&self) -> Result<(), CaptureError>;
    /// 按当前鼠标全局坐标定位所在显示器并抓取单屏无损 PNG 帧（纯内存，严禁落盘）
    fn capture_monitor_at(
        &self,
        cursor_x: i32,
        cursor_y: i32,
    ) -> Result<(CapturedMonitorGeometry, Vec<u8>), CaptureError>;
}

/// 托管于 `tauri::Manager::manage` 的进程级单屏截屏内存槽
#[derive(Default)]
pub struct CaptureSessionState {
    active: Mutex<Option<CapturedFrameSlot>>,
}

impl CaptureSessionState {
    /// 触发单屏抓帧并将无损 PNG 存入进程内存槽（同步释放任何旧帧）
    pub fn start_with_backend(
        &self,
        backend: &dyn CaptureBackend,
        cursor_x: i32,
        cursor_y: i32,
    ) -> Result<CaptureSessionMeta, CaptureError> {
        backend.check_permission()?;
        let (monitor, png_bytes) = backend.capture_monitor_at(cursor_x, cursor_y)?;
        self.store_captured_frame(monitor, png_bytes)
    }

    /// 将已完成抓帧的单屏无损 PNG 写入进程内存槽（零磁盘临时文件，同步释放任何旧帧）
    pub fn store_captured_frame(
        &self,
        monitor: CapturedMonitorGeometry,
        png_bytes: Vec<u8>,
    ) -> Result<CaptureSessionMeta, CaptureError> {
        if png_bytes.is_empty() {
            return Err(CaptureError::capture_failed("抓取到的屏幕帧为空"));
        }

        let meta = CaptureSessionMeta {
            capture_id: Uuid::new_v4().to_string(),
            monitor,
            byte_size: png_bytes.len(),
            created_at: unix_epoch_secs(),
        };

        let mut guard = self
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(CapturedFrameSlot {
            meta: meta.clone(),
            png_bytes,
        });
        Ok(meta)
    }

    /// 读取当前存活截屏会话元数据（不含图像字节）
    pub fn active_meta(&self) -> Option<CaptureSessionMeta> {
        let guard = self
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.as_ref().map(|slot| slot.meta.clone())
    }

    /// 按 `capture_id` 读取内存帧 PNG 原始字节供 `tauri::ipc::Response` 二进制直传
    pub fn get_frame_bytes(&self, capture_id: &str) -> Result<Vec<u8>, CaptureError> {
        let guard = self
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match guard.as_ref() {
            Some(slot) if slot.meta.capture_id == capture_id => Ok(slot.png_bytes.clone()),
            _ => Err(CaptureError::session_not_found()),
        }
    }

    /// 销毁截屏会话并立即 `drop` 释放 4K 冻结帧内存
    pub fn release_session(&self, capture_id: Option<&str>) -> bool {
        let mut guard = self
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match (guard.as_ref(), capture_id) {
            (Some(slot), Some(expected)) if slot.meta.capture_id != expected => false,
            (Some(_), _) => {
                *guard = None;
                true
            }
            (None, _) => false,
        }
    }

    /// 判断当前内存槽中是否仍驻留冻结帧
    pub fn has_active_frame(&self) -> bool {
        let guard = self
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.is_some()
    }
}

/// 根据采集图像物理尺寸、显示器上报尺寸与 DPI 缩放比归一计算逻辑窗口几何参数
pub fn compute_monitor_geometry(raw: RawMonitorMetrics) -> CapturedMonitorGeometry {
    let scale_factor = if raw.raw_scale_factor.is_finite() && raw.raw_scale_factor > 0.25 {
        raw.raw_scale_factor
    } else {
        1.0
    };

    // 若显示器上报宽高与物理像素接近且 scale_factor > 1（典型 Windows DPI），坐标同步折算逻辑像素
    let coords_are_physical = scale_factor > 1.01
        && raw.reported_width > 0
        && raw.reported_width.abs_diff(raw.physical_width) <= 2
        && raw.reported_height.abs_diff(raw.physical_height) <= 2;

    let (x, y) = if coords_are_physical {
        (
            (f64::from(raw.raw_x) / scale_factor).round() as i32,
            (f64::from(raw.raw_y) / scale_factor).round() as i32,
        )
    } else {
        (raw.raw_x, raw.raw_y)
    };

    let logical_width = (f64::from(raw.physical_width) / scale_factor)
        .round()
        .max(1.0) as u32;
    let logical_height = (f64::from(raw.physical_height) / scale_factor)
        .round()
        .max(1.0) as u32;

    CapturedMonitorGeometry {
        monitor_id: raw.monitor_id,
        monitor_name: raw.monitor_name,
        x,
        y,
        logical_width,
        logical_height,
        physical_width: raw.physical_width,
        physical_height: raw.physical_height,
        scale_factor,
    }
}

/// 安全校验并落盘用户选定路径的 PNG 标注截图
pub fn save_captured_png(file_path: &str, png_bytes: &[u8]) -> Result<usize, CaptureError> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return Err(CaptureError::invalid_path("保存路径不能为空"));
    }
    let path = Path::new(trimmed);
    let is_png = path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("png"));
    if !is_png {
        return Err(CaptureError::invalid_path(
            "标注截图仅允许保存为 .png 图像格式",
        ));
    }
    if png_bytes.len() < PNG_MAGIC_HEADER.len() || !png_bytes.starts_with(&PNG_MAGIC_HEADER) {
        return Err(CaptureError::invalid_path(
            "待保存图像数据不是有效的 PNG 格式",
        ));
    }
    if png_bytes.len() > MAX_OUTPUT_PNG_BYTES {
        return Err(CaptureError::invalid_path("待保存截图体积超过 32 MB 上限"));
    }

    fs::write(path, png_bytes)
        .map_err(|err| CaptureError::capture_failed(format!("写入 PNG 截图文件失败: {err}")))?;
    Ok(png_bytes.len())
}

fn is_linux_wayland() -> bool {
    cfg!(target_os = "linux")
        && (std::env::var("XDG_SESSION_TYPE")
            .map(|v| v.eq_ignore_ascii_case("wayland"))
            .unwrap_or(false)
            || std::env::var_os("WAYLAND_DISPLAY").is_some())
}

/// 基于 `xcap 0.11` 的生产跨平台单屏冻结抓帧后端
#[derive(Default)]
pub struct XcapCaptureBackend;

impl CaptureBackend for XcapCaptureBackend {
    fn check_permission(&self) -> Result<(), CaptureError> {
        Ok(())
    }

    fn capture_monitor_at(
        &self,
        cursor_x: i32,
        cursor_y: i32,
    ) -> Result<(CapturedMonitorGeometry, Vec<u8>), CaptureError> {
        let monitor = match xcap::Monitor::from_point(cursor_x, cursor_y) {
            Ok(m) => m,
            Err(point_err) => {
                let monitors = xcap::Monitor::all().map_err(|all_err| {
                    if is_linux_wayland() {
                        CaptureError::wayland_restricted(format!(
                            "当前 Linux Wayland 合成器暂未开放屏幕枚举权限（{all_err}），请在系统截屏门户授权或切换 X11 会话后重试。"
                        ))
                    } else {
                        CaptureError::capture_failed(format!(
                            "无法枚举当前显示器（point={point_err}, all={all_err}）"
                        ))
                    }
                })?;
                monitors
                    .iter()
                    .find(|m| m.is_primary().unwrap_or(false))
                    .cloned()
                    .or_else(|| monitors.into_iter().next())
                    .ok_or_else(|| {
                        if is_linux_wayland() {
                            CaptureError::wayland_restricted(
                                "Linux Wayland 会话未返回可用显示器，请确认桌面门户截屏权限已开启。",
                            )
                        } else {
                            CaptureError::capture_failed("未检测到任何可用显示器")
                        }
                    })?
            }
        };

        let rgba_img = monitor.capture_image().map_err(|err| {
            if is_linux_wayland() {
                CaptureError::wayland_restricted(format!(
                    "Linux Wayland 合成器拒绝或中止了单屏抓帧（{err}），已安全中止截屏而不影响工作台运行。"
                ))
            } else {
                CaptureError::capture_failed(format!("抓取当前显示器画面失败: {err}"))
            }
        })?;

        let physical_width = rgba_img.width();
        let physical_height = rgba_img.height();
        let png_bytes = encode_rgba_to_png(rgba_img.as_raw(), physical_width, physical_height)
            .map_err(CaptureError::capture_failed)?;

        let monitor_id = monitor.id().unwrap_or(0);
        let monitor_name = monitor
            .friendly_name()
            .or_else(|_| monitor.name())
            .unwrap_or_else(|_| format!("Display-{monitor_id}"));
        let raw_x = monitor.x().unwrap_or(0);
        let raw_y = monitor.y().unwrap_or(0);
        let reported_width = monitor.width().unwrap_or(physical_width);
        let reported_height = monitor.height().unwrap_or(physical_height);
        let raw_scale = f64::from(monitor.scale_factor().unwrap_or(1.0));

        let geometry = compute_monitor_geometry(RawMonitorMetrics {
            monitor_id,
            monitor_name,
            raw_x,
            raw_y,
            reported_width,
            reported_height,
            physical_width,
            physical_height,
            raw_scale_factor: raw_scale,
        });

        Ok((geometry, png_bytes))
    }
}

fn unix_epoch_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use tempfile::tempdir;

    use super::*;

    struct MockOkCaptureBackend;

    impl CaptureBackend for MockOkCaptureBackend {
        fn check_permission(&self) -> Result<(), CaptureError> {
            Ok(())
        }

        fn capture_monitor_at(
            &self,
            cursor_x: i32,
            cursor_y: i32,
        ) -> Result<(CapturedMonitorGeometry, Vec<u8>), CaptureError> {
            // 模拟位于第二屏 (3840, 0) 的 4K 200% DPI 显示器抓帧（零磁盘临时文件）
            let rgba = vec![
                37, 99, 235, 255, 255, 255, 255, 255, 16, 185, 129, 255, 15, 23, 42, 255,
            ];
            let png = encode_rgba_to_png(&rgba, 2, 2).expect("encode mock png");
            let geo = compute_monitor_geometry(RawMonitorMetrics {
                monitor_id: 2,
                monitor_name: format!("Display@{cursor_x},{cursor_y}"),
                raw_x: 3840,
                raw_y: 0,
                reported_width: 3840,
                reported_height: 2160,
                physical_width: 3840,
                physical_height: 2160,
                raw_scale_factor: 2.0,
            });
            Ok((geo, png))
        }
    }

    struct MockDeniedBackend;

    impl CaptureBackend for MockDeniedBackend {
        fn check_permission(&self) -> Result<(), CaptureError> {
            Err(CaptureError::macos_permission_denied())
        }

        fn capture_monitor_at(
            &self,
            _cursor_x: i32,
            _cursor_y: i32,
        ) -> Result<(CapturedMonitorGeometry, Vec<u8>), CaptureError> {
            unreachable!("must fail during permission check")
        }
    }

    struct MockWaylandRestrictedBackend;

    impl CaptureBackend for MockWaylandRestrictedBackend {
        fn check_permission(&self) -> Result<(), CaptureError> {
            Ok(())
        }

        fn capture_monitor_at(
            &self,
            _cursor_x: i32,
            _cursor_y: i32,
        ) -> Result<(CapturedMonitorGeometry, Vec<u8>), CaptureError> {
            Err(CaptureError::wayland_restricted(
                "Wayland portal denied screencast",
            ))
        }
    }

    #[test]
    fn capture_session_stores_binary_png_in_memory_and_releases_cleanly_without_temp_files() {
        let state = CaptureSessionState::default();
        let meta = state
            .start_with_backend(&MockOkCaptureBackend, 4100, 600)
            .expect("start mock capture");

        assert_eq!(meta.monitor.x, 1920);
        assert_eq!(meta.monitor.logical_width, 1920);
        assert_eq!(meta.monitor.logical_height, 1080);
        assert_eq!(meta.monitor.physical_width, 3840);
        assert_eq!(meta.monitor.physical_height, 2160);
        assert!((meta.monitor.scale_factor - 2.0).abs() < f64::EPSILON);
        assert!(state.has_active_frame());

        let frame_bytes = state
            .get_frame_bytes(&meta.capture_id)
            .expect("binary frame bytes");
        assert!(frame_bytes.starts_with(&PNG_MAGIC_HEADER));
        assert_eq!(frame_bytes.len(), meta.byte_size);

        // 释放后内存槽归零，再次拉取返回结构化 SessionNotFound
        assert!(state.release_session(Some(&meta.capture_id)));
        assert!(!state.has_active_frame());
        let err = state
            .get_frame_bytes(&meta.capture_id)
            .expect_err("must be released");
        assert_eq!(err.kind, CaptureErrorKind::SessionNotFound);
    }

    #[test]
    fn permission_denied_and_wayland_restricted_return_structured_errors() {
        let state = CaptureSessionState::default();
        let mac_err = state
            .start_with_backend(&MockDeniedBackend, 100, 100)
            .expect_err("macos denied");
        assert_eq!(mac_err.kind, CaptureErrorKind::PermissionDenied);
        assert!(mac_err.can_open_system_settings);
        assert!(!state.has_active_frame());

        let wayland_err = state
            .start_with_backend(&MockWaylandRestrictedBackend, 100, 100)
            .expect_err("wayland restricted");
        assert_eq!(wayland_err.kind, CaptureErrorKind::WaylandRestricted);
        assert!(!wayland_err.can_open_system_settings);
    }

    #[test]
    fn save_captured_png_validates_extension_and_magic_header() {
        let dir = tempdir().expect("tempdir");
        let rgba = vec![12, 98, 224, 255];
        let valid_png = encode_rgba_to_png(&rgba, 1, 1).expect("png");

        let bad_ext = dir.path().join("shot.jpg");
        let err_ext =
            save_captured_png(bad_ext.to_str().expect("str"), &valid_png).expect_err("reject jpg");
        assert_eq!(err_ext.kind, CaptureErrorKind::InvalidPath);

        let ok_path = dir.path().join("shot.png");
        let err_magic = save_captured_png(ok_path.to_str().expect("str"), b"not-a-png")
            .expect_err("reject non-png bytes");
        assert_eq!(err_magic.kind, CaptureErrorKind::InvalidPath);

        let written =
            save_captured_png(ok_path.to_str().expect("str"), &valid_png).expect("write valid png");
        assert_eq!(written, valid_png.len());
        assert_eq!(fs::read(&ok_path).expect("read back"), valid_png);
    }
}
