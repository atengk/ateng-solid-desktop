//! `ext-document` 官方桌面扩展原生运行时模块：
//! 归档 PDF 零凭据二进制流代理缓存、本地待治理 PDF 三模上传与跨平台零外挂本机原生 PDF 直打闭环。
//!
//! 架构不变量与主流程概览：
//! 1. **零凭据归档预览流与隔离库 `temp/` 复用**：
//!    - 经 Rust 托管网关代理请求 `GET /admin/ext/document/records/{id}/preview` 获取原始 PDF 二进制流，
//!      校验 `%PDF-` 魔数后写入当前激活 `Scoped Local Vault` 的 `temp/doc-preview-{id}.pdf`，并通过 Tauri
//!      `ipc::Response` 零 Base64 直传前端 `pdfjs-dist` Canvas 分页渲染，同时供本机直打与系统默认阅读器复用。
//! 2. **零外挂跨平台本机原生直打（`NativePrinterBackend`）**：
//!    - **macOS / Linux**：薄封装系统内置 CUPS CLI（`lpstat -p -d` 枚举打印机与默认机，`lp` 严格通过参数数组投递 PDF
//!      与纸张/方向/边距/份数选项，零 Shell 拼接、强制白名单校验杜绝命令注入）；
//!    - **Windows**：仅在 Windows 目标依赖下引入微软官方 `windows` crate 最小特性集，以 `EnumPrintersW` Level 4 +
//!      `GetDefaultPrinterW` 枚举本机打印机，使用 WinRT `Windows.Data.Pdf.PdfDocument` 逐页光栅化至内存 PNG 后经
//!      `png` 解码并由 Win32 GDI `CreateDCW` / `StartDocW` / `StartPage` / `StretchDIBits` 直送打印机 Spooler，
//!      零 Ghostscript / 零 Pdfium 动态库。
//! 3. **前置打印额度准入状态机（严禁先出纸后补扣）**：
//!    - 用户在前端完成 `printCount > 0` 防重二次确认后，Rust 先校验记录与预设参数并备好缓存 PDF，
//!      **先调用 `POST /admin/ext/document/records/{id}/print-audit`** 校验并原子扣减额度（遇 `124024` 超限或
//!      `124021` 产物已清理立即硬阻断返回错误、绝不调用 OS 打印队列），准入通过后再投递 `NativePrinterBackend::print_pdf`。
//!
//! @author Ateng
//! @since 2026-12-30

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;

use crate::core::brand::APP_SHORT_NAME;

use crate::core::commands::{build_gateway_context, handle_session_expired};
use crate::core::gateway::{ApiErrorKind, DesktopApiError, GatewayRequestContext, GatewayRuntime};
use crate::core::state::ShellRuntimeState;
use crate::core::vault::VaultManager;

// ==================== 常量与后端 1:1 业务错误码 ====================

/// 本次打印份数超出模板 `maxPrintCount` 上限（对齐后端 `ExtDocumentResultCode.DOC_PRINT_LIMIT_EXCEEDED`）
pub const CODE_DOC_PRINT_LIMIT_EXCEEDED: i64 = 124024;

/// 归档文档产物已过期清理（对齐后端 `ExtDocumentResultCode.DOC_RECORD_ARTIFACT_CLEANED`）
pub const CODE_DOC_RECORD_ARTIFACT_CLEANED: i64 = 124021;

/// 模板打印预设配置非法（对齐后端 `ExtDocumentResultCode.DOC_PRINT_PRESET_INVALID`）
pub const CODE_DOC_PRINT_PRESET_INVALID: i64 = 124023;

/// 本地待治理 PDF 单文件大小上限（20 MB，对齐后端 `maxPdfInputBytes`）
pub const MAX_GOVERN_PDF_BYTES: u64 = 20 * 1024 * 1024;

/// 允许的纸张规格白名单（与后端 `DocumentPrintPresetSupport.ALLOWED_PAPER_SIZES` 1:1 对齐）
pub const ALLOWED_PAPER_SIZES: &[&str] = &["A4", "A5", "LETTER", "THERMAL_80MM"];

/// 允许的打印方向白名单（与后端 `DocumentPrintPresetSupport.ALLOWED_ORIENTATIONS` 1:1 对齐）
pub const ALLOWED_ORIENTATIONS: &[&str] = &["PORTRAIT", "LANDSCAPE"];

// ==================== 协议数据结构（与后端 1:1 对齐） ====================

/// 模板/单次打印版式预设参数（映射后端 `DocPrintPresetDTO`）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DocPrintPreset {
    #[serde(default = "default_paper_size")]
    pub paper_size: String,
    #[serde(default = "default_orientation")]
    pub orientation: String,
    #[serde(default = "default_margin_mm")]
    pub margin_top_mm: u32,
    #[serde(default = "default_margin_mm")]
    pub margin_right_mm: u32,
    #[serde(default = "default_margin_mm")]
    pub margin_bottom_mm: u32,
    #[serde(default = "default_margin_mm")]
    pub margin_left_mm: u32,
    #[serde(default = "default_copies")]
    pub default_copies: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_print_count: Option<u32>,
}

fn default_paper_size() -> String {
    "A4".to_string()
}

fn default_orientation() -> String {
    "PORTRAIT".to_string()
}

fn default_margin_mm() -> u32 {
    10
}

fn default_copies() -> u32 {
    1
}

impl Default for DocPrintPreset {
    fn default() -> Self {
        Self {
            paper_size: default_paper_size(),
            orientation: default_orientation(),
            margin_top_mm: default_margin_mm(),
            margin_right_mm: default_margin_mm(),
            margin_bottom_mm: default_margin_mm(),
            margin_left_mm: default_margin_mm(),
            default_copies: default_copies(),
            max_print_count: None,
        }
    }
}

/// 操作系统本机已安装打印机条目
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativePrinterInfo {
    pub name: String,
    pub is_default: bool,
    pub status: String,
}

/// 经校验归一化后的本机打印作业参数
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativePrintJobOptions {
    pub printer_name: String,
    pub paper_size: String,
    pub orientation: String,
    pub margin_top_mm: u32,
    pub margin_right_mm: u32,
    pub margin_bottom_mm: u32,
    pub margin_left_mm: u32,
    pub copies: u32,
    pub job_title: String,
}

/// 前端提交本机直打命令入参
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePrintRequest {
    pub record_id: String,
    pub printer_name: String,
    pub paper_size: Option<String>,
    pub orientation: Option<String>,
    pub margin_top_mm: Option<u32>,
    pub margin_right_mm: Option<u32>,
    pub margin_bottom_mm: Option<u32>,
    pub margin_left_mm: Option<u32>,
    pub copies: Option<u32>,
    pub job_title: Option<String>,
}

/// 后端 `POST /admin/ext/document/records/{id}/print-audit` 审计回执（1:1 对齐 `DocPrintAuditVO`）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DocPrintAuditVo {
    #[serde(deserialize_with = "deserialize_string_or_i64")]
    pub record_id: String,
    pub print_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_print_count: Option<u32>,
    #[serde(default)]
    pub already_printed_before: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_printed_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_printed_by: Option<String>,
}

/// 本机直打完整执行结果
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativePrintOutcome {
    pub audit: DocPrintAuditVo,
    pub printer_name: String,
    pub copies: u32,
    pub cached_pdf_path: String,
    pub backend_kind: String,
}

/// 系统默认 PDF 阅读器打开结果（明确不走本机直打队列、不触发打印审计）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OpenInReaderResult {
    pub record_id: String,
    pub local_path: String,
    pub byte_size: u64,
}

/// 本地待治理 PDF 三模上传完成回执
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GovernLocalPdfUploadResult {
    pub upload_token: String,
    pub filename: String,
    pub file_size: u64,
    pub upload_mode: String,
}

/// 页面在打印设备物理坐标上的绘制矩形（像素）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PagePlacementRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GovernUploadPartUrlVo {
    part_number: u32,
    upload_url: String,
    #[serde(default)]
    headers: HashMap<String, String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GovernUploadInitVo {
    upload_token: String,
    upload_mode: String,
    #[serde(deserialize_with = "deserialize_u64_or_string")]
    part_size: u64,
    total_parts: u32,
    #[serde(default)]
    upload_url: Option<String>,
    #[serde(default)]
    upload_headers: HashMap<String, String>,
    #[serde(default)]
    part_urls: Vec<GovernUploadPartUrlVo>,
}

fn deserialize_string_or_i64<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let val = Value::deserialize(deserializer)?;
    match val {
        Value::String(s) => Ok(s),
        Value::Number(n) => Ok(n.to_string()),
        _ => Ok(String::new()),
    }
}

/// 兼容后端 Jackson 将 `long`（如 `partSize`）序列化为 JSON 字符串或数值的反序列化器。
fn deserialize_u64_or_string<'de, D>(deserializer: D) -> Result<u64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let val = Value::deserialize(deserializer)?;
    match val {
        Value::Number(n) => n
            .as_u64()
            .ok_or_else(|| serde::de::Error::custom(format!("非法非负整数字段: {n}"))),
        Value::String(s) => s
            .trim()
            .parse::<u64>()
            .map_err(|err| serde::de::Error::custom(format!("无法解析整数字段 {s:?}: {err}"))),
        other => Err(serde::de::Error::custom(format!(
            "期望非负整数或数字字符串，实际为: {other}"
        ))),
    }
}

