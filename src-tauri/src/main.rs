//! Ateng Solid Desktop 原生二进制入口。
//! 在 Windows Release 构型下隐藏控制台窗口，由库入口 `ateng_solid_desktop_lib::run` 启动主壳。
//!
//! @author Ateng
//! @since 2026-12-30

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    ateng_solid_desktop_lib::run();
}
