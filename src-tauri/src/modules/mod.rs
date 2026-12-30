//! 桌面可选扩展 Rust 侧单点装配围栏模块。
//! Spec 13C 纯内核阶段保持零扩展模块；后续 Spec 13D 装配具体业务域原生扩展时仅落入对应 `EXT:<ID>` 围栏内。
//!
//! @author Ateng
//! @since 2026-12-30

// === EXT:DESKTOP:START ===
pub mod ext_desktop;
// === EXT:DESKTOP:END ===
// === EXT:WORKSPACE:START ===
pub mod ext_workspace;
// === EXT:WORKSPACE:END ===
// === EXT:NOTICE:START ===
pub mod ext_notice;
// === EXT:NOTICE:END ===
// === EXT:WORKFLOW:START ===
pub mod ext_workflow;
// === EXT:WORKFLOW:END ===
// === EXT:FILE:START ===
pub mod ext_file;
// === EXT:FILE:END ===
// === EXT:DOCUMENT:START ===
pub mod ext_document;
// === EXT:DOCUMENT:END ===
// === EXT:TASK_CENTER:START ===
pub mod ext_task_center;
// === EXT:TASK_CENTER:END ===