// ==================== 最外缘薄 Trait 接缝（OS 打印队列与默认阅读器） ====================

/// 跨平台零外挂本机打印最外缘薄端口（生产按平台分派 CUPS / Windows WinRT+GDI，单测注入内存桩）
pub trait NativePrinterBackend: Send + Sync {
    fn backend_kind(&self) -> &'static str;
    fn list_printers(&self) -> Result<Vec<NativePrinterInfo>, String>;
    fn print_pdf(&self, pdf_path: &Path, options: &NativePrintJobOptions) -> Result<(), String>;
}

/// 系统默认软件打开本地缓存 PDF 的最外缘薄端口
pub trait DocumentOsOpenerPort: Send + Sync {
    fn open_local_path(&self, path: &Path) -> Result<(), String>;
}

struct TauriDocumentOpener {
    app: AppHandle,
}

impl TauriDocumentOpener {
    fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl DocumentOsOpenerPort for TauriDocumentOpener {
    fn open_local_path(&self, path: &Path) -> Result<(), String> {
        self.app
            .opener()
            .open_path(path.to_string_lossy().into_owned(), None::<&str>)
            .map_err(|err| format!("调用系统默认 PDF 阅读器打开失败: {err}"))
    }
}

// ==================== 平台无关纯逻辑：白名单校验、单位换算、布局计算与 CUPS 防注入 ====================

/// 校验文档归档记录主键（仅允许纯数字雪花 ID，杜绝路径穿越）
pub fn validate_record_id(raw_id: &str) -> Result<String, DesktopApiError> {
    let trimmed = raw_id.trim();
    if trimmed.is_empty() || trimmed.len() > 32 || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Err(DesktopApiError::invalid_request(
            "归档记录编号不合法，仅允许数字标识",
        ));
    }
    Ok(trimmed.to_string())
}

/// 校验目标打印机名称防命令注入与非法控制字符（拒绝 `-` 开头选项、空白控制符及 Shell 危险元字符）
pub fn validate_printer_name(raw_name: &str) -> Result<String, DesktopApiError> {
    let trimmed = raw_name.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 128 {
        return Err(DesktopApiError::invalid_request(
            "目标打印机名称不能为空且长度不能超过 128 字符",
        ));
    }
    if trimmed.starts_with('-') {
        return Err(DesktopApiError::invalid_request(
            "目标打印机名称不能以短横线开头，已拦截非法选项注入",
        ));
    }
    for ch in trimmed.chars() {
        if ch.is_control()
            || matches!(
                ch,
                ';' | '|' | '&' | '$' | '`' | '>' | '<' | '\0' | '\r' | '\n'
            )
        {
            return Err(DesktopApiError::invalid_request(
                "目标打印机名称包含非法控制或命令元字符，已拦截",
            ));
        }
    }
    Ok(trimmed.to_string())
}

/// 校验并归一化打印作业预设参数（纸张/方向白名单、边距 `0..=100` mm、份数 `1..=99`）
pub fn normalize_print_job_options(
    req: &NativePrintRequest,
) -> Result<NativePrintJobOptions, DesktopApiError> {
    let printer_name = validate_printer_name(&req.printer_name)?;

    let paper_size = req
        .paper_size
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_uppercase())
        .unwrap_or_else(default_paper_size);
    if !ALLOWED_PAPER_SIZES.contains(&paper_size.as_str()) {
        return Err(DesktopApiError::business(
            CODE_DOC_PRINT_PRESET_INVALID,
            format!("不支持的纸张规格: {paper_size}"),
            None,
        ));
    }

    let orientation = req
        .orientation
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_uppercase())
        .unwrap_or_else(default_orientation);
    if !ALLOWED_ORIENTATIONS.contains(&orientation.as_str()) {
        return Err(DesktopApiError::business(
            CODE_DOC_PRINT_PRESET_INVALID,
            format!("不支持的打印方向: {orientation}"),
            None,
        ));
    }

    let margin_top_mm = validate_margin_mm(req.margin_top_mm.unwrap_or(10), "上边距")?;
    let margin_right_mm = validate_margin_mm(req.margin_right_mm.unwrap_or(10), "右边距")?;
    let margin_bottom_mm = validate_margin_mm(req.margin_bottom_mm.unwrap_or(10), "下边距")?;
    let margin_left_mm = validate_margin_mm(req.margin_left_mm.unwrap_or(10), "左边距")?;

    let copies = req.copies.unwrap_or(1);
    if !(1..=99).contains(&copies) {
        return Err(DesktopApiError::business(
            CODE_DOC_PRINT_PRESET_INVALID,
            "打印份数须位于 1 ~ 99 之间",
            None,
        ));
    }

    let default_job_title = format!("{APP_SHORT_NAME} Document");
    let raw_title = req
        .job_title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&default_job_title);
    let job_title: String = raw_title
        .chars()
        .filter(|ch| !ch.is_control())
        .take(120)
        .collect();

    Ok(NativePrintJobOptions {
        printer_name,
        paper_size,
        orientation,
        margin_top_mm,
        margin_right_mm,
        margin_bottom_mm,
        margin_left_mm,
        copies,
        job_title: if job_title.is_empty() {
            default_job_title
        } else {
            job_title
        },
    })
}

fn validate_margin_mm(val: u32, label: &str) -> Result<u32, DesktopApiError> {
    if val > 100 {
        return Err(DesktopApiError::business(
            CODE_DOC_PRINT_PRESET_INVALID,
            format!("{label}须位于 0 ~ 100 mm 之间"),
            None,
        ));
    }
    Ok(val)
}

/// 毫米转 PostScript 磅值（1 inch = 25.4 mm = 72 pt，四舍五入取整供 CUPS `page-*` 参数使用）
pub fn mm_to_points(mm: u32) -> u32 {
    ((f64::from(mm) * 72.0) / 25.4).round() as u32
}

/// 毫米转目标 DPI 物理像素（供 Windows GDI 边距与缩放布局换算）
pub fn mm_to_pixels(mm: u32, dpi: u32) -> i32 {
    ((f64::from(mm) * f64::from(dpi)) / 25.4).round() as i32
}

/// 返回标准纸张的物理宽高（单位：毫米，纵向基准）
pub fn paper_size_dimensions_mm(paper_size: &str) -> (u32, u32) {
    match paper_size {
        "A5" => (148, 210),
        "LETTER" => (216, 279),
        "THERMAL_80MM" => (80, 297),
        _ => (210, 297),
    }
}

/// 将白名单纸张规格映射为 CUPS 标准 `media` 选项值
pub fn paper_size_to_cups_media(paper_size: &str) -> &'static str {
    match paper_size {
        "A5" => "A5",
        "LETTER" => "Letter",
        "THERMAL_80MM" => "Custom.80x297mm",
        _ => "A4",
    }
}

/// 计算源 PDF 栅格页在打印机可绘制区域内的等比居中目标矩形（扣除毫米边距并校正设备物理偏移）
#[allow(clippy::too_many_arguments)]
pub fn compute_page_placement_rect(
    physical_width: i32,
    physical_height: i32,
    physical_offset_x: i32,
    physical_offset_y: i32,
    dpi_x: u32,
    dpi_y: u32,
    options: &NativePrintJobOptions,
    src_width: u32,
    src_height: u32,
) -> PagePlacementRect {
    let left_px = mm_to_pixels(options.margin_left_mm, dpi_x);
    let right_px = mm_to_pixels(options.margin_right_mm, dpi_x);
    let top_px = mm_to_pixels(options.margin_top_mm, dpi_y);
    let bottom_px = mm_to_pixels(options.margin_bottom_mm, dpi_y);

    let avail_w = (physical_width - left_px - right_px).max(1);
    let avail_h = (physical_height - top_px - bottom_px).max(1);

    let sw = f64::from(src_width.max(1));
    let sh = f64::from(src_height.max(1));
    let scale = (f64::from(avail_w) / sw).min(f64::from(avail_h) / sh);

    let dest_w = (sw * scale).round().max(1.0) as i32;
    let dest_h = (sh * scale).round().max(1.0) as i32;

    let origin_x = (left_px - physical_offset_x).max(0);
    let origin_y = (top_px - physical_offset_y).max(0);

    let x = origin_x + ((avail_w - dest_w) / 2).max(0);
    let y = origin_y + ((avail_h - dest_h) / 2).max(0);

    PagePlacementRect {
        x,
        y,
        width: dest_w,
        height: dest_h,
    }
}

/// 构造 macOS / Linux CUPS `lp` 命令行参数数组（严格参数数组，零 Shell 拼接，末尾 `--` 隔离路径）
pub fn build_cups_lp_args(
    pdf_path: &Path,
    options: &NativePrintJobOptions,
) -> Result<Vec<String>, DesktopApiError> {
    let printer = validate_printer_name(&options.printer_name)?;
    if !ALLOWED_PAPER_SIZES.contains(&options.paper_size.as_str()) {
        return Err(DesktopApiError::business(
            CODE_DOC_PRINT_PRESET_INVALID,
            format!("不支持的纸张规格: {}", options.paper_size),
            None,
        ));
    }
    if !ALLOWED_ORIENTATIONS.contains(&options.orientation.as_str()) {
        return Err(DesktopApiError::business(
            CODE_DOC_PRINT_PRESET_INVALID,
            format!("不支持的打印方向: {}", options.orientation),
            None,
        ));
    }
    if !(1..=99).contains(&options.copies) {
        return Err(DesktopApiError::business(
            CODE_DOC_PRINT_PRESET_INVALID,
            "打印份数须位于 1 ~ 99 之间",
            None,
        ));
    }

    let path_str = pdf_path
        .to_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| DesktopApiError::invalid_request("待打印 PDF 文件路径无效"))?;

    let media = paper_size_to_cups_media(&options.paper_size);
    let orientation_code = if options.orientation == "LANDSCAPE" {
        "4"
    } else {
        "3"
    };

    Ok(vec![
        "-d".to_string(),
        printer,
        "-n".to_string(),
        options.copies.to_string(),
        "-t".to_string(),
        options.job_title.clone(),
        "-o".to_string(),
        format!("media={media}"),
        "-o".to_string(),
        format!("orientation-requested={orientation_code}"),
        "-o".to_string(),
        format!("page-top={}", mm_to_points(options.margin_top_mm)),
        "-o".to_string(),
        format!("page-right={}", mm_to_points(options.margin_right_mm)),
        "-o".to_string(),
        format!("page-bottom={}", mm_to_points(options.margin_bottom_mm)),
        "-o".to_string(),
        format!("page-left={}", mm_to_points(options.margin_left_mm)),
        "--".to_string(),
        path_str.to_string(),
    ])
}

/// 解析 `lpstat -p -d` 输出（兼容常见英文/中文本地化输出）
pub fn parse_lpstat_output(stdout: &str) -> Vec<NativePrinterInfo> {
    let mut default_name: Option<String> = None;
    let mut raw_printers: Vec<(String, String)> = Vec::new();

    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(rest) = trimmed
            .strip_prefix("system default destination:")
            .or_else(|| trimmed.strip_prefix("系统默认目的位置："))
            .or_else(|| trimmed.strip_prefix("系统默认目的位置:"))
        {
            let name = rest.trim();
            if !name.is_empty() {
                default_name = Some(name.to_string());
            }
            continue;
        }

        if let Some(rest) = trimmed
            .strip_prefix("printer ")
            .or_else(|| trimmed.strip_prefix("打印机 "))
        {
            let mut parts = rest.split_whitespace();
            if let Some(name) = parts.next() {
                let lower = rest.to_ascii_lowercase();
                let status = if lower.contains("disabled") || rest.contains("禁用") {
                    "OFFLINE".to_string()
                } else if lower.contains("printing") || rest.contains("正在打印") {
                    "BUSY".to_string()
                } else {
                    "READY".to_string()
                };
                if !raw_printers.iter().any(|(existing, _)| existing == name) {
                    raw_printers.push((name.to_string(), status));
                }
            }
        }
    }

    let mut list: Vec<NativePrinterInfo> = raw_printers
        .into_iter()
        .map(|(name, status)| {
            let is_default = default_name.as_deref() == Some(name.as_str());
            NativePrinterInfo {
                name,
                is_default,
                status,
            }
        })
        .collect();

    list.sort_by(|a, b| b.is_default.cmp(&a.is_default).then(a.name.cmp(&b.name)));
    list
}

// ==================== 跨平台 NativePrinterBackend 薄封装 ====================

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub struct CupsPrinterBackend;

#[cfg(any(target_os = "macos", target_os = "linux"))]
impl NativePrinterBackend for CupsPrinterBackend {
    fn backend_kind(&self) -> &'static str {
        "cups-cli"
    }

    fn list_printers(&self) -> Result<Vec<NativePrinterInfo>, String> {
        let output = std::process::Command::new("lpstat")
            .env("LC_ALL", "C")
            .args(["-p", "-d"])
            .output()
            .map_err(|err| format!("调用系统 CUPS lpstat 枚举打印机失败: {err}"))?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        Ok(parse_lpstat_output(&stdout))
    }

    fn print_pdf(&self, pdf_path: &Path, options: &NativePrintJobOptions) -> Result<(), String> {
        let args = build_cups_lp_args(pdf_path, options).map_err(|err| err.msg)?;
        let output = std::process::Command::new("lp")
            .args(&args)
            .output()
            .map_err(|err| format!("调用系统 CUPS lp 投递打印作业失败: {err}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if stderr.is_empty() {
                format!("CUPS 打印作业投递失败（退出码 {:?}）", output.status.code())
            } else {
                format!("CUPS 打印作业投递失败: {stderr}")
            });
        }
        Ok(())
    }
}

#[cfg(target_os = "windows")]
mod win_printer {
    use std::ffi::OsStr;
    use std::io::Cursor;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;

    use windows::core::{PCWSTR, PWSTR};
    use windows::Data::Pdf::{PdfDocument, PdfPageRenderOptions};
    use windows::Storage::Streams::{DataReader, DataWriter, InMemoryRandomAccessStream};
    use windows::Win32::Graphics::Gdi::{
        CreateDCW, DeleteDC, GetDeviceCaps, StretchDIBits, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
        DEVMODEW, DIB_RGB_COLORS, DMORIENT_LANDSCAPE, DMORIENT_PORTRAIT, DMPAPER_A4, DMPAPER_A5,
        DMPAPER_LETTER, DM_COPIES, DM_IN_BUFFER, DM_ORIENTATION, DM_OUT_BUFFER, DM_PAPERLENGTH,
        DM_PAPERSIZE, DM_PAPERWIDTH, LOGPIXELSX, LOGPIXELSY, PHYSICALHEIGHT, PHYSICALOFFSETX,
        PHYSICALOFFSETY, PHYSICALWIDTH, SRCCOPY,
    };
    use windows::Win32::Graphics::Printing::{
        ClosePrinter, DocumentPropertiesW, EnumPrintersW, GetDefaultPrinterW, OpenPrinterW,
        PRINTER_ENUM_CONNECTIONS, PRINTER_ENUM_LOCAL, PRINTER_HANDLE, PRINTER_INFO_4W,
    };
    use windows::Win32::Storage::Xps::{EndDoc, EndPage, StartDocW, StartPage, DOCINFOW};

    use super::{
        compute_page_placement_rect, paper_size_dimensions_mm, NativePrintJobOptions,
        NativePrinterBackend, NativePrinterInfo,
    };

    pub struct WindowsNativePrinterBackend;

    fn encode_wide_null(s: &str) -> Vec<u16> {
        OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    unsafe fn pwstr_to_string(ptr: PWSTR) -> String {
        if ptr.is_null() {
            return String::new();
        }
        let mut len = 0usize;
        while *ptr.0.add(len) != 0 {
            len += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(ptr.0, len))
    }

    fn query_default_printer_name() -> Option<String> {
        let mut needed: u32 = 0;
        unsafe {
            let _ = GetDefaultPrinterW(None, &mut needed);
            if needed == 0 {
                return None;
            }
            let mut buf = vec![0u16; needed as usize];
            if GetDefaultPrinterW(Some(PWSTR(buf.as_mut_ptr())), &mut needed).as_bool() {
                let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
                let name = String::from_utf16_lossy(&buf[..end]).trim().to_string();
                if !name.is_empty() {
                    return Some(name);
                }
            }
        }
        None
    }

    fn decode_png_to_bgra_top_down(png_bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), String> {
        let mut decoder = png::Decoder::new(Cursor::new(png_bytes));
        decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
        let mut reader = decoder
            .read_info()
            .map_err(|err| format!("解析 WinRT 光栅化 PNG 失败: {err}"))?;
        let mut raw = vec![0u8; reader.output_buffer_size()];
        let info = reader
            .next_frame(&mut raw)
            .map_err(|err| format!("解码 WinRT 光栅化像素帧失败: {err}"))?;
        let pixels = &raw[..info.buffer_size()];
        let pixel_count = (info.width as usize).saturating_mul(info.height as usize);
        let mut bgra = Vec::with_capacity(pixel_count * 4);

        match info.color_type {
            png::ColorType::Rgba => {
                for px in pixels.as_chunks::<4>().0 {
                    // 按白纸背景预乘 Alpha，确保透明区域打印为纯白
                    let a = u16::from(px[3]);
                    let inv = 255 - a;
                    let r = ((u16::from(px[0]) * a + 255 * inv) / 255) as u8;
                    let g = ((u16::from(px[1]) * a + 255 * inv) / 255) as u8;
                    let b = ((u16::from(px[2]) * a + 255 * inv) / 255) as u8;
                    bgra.extend_from_slice(&[b, g, r, 255]);
                }
            }
            png::ColorType::Rgb => {
                for px in pixels.as_chunks::<3>().0 {
                    bgra.extend_from_slice(&[px[2], px[1], px[0], 255]);
                }
            }
            png::ColorType::GrayscaleAlpha => {
                for px in pixels.as_chunks::<2>().0 {
                    let a = u16::from(px[1]);
                    let inv = 255 - a;
                    let v = ((u16::from(px[0]) * a + 255 * inv) / 255) as u8;
                    bgra.extend_from_slice(&[v, v, v, 255]);
                }
            }
            png::ColorType::Grayscale => {
                for &v in pixels {
                    bgra.extend_from_slice(&[v, v, v, 255]);
                }
            }
            other => {
                return Err(format!("不支持的光栅化位图色彩格式: {other:?}"));
            }
        }
        Ok((info.width, info.height, bgra))
    }

    fn rasterize_pdf_pages_via_winrt(
        pdf_bytes: &[u8],
        target_dpi: u32,
    ) -> Result<Vec<(u32, u32, Vec<u8>)>, String> {
        let input_stream = InMemoryRandomAccessStream::new()
            .map_err(|err| format!("创建 WinRT 内存流失败: {err}"))?;
        let input_out = input_stream
            .GetOutputStreamAt(0)
            .map_err(|err| format!("获取 WinRT 写入流失败: {err}"))?;
        let writer = DataWriter::CreateDataWriter(&input_out)
            .map_err(|err| format!("创建 WinRT DataWriter 失败: {err}"))?;
        writer
            .WriteBytes(pdf_bytes)
            .map_err(|err| format!("写入 PDF 字节至内存流失败: {err}"))?;
        writer
            .StoreAsync()
            .map_err(|err| format!("提交 WinRT 内存流写入失败: {err}"))?
            .join()
            .map_err(|err| format!("等待 WinRT 内存流写入失败: {err}"))?;
        let _ = writer.DetachStream();
        input_stream
            .Seek(0)
            .map_err(|err| format!("重置 PDF 内存流游标失败: {err}"))?;

        let pdf_doc = PdfDocument::LoadFromStreamAsync(&input_stream)
            .map_err(|err| format!("WinRT 加载 PDF 文档失败: {err}"))?
            .join()
            .map_err(|err| format!("等待 WinRT 加载 PDF 文档失败: {err}"))?;

        let page_count = pdf_doc
            .PageCount()
            .map_err(|err| format!("读取 PDF 页数失败: {err}"))?;
        if page_count == 0 {
            return Err("待打印 PDF 文档不含任何页面".to_string());
        }

        // 限制光栅化 DPI 在 150 ~ 300 DPI 之间兼顾清晰度与单页内存占用
        let render_dpi = f64::from(target_dpi.clamp(150, 300));
        let mut rendered_pages = Vec::with_capacity(page_count as usize);

        for idx in 0..page_count {
            let page = pdf_doc
                .GetPage(idx)
                .map_err(|err| format!("读取 PDF 第 {} 页失败: {err}", idx + 1))?;
            let size = page
                .Size()
                .map_err(|err| format!("获取 PDF 第 {} 页尺寸失败: {err}", idx + 1))?;

            let dest_w = ((f64::from(size.Width) / 96.0) * render_dpi)
                .round()
                .clamp(64.0, 4960.0) as u32;
            let dest_h = ((f64::from(size.Height) / 96.0) * render_dpi)
                .round()
                .clamp(64.0, 7016.0) as u32;

            let render_opts = PdfPageRenderOptions::new()
                .map_err(|err| format!("初始化 PDF 渲染参数失败: {err}"))?;
            render_opts
                .SetDestinationWidth(dest_w)
                .map_err(|err| format!("设置光栅化宽度失败: {err}"))?;
            render_opts
                .SetDestinationHeight(dest_h)
                .map_err(|err| format!("设置光栅化高度失败: {err}"))?;

            let out_stream = InMemoryRandomAccessStream::new()
                .map_err(|err| format!("创建光栅化输出内存流失败: {err}"))?;
            page.RenderWithOptionsToStreamAsync(&out_stream, &render_opts)
                .map_err(|err| format!("光栅化 PDF 第 {} 页失败: {err}", idx + 1))?
                .join()
                .map_err(|err| format!("等待光栅化 PDF 第 {} 页失败: {err}", idx + 1))?;

            let stream_size = out_stream
                .Size()
                .map_err(|err| format!("读取光栅化图像长度失败: {err}"))?;
            out_stream
                .Seek(0)
                .map_err(|err| format!("重置光栅化输出流游标失败: {err}"))?;

            let out_in = out_stream
                .GetInputStreamAt(0)
                .map_err(|err| format!("获取光栅化读取流失败: {err}"))?;
            let reader = DataReader::CreateDataReader(&out_in)
                .map_err(|err| format!("创建光栅化读取器失败: {err}"))?;
            let count_u32 = u32::try_from(stream_size)
                .map_err(|_| "单页光栅化图像体积超出安全上限".to_string())?;
            reader
                .LoadAsync(count_u32)
                .map_err(|err| format!("读取光栅化字节流失败: {err}"))?
                .join()
                .map_err(|err| format!("等待读取光栅化字节流失败: {err}"))?;
            let mut png_bytes = vec![0u8; count_u32 as usize];
            reader
                .ReadBytes(&mut png_bytes)
                .map_err(|err| format!("拷贝光栅化 PNG 字节失败: {err}"))?;

            let decoded = decode_png_to_bgra_top_down(&png_bytes)?;
            rendered_pages.push(decoded);
        }

        Ok(rendered_pages)
    }

    fn build_configured_devmode(
        printer_wide: &[u16],
        options: &NativePrintJobOptions,
    ) -> Result<Vec<u8>, String> {
        unsafe {
            let mut handle = PRINTER_HANDLE::default();
            OpenPrinterW(PCWSTR(printer_wide.as_ptr()), &mut handle, None)
                .map_err(|err| format!("打开目标打印机句柄失败: {err}"))?;

            let needed =
                DocumentPropertiesW(None, handle, PCWSTR(printer_wide.as_ptr()), None, None, 0);
            if needed <= 0 {
                let _ = ClosePrinter(handle);
                return Err("获取目标打印机 DEVMODEW 缓冲区大小失败".to_string());
            }

            let mut devmode_buf = vec![0u8; needed as usize];
            let dm_ptr = devmode_buf.as_mut_ptr() as *mut DEVMODEW;
            let got = DocumentPropertiesW(
                None,
                handle,
                PCWSTR(printer_wide.as_ptr()),
                Some(dm_ptr),
                None,
                DM_OUT_BUFFER.0,
            );
            if got <= 0 {
                let _ = ClosePrinter(handle);
                return Err("读取目标打印机默认 DEVMODEW 失败".to_string());
            }

            let dm = &mut *dm_ptr;
            dm.dmFields |= DM_ORIENTATION | DM_COPIES;
            dm.Anonymous1.Anonymous1.dmOrientation = if options.orientation == "LANDSCAPE" {
                DMORIENT_LANDSCAPE as i16
            } else {
                DMORIENT_PORTRAIT as i16
            };
            dm.Anonymous1.Anonymous1.dmCopies = options.copies as i16;

            match options.paper_size.as_str() {
                "A4" => {
                    dm.dmFields |= DM_PAPERSIZE;
                    dm.Anonymous1.Anonymous1.dmPaperSize = DMPAPER_A4 as i16;
                }
                "A5" => {
                    dm.dmFields |= DM_PAPERSIZE;
                    dm.Anonymous1.Anonymous1.dmPaperSize = DMPAPER_A5 as i16;
                }
                "LETTER" => {
                    dm.dmFields |= DM_PAPERSIZE;
                    dm.Anonymous1.Anonymous1.dmPaperSize = DMPAPER_LETTER as i16;
                }
                "THERMAL_80MM" => {
                    let (w_mm, h_mm) = paper_size_dimensions_mm("THERMAL_80MM");
                    dm.dmFields |= DM_PAPERWIDTH | DM_PAPERLENGTH;
                    dm.Anonymous1.Anonymous1.dmPaperWidth = (w_mm * 10) as i16;
                    dm.Anonymous1.Anonymous1.dmPaperLength = (h_mm * 10) as i16;
                }
                _ => {}
            }

            let _ = DocumentPropertiesW(
                None,
                handle,
                PCWSTR(printer_wide.as_ptr()),
                Some(dm_ptr),
                Some(dm_ptr as *const DEVMODEW),
                DM_IN_BUFFER.0 | DM_OUT_BUFFER.0,
            );
            let _ = ClosePrinter(handle);
            Ok(devmode_buf)
        }
    }

    impl NativePrinterBackend for WindowsNativePrinterBackend {
        fn backend_kind(&self) -> &'static str {
            "windows-winrt-gdi"
        }

        fn list_printers(&self) -> Result<Vec<NativePrinterInfo>, String> {
            let default_name = query_default_printer_name();
            let flags = PRINTER_ENUM_LOCAL | PRINTER_ENUM_CONNECTIONS;
            let mut needed: u32 = 0;
            let mut returned: u32 = 0;

            unsafe {
                let _ = EnumPrintersW(flags, PCWSTR::null(), 4, None, &mut needed, &mut returned);
                if needed == 0 {
                    return Ok(Vec::new());
                }
                let mut buffer = vec![0u8; needed as usize];
                EnumPrintersW(
                    flags,
                    PCWSTR::null(),
                    4,
                    Some(&mut buffer),
                    &mut needed,
                    &mut returned,
                )
                .map_err(|err| format!("枚举 Windows 本机打印机失败: {err}"))?;

                let entries = std::slice::from_raw_parts(
                    buffer.as_ptr() as *const PRINTER_INFO_4W,
                    returned as usize,
                );
                let mut result = Vec::with_capacity(entries.len());
                for item in entries {
                    let name = pwstr_to_string(item.pPrinterName).trim().to_string();
                    if name.is_empty() {
                        continue;
                    }
                    let is_default = default_name
                        .as_deref()
                        .is_some_and(|def| def.eq_ignore_ascii_case(&name));
                    result.push(NativePrinterInfo {
                        name,
                        is_default,
                        status: "READY".to_string(),
                    });
                }
                result.sort_by(|a, b| b.is_default.cmp(&a.is_default).then(a.name.cmp(&b.name)));
                Ok(result)
            }
        }

        fn print_pdf(
            &self,
            pdf_path: &Path,
            options: &NativePrintJobOptions,
        ) -> Result<(), String> {
            let pdf_bytes =
                std::fs::read(pdf_path).map_err(|err| format!("读取待打印 PDF 文件失败: {err}"))?;
            let printer_wide = encode_wide_null(&options.printer_name);
            let driver_wide = encode_wide_null("WINSPOOL");
            let doc_title_wide = encode_wide_null(&options.job_title);

            let devmode_buf = build_configured_devmode(&printer_wide, options)?;
            let dm_ptr = devmode_buf.as_ptr() as *const DEVMODEW;

            unsafe {
                let hdc = CreateDCW(
                    PCWSTR(driver_wide.as_ptr()),
                    PCWSTR(printer_wide.as_ptr()),
                    PCWSTR::null(),
                    Some(dm_ptr),
                );
                if hdc.is_invalid() {
                    return Err(format!(
                        "无法为目标打印机创建 GDI 设备上下文: {}",
                        options.printer_name
                    ));
                }

                let dpi_x = GetDeviceCaps(Some(hdc), LOGPIXELSX).max(96) as u32;
                let dpi_y = GetDeviceCaps(Some(hdc), LOGPIXELSY).max(96) as u32;
                let phys_w = GetDeviceCaps(Some(hdc), PHYSICALWIDTH).max(1);
                let phys_h = GetDeviceCaps(Some(hdc), PHYSICALHEIGHT).max(1);
                let off_x = GetDeviceCaps(Some(hdc), PHYSICALOFFSETX).max(0);
                let off_y = GetDeviceCaps(Some(hdc), PHYSICALOFFSETY).max(0);

                let pages = match rasterize_pdf_pages_via_winrt(&pdf_bytes, dpi_x.max(dpi_y)) {
                    Ok(p) => p,
                    Err(err) => {
                        let _ = DeleteDC(hdc);
                        return Err(err);
                    }
                };

                let doc_info = DOCINFOW {
                    cbSize: std::mem::size_of::<DOCINFOW>() as i32,
                    lpszDocName: PCWSTR(doc_title_wide.as_ptr()),
                    lpszOutput: PCWSTR::null(),
                    lpszDatatype: PCWSTR::null(),
                    fwType: 0,
                };

                if StartDocW(hdc, &doc_info) <= 0 {
                    let _ = DeleteDC(hdc);
                    return Err(
                        "向 Windows 打印机 Spooler 提交文档作业（StartDocW）失败".to_string()
                    );
                }

                for (src_w, src_h, bgra) in &pages {
                    if StartPage(hdc) <= 0 {
                        let _ = EndDoc(hdc);
                        let _ = DeleteDC(hdc);
                        return Err("向 Windows 打印机启动页面（StartPage）失败".to_string());
                    }

                    let placement = compute_page_placement_rect(
                        phys_w, phys_h, off_x, off_y, dpi_x, dpi_y, options, *src_w, *src_h,
                    );

                    let bmi = BITMAPINFO {
                        bmiHeader: BITMAPINFOHEADER {
                            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                            biWidth: *src_w as i32,
                            // 负高度代表 top-down DIB，与 PNG 解码行序 1:1 对齐
                            biHeight: -(*src_h as i32),
                            biPlanes: 1,
                            biBitCount: 32,
                            biCompression: BI_RGB.0,
                            biSizeImage: 0,
                            biXPelsPerMeter: 0,
                            biYPelsPerMeter: 0,
                            biClrUsed: 0,
                            biClrImportant: 0,
                        },
                        bmiColors: [Default::default()],
                    };

                    let drawn = StretchDIBits(
                        hdc,
                        placement.x,
                        placement.y,
                        placement.width,
                        placement.height,
                        0,
                        0,
                        *src_w as i32,
                        *src_h as i32,
                        Some(bgra.as_ptr() as *const core::ffi::c_void),
                        &bmi,
                        DIB_RGB_COLORS,
                        SRCCOPY,
                    );

                    let _ = EndPage(hdc);
                    if drawn <= 0 {
                        let _ = EndDoc(hdc);
                        let _ = DeleteDC(hdc);
                        return Err(
                            "向 Windows 打印机光栅传输位图（StretchDIBits）失败".to_string()
                        );
                    }
                }

                let _ = EndDoc(hdc);
                let _ = DeleteDC(hdc);
                Ok(())
            }
        }
    }
}

fn default_platform_printer_backend() -> Box<dyn NativePrinterBackend> {
    #[cfg(target_os = "windows")]
    {
        Box::new(win_printer::WindowsNativePrinterBackend)
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        Box::new(CupsPrinterBackend)
    }
}

// ==================== 核心业务流（预览流缓存、前置准入直打、默认阅读器与本地 PDF 三模上传） ====================

fn cached_preview_pdf_path(
    vault_manager: &VaultManager,
    record_id: &str,
) -> Result<PathBuf, DesktopApiError> {
    let temp_dir = vault_manager
        .with_active(|v| Ok(v.temp_dir.clone()))
        .map_err(|err| DesktopApiError::business(400, err, None))?;
    if let Err(err) = fs::create_dir_all(&temp_dir) {
        return Err(DesktopApiError::business(
            500,
            format!("创建隔离库文档缓存目录失败: {err}"),
            None,
        ));
    }
    Ok(temp_dir.join(format!("doc-preview-{record_id}.pdf")))
}

fn is_valid_pdf_bytes(bytes: &[u8]) -> bool {
    bytes.len() >= 5 && &bytes[..5] == b"%PDF-"
}

/// 代理拉取归档记录原始 PDF 二进制流并写入当前隔离库 `temp/` 缓存（复用命中免重复下载）
pub async fn fetch_record_preview_pdf_core(
    gateway: &GatewayRuntime,
    vault_manager: &VaultManager,
    ctx: &GatewayRequestContext,
    raw_record_id: &str,
    force_refresh: bool,
) -> (Result<(Vec<u8>, PathBuf), DesktopApiError>, bool) {
    let record_id = match validate_record_id(raw_record_id) {
        Ok(id) => id,
        Err(err) => return (Err(err), false),
    };
    let cache_path = match cached_preview_pdf_path(vault_manager, &record_id) {
        Ok(p) => p,
        Err(err) => return (Err(err), false),
    };

    if !force_refresh && cache_path.is_file() {
        if let Some(cached_bytes) = fs::read(&cache_path)
            .ok()
            .filter(|bytes| is_valid_pdf_bytes(bytes))
        {
            return (Ok((cached_bytes, cache_path)), false);
        }
    }

    let preview_path = format!("/admin/ext/document/records/{record_id}/preview");
    let (res, unauth) = gateway
        .execute_binary(Method::GET, &preview_path, None, ctx)
        .await;
    if unauth {
        return (Err(res.err().unwrap_or_else(unauthorized_error)), true);
    }
    let bin = match res {
        Ok(b) => b,
        Err(err) => return (Err(err), false),
    };
    if !is_valid_pdf_bytes(&bin.bytes) {
        return (
            Err(DesktopApiError::business(
                400,
                "当前归档产物非 PDF 格式，请前往浏览器下载或使用 PDF 渲染格式",
                None,
            )),
            false,
        );
    }
    if let Err(err) = fs::write(&cache_path, &bin.bytes) {
        return (
            Err(DesktopApiError::business(
                500,
                format!("写入隔离库 PDF 预览缓存失败: {err}"),
                None,
            )),
            false,
        );
    }
    (Ok((bin.bytes, cache_path)), false)
}

/// 前置额度准入 + 零外挂本机原生直打状态机（纯可测核心）：
/// 1. 严格校验记录主键、打印机名与版式预设；
/// 2. 复用或拉取隔离库 `temp/` PDF 缓存；
/// 3. **先调用 `POST /admin/ext/document/records/{id}/print-audit`** 原子校验并扣减额度（`124024` / `124021` 立即硬阻断不出纸）；
/// 4. 准入通过后再投递 `NativePrinterBackend::print_pdf`。
pub async fn execute_native_print_core(
    gateway: &GatewayRuntime,
    vault_manager: &VaultManager,
    printer_backend: &dyn NativePrinterBackend,
    ctx: &GatewayRequestContext,
    req: &NativePrintRequest,
) -> (Result<NativePrintOutcome, DesktopApiError>, bool) {
    let record_id = match validate_record_id(&req.record_id) {
        Ok(id) => id,
        Err(err) => return (Err(err), false),
    };
    let options = match normalize_print_job_options(req) {
        Ok(o) => o,
        Err(err) => return (Err(err), false),
    };

    // 1. 先执行前置打印防重审计准入：遇 124024（超限）或 124021（已清理）直接硬阻断，绝不下载或出纸
    let audit_path = format!("/admin/ext/document/records/{record_id}/print-audit");
    let audit_body = serde_json::json!({
        "copies": options.copies,
        "printerName": options.printer_name,
    });
    let (audit_res, unauth_audit) = gateway
        .execute_json(Method::POST, &audit_path, Some(audit_body), ctx)
        .await;
    if unauth_audit {
        return (
            Err(audit_res.err().unwrap_or_else(unauthorized_error)),
            true,
        );
    }
    let audit_val = match audit_res {
        Ok(v) => v,
        Err(err) => return (Err(err), false),
    };
    let audit: DocPrintAuditVo = match serde_json::from_value(audit_val) {
        Ok(parsed) => parsed,
        Err(err) => {
            return (
                Err(DesktopApiError::business(
                    500,
                    format!("解析打印防重审计回执失败: {err}"),
                    None,
                )),
                false,
            );
        }
    };

    // 2. 准入通过后获取/复用隔离库临时 PDF 文件
    let (pdf_res, unauth_pdf) =
        fetch_record_preview_pdf_core(gateway, vault_manager, ctx, &record_id, false).await;
    if unauth_pdf {
        return (Err(pdf_res.err().unwrap_or_else(unauthorized_error)), true);
    }
    let (_bytes, cache_path) = match pdf_res {
        Ok(pair) => pair,
        Err(err) => return (Err(err), false),
    };

    // 3. 投递操作系统本机原生打印队列
    if let Err(err) = printer_backend.print_pdf(&cache_path, &options) {
        return (Err(DesktopApiError::business(500, err, None)), false);
    }

    (
        Ok(NativePrintOutcome {
            audit,
            printer_name: options.printer_name,
            copies: options.copies,
            cached_pdf_path: cache_path.to_string_lossy().into_owned(),
            backend_kind: printer_backend.backend_kind().to_string(),
        }),
        false,
    )
}

/// 用操作系统默认 PDF 阅读器打开归档记录（辅助能力，明确不走本机直打队列、不触发打印审计）
pub async fn open_record_in_system_reader_core(
    gateway: &GatewayRuntime,
    vault_manager: &VaultManager,
    opener: &dyn DocumentOsOpenerPort,
    ctx: &GatewayRequestContext,
    raw_record_id: &str,
) -> (Result<OpenInReaderResult, DesktopApiError>, bool) {
    let record_id = match validate_record_id(raw_record_id) {
        Ok(id) => id,
        Err(err) => return (Err(err), false),
    };
    let (pdf_res, unauth) =
        fetch_record_preview_pdf_core(gateway, vault_manager, ctx, &record_id, false).await;
    if unauth {
        return (Err(pdf_res.err().unwrap_or_else(unauthorized_error)), true);
    }
    let (bytes, cache_path) = match pdf_res {
        Ok(pair) => pair,
        Err(err) => return (Err(err), false),
    };
    if let Err(err) = opener.open_local_path(&cache_path) {
        return (Err(DesktopApiError::business(500, err, None)), false);
    }
    (
        Ok(OpenInReaderResult {
            record_id,
            local_path: cache_path.to_string_lossy().into_owned(),
            byte_size: bytes.len() as u64,
        }),
        false,
    )
}

/// 本地 PDF 经三模上传会话上传待治理（`SERVER_PROXY` / 零 `satoken-admin` `PRESIGNED_SINGLE` / `PRESIGNED_MULTIPART`）
pub async fn upload_local_pdf_for_govern_core(
    gateway: &GatewayRuntime,
    ctx: &GatewayRequestContext,
    local_path: &Path,
) -> (Result<GovernLocalPdfUploadResult, DesktopApiError>, bool) {
    let meta = match fs::metadata(local_path) {
        Ok(m) if m.is_file() => m,
        Ok(_) => {
            return (
                Err(DesktopApiError::invalid_request(
                    "所选路径不是普通 PDF 文件",
                )),
                false,
            );
        }
        Err(err) => {
            return (
                Err(DesktopApiError::invalid_request(format!(
                    "无法读取本地 PDF 文件: {err}"
                ))),
                false,
            );
        }
    };

    let file_size = meta.len();
    if file_size == 0 || file_size > MAX_GOVERN_PDF_BYTES {
        return (
            Err(DesktopApiError::invalid_request(
                "待治理本地 PDF 体积须大于 0 且不超过 20 MB",
            )),
            false,
        );
    }

    let mut file = match File::open(local_path) {
        Ok(f) => f,
        Err(err) => {
            return (
                Err(DesktopApiError::business(
                    400,
                    format!("打开本地 PDF 文件失败: {err}"),
                    None,
                )),
                false,
            );
        }
    };
    let mut pdf_bytes = Vec::with_capacity(file_size as usize);
    if let Err(err) = file.read_to_end(&mut pdf_bytes) {
        return (
            Err(DesktopApiError::business(
                400,
                format!("读取本地 PDF 文件失败: {err}"),
                None,
            )),
            false,
        );
    }
    if !is_valid_pdf_bytes(&pdf_bytes) {
        return (
            Err(DesktopApiError::invalid_request(
                "所选文件不是合法的 PDF 文档（缺少 %PDF- 文件头）",
            )),
            false,
        );
    }

    let filename = local_path
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("document.pdf")
        .to_string();

    // 1. 初始化大 PDF 治理上传会话
    let init_body = serde_json::json!({
        "filename": filename,
        "fileSize": file_size,
        "contentType": "application/pdf",
    });
    let (init_res, unauth_init) = gateway
        .execute_json(
            Method::POST,
            "/admin/ext/document/govern/upload-init",
            Some(init_body),
            ctx,
        )
        .await;
    if unauth_init {
        return (Err(init_res.err().unwrap_or_else(unauthorized_error)), true);
    }
    let init_val = match init_res {
        Ok(v) => v,
        Err(err) => return (Err(err), false),
    };
    let init_vo: GovernUploadInitVo = match serde_json::from_value(init_val) {
        Ok(parsed) => parsed,
        Err(err) => {
            return (
                Err(DesktopApiError::business(
                    500,
                    format!("解析待治理 PDF 上传会话响应失败: {err}"),
                    None,
                )),
                false,
            );
        }
    };

    let part_size = init_vo.part_size.max(1) as usize;
    let total_parts = init_vo.total_parts.max(1);

    // 2. 按裁决模式上传原始字节（对象存储预签名严格走零令牌隔离客户端）
    match init_vo.upload_mode.as_str() {
        "PRESIGNED_SINGLE" => {
            let url = init_vo.upload_url.as_deref().unwrap_or("").trim();
            if url.is_empty() {
                return (
                    Err(DesktopApiError::business(
                        500,
                        "服务端未返回单文件预签名上传地址",
                        None,
                    )),
                    false,
                );
            }
            if let Err(err) = gateway
                .put_presigned_bytes_with_headers(
                    url,
                    pdf_bytes,
                    Some("application/pdf"),
                    Some(&init_vo.upload_headers),
                )
                .await
            {
                return (Err(err), false);
            }
        }
        "PRESIGNED_MULTIPART" => {
            let mut part_map: HashMap<u32, (String, HashMap<String, String>)> = HashMap::new();
            for p in init_vo.part_urls {
                part_map.insert(p.part_number, (p.upload_url, p.headers));
            }
            for part_num in 1..=total_parts {
                let start = (part_num as usize - 1).saturating_mul(part_size);
                if start >= pdf_bytes.len() {
                    break;
                }
                let end = (start + part_size).min(pdf_bytes.len());
                let chunk = pdf_bytes[start..end].to_vec();
                let Some((url, headers)) = part_map.get(&part_num) else {
                    return (
                        Err(DesktopApiError::business(
                            500,
                            format!("缺少待治理 PDF 分片 #{part_num} 的预签名地址"),
                            None,
                        )),
                        false,
                    );
                };
                if let Err(err) = gateway
                    .put_presigned_bytes_with_headers(url, chunk, None, Some(headers))
                    .await
                {
                    return (Err(err), false);
                }
            }
        }
        _ => {
            for part_num in 1..=total_parts {
                let start = (part_num as usize - 1).saturating_mul(part_size);
                if start >= pdf_bytes.len() {
                    break;
                }
                let end = (start + part_size).min(pdf_bytes.len());
                let chunk = pdf_bytes[start..end].to_vec();
                let proxy_path = format!(
                    "/admin/ext/document/govern/upload-parts/{}/{part_num}",
                    init_vo.upload_token
                );
                let (part_res, unauth_part) =
                    gateway.put_binary_part(&proxy_path, chunk, ctx).await;
                if unauth_part {
                    return (Err(part_res.err().unwrap_or_else(unauthorized_error)), true);
                }
                if let Err(err) = part_res {
                    return (Err(err), false);
                }
            }
        }
    }

    (
        Ok(GovernLocalPdfUploadResult {
            upload_token: init_vo.upload_token,
            filename,
            file_size,
            upload_mode: init_vo.upload_mode,
        }),
        false,
    )
}

fn unauthorized_error() -> DesktopApiError {
    DesktopApiError {
        kind: ApiErrorKind::Unauthorized,
        code: Some(401),
        msg: "登录会话已失效，请重新登录".to_string(),
        trace_id: None,
        http_status: Some(401),
        details: None,
    }
}

// ==================== Tauri Command 出口（严格归入 EXT:DOCUMENT 围栏） ====================

/// 枚举本机已安装物理/虚拟打印机列表（自动标注默认打印机）
#[tauri::command]
pub fn ext_document_list_printers() -> Result<Vec<NativePrinterInfo>, DesktopApiError> {
    let backend = default_platform_printer_backend();
    backend
        .list_printers()
        .map_err(|err| DesktopApiError::business(500, err, None))
}

/// 代理获取归档记录原始 PDF 二进制流并通过 Tauri `ipc::Response` 零 Base64 直传前端 `pdfjs-dist`
#[tauri::command]
pub async fn ext_document_fetch_preview_pdf(
    app: AppHandle,
    shell: State<'_, ShellRuntimeState>,
    gateway: State<'_, Arc<GatewayRuntime>>,
    vault: State<'_, VaultManager>,
    record_id: String,
    force_refresh: Option<bool>,
) -> Result<tauri::ipc::Response, DesktopApiError> {
    let ctx = build_gateway_context(&shell, true, None)?;
    let (res, unauth) = fetch_record_preview_pdf_core(
        &gateway,
        &vault,
        &ctx,
        &record_id,
        force_refresh.unwrap_or(false),
    )
    .await;
    if unauth {
        handle_session_expired(&app, &shell, &vault, &ctx.profile_id);
    }
    let (bytes, _cache_path) = res?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// 执行「前置 `print-audit` 准入扣减 ➔ 零外挂本机原生直打」闭环
#[tauri::command]
pub async fn ext_document_native_print(
    app: AppHandle,
    shell: State<'_, ShellRuntimeState>,
    gateway: State<'_, Arc<GatewayRuntime>>,
    vault: State<'_, VaultManager>,
    request: NativePrintRequest,
) -> Result<NativePrintOutcome, DesktopApiError> {
    let ctx = build_gateway_context(&shell, true, None)?;
    let backend = default_platform_printer_backend();
    let (res, unauth) =
        execute_native_print_core(&gateway, &vault, backend.as_ref(), &ctx, &request).await;
    if unauth {
        handle_session_expired(&app, &shell, &vault, &ctx.profile_id);
    }
    res
}

/// 辅助能力：将归档 PDF 缓存至隔离库 `temp/` 并使用系统默认 PDF 阅读器打开（不走直打队列）
#[tauri::command]
pub async fn ext_document_open_in_reader(
    app: AppHandle,
    shell: State<'_, ShellRuntimeState>,
    gateway: State<'_, Arc<GatewayRuntime>>,
    vault: State<'_, VaultManager>,
    record_id: String,
) -> Result<OpenInReaderResult, DesktopApiError> {
    let ctx = build_gateway_context(&shell, true, None)?;
    let opener = TauriDocumentOpener::new(app.clone());
    let (res, unauth) =
        open_record_in_system_reader_core(&gateway, &vault, &opener, &ctx, &record_id).await;
    if unauth {
        handle_session_expired(&app, &shell, &vault, &ctx.profile_id);
    }
    res
}

/// 上传本地 `<= 20 MB` PDF 至服务端治理上传会话并返回 `uploadToken`
#[tauri::command]
pub async fn ext_document_upload_local_pdf(
    app: AppHandle,
    shell: State<'_, ShellRuntimeState>,
    gateway: State<'_, Arc<GatewayRuntime>>,
    vault: State<'_, VaultManager>,
    local_path: String,
) -> Result<GovernLocalPdfUploadResult, DesktopApiError> {
    let ctx = build_gateway_context(&shell, true, None)?;
    let (res, unauth) =
        upload_local_pdf_for_govern_core(&gateway, &ctx, Path::new(local_path.trim())).await;
    if unauth {
        handle_session_expired(&app, &shell, &vault, &ctx.profile_id);
    }
    res
}

// ==================== Rust 最高接缝离线单元测试（平台无关纯逻辑 + 回环准入状态机） ====================

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    use serde_json::json;
    use tempfile::tempdir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;
    use crate::core::secrets::{CredentialVault, InMemorySecretBackend, KeyringMode};
    use crate::core::vault::VaultScope;

    #[derive(Default)]
    struct MockPrinterBackend {
        printers: Vec<NativePrinterInfo>,
        printed_jobs: Mutex<Vec<(PathBuf, NativePrintJobOptions)>>,
    }

    impl NativePrinterBackend for MockPrinterBackend {
        fn backend_kind(&self) -> &'static str {
            "mock-printer"
        }

        fn list_printers(&self) -> Result<Vec<NativePrinterInfo>, String> {
            Ok(self.printers.clone())
        }

        fn print_pdf(
            &self,
            pdf_path: &Path,
            options: &NativePrintJobOptions,
        ) -> Result<(), String> {
            self.printed_jobs
                .lock()
                .unwrap()
                .push((pdf_path.to_path_buf(), options.clone()));
            Ok(())
        }
    }

    async fn spawn_doc_stub_server<F>(handler: F) -> String
    where
        F: Fn(String, String, String, Vec<u8>) -> (String, Vec<u8>) + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback");
        let addr = listener.local_addr().expect("addr");
        let handler = Arc::new(handler);

        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let h = Arc::clone(&handler);
                tokio::spawn(async move {
                    let mut raw = Vec::new();
                    let mut tmp = [0u8; 8192];
                    let mut header_end: Option<usize> = None;
                    let mut expected_total: Option<usize> = None;

                    loop {
                        let n = socket.read(&mut tmp).await.unwrap_or(0);
                        if n == 0 {
                            break;
                        }
                        raw.extend_from_slice(&tmp[..n]);
                        if header_end.is_none() {
                            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                                header_end = Some(pos);
                                let head_str = String::from_utf8_lossy(&raw[..pos]);
                                let cl = head_str
                                    .lines()
                                    .find_map(|line| {
                                        let (k, v) = line.split_once(':')?;
                                        if k.trim().eq_ignore_ascii_case("content-length") {
                                            v.trim().parse::<usize>().ok()
                                        } else {
                                            None
                                        }
                                    })
                                    .unwrap_or(0);
                                expected_total = Some(pos + 4 + cl);
                            }
                        }
                        if expected_total.is_some_and(|total| raw.len() >= total) {
                            break;
                        }
                    }

                    let Some(h_end) = header_end else {
                        return;
                    };
                    let head_str = String::from_utf8_lossy(&raw[..h_end]).into_owned();
                    let body = raw[h_end + 4..].to_vec();
                    let first_line = head_str.lines().next().unwrap_or("");
                    let mut parts = first_line.split_whitespace();
                    let method = parts.next().unwrap_or("GET").to_string();
                    let path = parts.next().unwrap_or("/").to_string();
                    let (resp_headers, resp_body) = h(method, path, head_str, body);
                    let _ = socket.write_all(resp_headers.as_bytes()).await;
                    let _ = socket.write_all(&resp_body).await;
                    let _ = socket.flush().await;
                });
            }
        });

        format!("http://127.0.0.1:{}", addr.port())
    }

    fn json_resp(val: Value) -> (String, Vec<u8>) {
        let body = val.to_string().into_bytes();
        let headers = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        (headers, body)
    }

    #[test]
    fn print_preset_whitelist_unit_conversion_and_cups_injection_guard() {
        // 1. 单位换算：25.4 mm == 72 pt == 300 px @ 300 DPI
        assert_eq!(mm_to_points(0), 0);
        assert_eq!(mm_to_points(10), 28);
        assert_eq!(mm_to_pixels(25, 300), 295);
        assert_eq!(paper_size_dimensions_mm("THERMAL_80MM"), (80, 297));

        // 2. 合法参数生成安全 CUPS 参数数组（严格参数分离 + `--` 结束选项）
        let valid_req = NativePrintRequest {
            record_id: "10086".into(),
            printer_name: "HP_LaserJet_M404".into(),
            paper_size: Some("THERMAL_80MM".into()),
            orientation: Some("LANDSCAPE".into()),
            margin_top_mm: Some(5),
            margin_right_mm: Some(8),
            margin_bottom_mm: Some(5),
            margin_left_mm: Some(8),
            copies: Some(2),
            job_title: Some("收款凭证#10086".into()),
        };
        let opts = normalize_print_job_options(&valid_req).expect("valid options");
        let args =
            build_cups_lp_args(Path::new("/tmp/doc-preview-10086.pdf"), &opts).expect("cups args");
        assert!(args.windows(2).any(|w| w == ["-d", "HP_LaserJet_M404"]));
        assert!(args.windows(2).any(|w| w == ["-n", "2"]));
        assert!(args
            .windows(2)
            .any(|w| w == ["-o", "media=Custom.80x297mm"]));
        assert!(args
            .windows(2)
            .any(|w| w == ["-o", "orientation-requested=4"]));
        assert!(args.windows(2).any(|w| w == ["-o", "page-top=14"]));
        assert_eq!(
            &args[args.len() - 2..],
            &["--", "/tmp/doc-preview-10086.pdf"]
        );

        // 3. 页面居中缩放布局校验
        let placement = compute_page_placement_rect(2480, 3508, 0, 0, 300, 300, &opts, 1240, 1754);
        assert!(placement.width > 0 && placement.height > 0);
        assert!(placement.x >= mm_to_pixels(8, 300));
        assert!(placement.y >= mm_to_pixels(5, 300));

        // 4. 拒绝非法纸张、非法份数与命令注入打印机名
        let bad_paper = NativePrintRequest {
            paper_size: Some("B99_EVIL".into()),
            ..valid_req.clone()
        };
        assert_eq!(
            normalize_print_job_options(&bad_paper).unwrap_err().code,
            Some(CODE_DOC_PRINT_PRESET_INVALID)
        );
        assert!(validate_printer_name("-o evil=1").is_err());
        assert!(validate_printer_name("HP; rm -rf /").is_err());
        assert!(validate_printer_name("HP\nInject").is_err());

        // 5. lpstat 输出解析（默认机置顶）
        let lpstat = "printer Canon_Office is idle.  enabled since Tue\nprinter HP_LaserJet printing job-12.\nsystem default destination: HP_LaserJet\n";
        let parsed = parse_lpstat_output(lpstat);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].name, "HP_LaserJet");
        assert!(parsed[0].is_default);
        assert_eq!(parsed[0].status, "BUSY");
        assert_eq!(parsed[1].name, "Canon_Office");
        assert!(!parsed[1].is_default);
    }

    #[tokio::test]
    async fn print_audit_gate_blocks_124024_and_124021_before_os_print_and_allows_valid_job() {
        let dir = tempdir().expect("tempdir");
        let vault = VaultManager::new(dir.path().to_path_buf());
        vault
            .activate(VaultScope {
                profile_id: "prod".into(),
                owner_tenant_id: "88".into(),
                user_id: "u1".into(),
            })
            .expect("activate vault");

        let credentials = Arc::new(CredentialVault::with_backend(
            Arc::new(InMemorySecretBackend::new(KeyringMode::OsNative)),
            None,
        ));
        credentials
            .set_session_token("prod", "tok-doc-secret-zero-leak")
            .expect("seed token");
        let gateway = Arc::new(GatewayRuntime::new(Arc::clone(&credentials)));

        let preview_hits = Arc::new(AtomicUsize::new(0));
        let preview_hits_srv = Arc::clone(&preview_hits);
        let presigned_headers_seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let presigned_headers_srv = Arc::clone(&presigned_headers_seen);
        let origin_holder: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
        let origin_srv = Arc::clone(&origin_holder);

        let fake_pdf = b"%PDF-1.7\n1 0 obj <<>> endobj\n%%EOF".to_vec();
        let fake_pdf_srv = fake_pdf.clone();

        let base_url = spawn_doc_stub_server(move |method, path, raw_headers, _body| {
            let origin = origin_srv.lock().unwrap().clone();
            if method == "POST" && path == "/admin/ext/document/records/5001/print-audit" {
                return json_resp(json!({
                    "code": 124024,
                    "msg": "本次打印份数将超出模板设定的最大打印次数上限"
                }));
            }
            if method == "POST" && path == "/admin/ext/document/records/5002/print-audit" {
                return json_resp(json!({
                    "code": 124021,
                    "msg": "该文档产物已过期并被系统清理"
                }));
            }
            if method == "POST" && path == "/admin/ext/document/records/5003/print-audit" {
                return json_resp(json!({
                    "code": 200,
                    "msg": "ok",
                    "data": {
                        "recordId": "5003",
                        "printCount": 2,
                        "maxPrintCount": 5,
                        "alreadyPrintedBefore": true,
                        "lastPrintedAt": "2026-12-30 18:10:00",
                        "lastPrintedBy": "qiaoan"
                    }
                }));
            }
            if method == "GET" && path == "/admin/ext/document/records/5003/preview" {
                preview_hits_srv.fetch_add(1, Ordering::SeqCst);
                let headers = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    fake_pdf_srv.len()
                );
                return (headers, fake_pdf_srv.clone());
            }
            if method == "POST" && path == "/admin/ext/document/govern/upload-init" {
                return json_resp(json!({
                    "code": 200,
                    "msg": "ok",
                    "data": {
                        "uploadToken": "doc-tok-99",
                        "uploadMode": "PRESIGNED_SINGLE",
                        "partSize": 4194304,
                        "totalParts": 1,
                        "uploadUrl": format!("{origin}/oss-doc/put-single"),
                        "uploadHeaders": { "x-oss-meta": "doc", "satoken-admin": "must-strip" }
                    }
                }));
            }
            if method == "PUT" && path == "/oss-doc/put-single" {
                presigned_headers_srv.lock().unwrap().push(raw_headers);
                return (
                    "HTTP/1.1 200 OK\r\nETag: \"doc-etag\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        .to_string(),
                    Vec::new(),
                );
            }
            json_resp(json!({ "code": 404, "msg": "not found" }))
        })
        .await;
        *origin_holder.lock().unwrap() = base_url.clone();

        let ctx = GatewayRequestContext {
            profile_id: "prod".into(),
            api_base_url: base_url,
            device_id: "dt-win-0123456789abcdef0123456789abcdef".into(),
            app_version: "0.1.0".into(),
            accept_language: "zh-CN".into(),
            tenant_id: Some("88".into()),
            user_id: Some("u1".into()),
            attach_auth: true,
        };

        let printer = MockPrinterBackend::default();

        // 1. 124024 超限必须硬阻断，绝对不得调用 NativePrinterBackend::print_pdf
        let req_limit = NativePrintRequest {
            record_id: "5001".into(),
            printer_name: "Office_Printer".into(),
            paper_size: Some("A4".into()),
            orientation: Some("PORTRAIT".into()),
            margin_top_mm: Some(10),
            margin_right_mm: Some(10),
            margin_bottom_mm: Some(10),
            margin_left_mm: Some(10),
            copies: Some(3),
            job_title: None,
        };
        let (res_limit, _) =
            execute_native_print_core(&gateway, &vault, &printer, &ctx, &req_limit).await;
        assert_eq!(
            res_limit.unwrap_err().code,
            Some(CODE_DOC_PRINT_LIMIT_EXCEEDED)
        );
        assert!(printer.printed_jobs.lock().unwrap().is_empty());

        // 2. 124021 产物已清理必须硬阻断，绝对不得调用 NativePrinterBackend::print_pdf
        let req_cleaned = NativePrintRequest {
            record_id: "5002".into(),
            ..req_limit.clone()
        };
        let (res_cleaned, _) =
            execute_native_print_core(&gateway, &vault, &printer, &ctx, &req_cleaned).await;
        assert_eq!(
            res_cleaned.unwrap_err().code,
            Some(CODE_DOC_RECORD_ARTIFACT_CLEANED)
        );
        assert!(printer.printed_jobs.lock().unwrap().is_empty());

        // 3. 首次预览拉取 PDF 写入隔离库 temp/ 缓存，随后本机直打直接复用缓存并投递打印机
        let (prev_res, _) =
            fetch_record_preview_pdf_core(&gateway, &vault, &ctx, "5003", false).await;
        let (bytes, cache_path) = prev_res.expect("preview pdf");
        assert_eq!(bytes, fake_pdf);
        assert!(cache_path.is_file());
        assert_eq!(preview_hits.load(Ordering::SeqCst), 1);

        let req_ok = NativePrintRequest {
            record_id: "5003".into(),
            copies: Some(1),
            ..req_limit
        };
        let (res_ok, _) =
            execute_native_print_core(&gateway, &vault, &printer, &ctx, &req_ok).await;
        let outcome = res_ok.expect("valid print");
        assert_eq!(outcome.audit.print_count, 2);
        assert_eq!(outcome.audit.max_print_count, Some(5));
        assert_eq!(
            preview_hits.load(Ordering::SeqCst),
            1,
            "直打应复用隔离库预览缓存"
        );
        assert_eq!(printer.printed_jobs.lock().unwrap().len(), 1);

        // 4. 本地待治理 PDF 三模预签名直传：严禁携带 satoken-admin
        let local_pdf = dir.path().join("contract.pdf");
        fs::write(&local_pdf, &fake_pdf).unwrap();
        let (up_res, _) = upload_local_pdf_for_govern_core(&gateway, &ctx, &local_pdf).await;
        let uploaded = up_res.expect("govern upload");
        assert_eq!(uploaded.upload_token, "doc-tok-99");
        let hdrs = presigned_headers_seen.lock().unwrap();
        assert_eq!(hdrs.len(), 1);
        assert!(!hdrs[0].to_ascii_lowercase().contains("satoken-admin"));
        assert!(!hdrs[0].contains("tok-doc-secret"));
    }

    #[test]
    fn govern_upload_init_vo_accepts_stringified_long_part_size() {
        let parsed: GovernUploadInitVo = serde_json::from_value(json!({
            "uploadToken": "dt-1",
            "uploadMode": "SERVER_PROXY",
            "partSize": "5242880",
            "totalParts": 2
        }))
        .expect("govern init with string partSize");
        assert_eq!(parsed.part_size, 5_242_880);
    }
}
