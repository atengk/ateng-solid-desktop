//! 敏感内容写入系统剪贴板的一次性豁免哈希注册表。
//!
//! 当 MFA 强制首绑完成、用户点击「一键复制 8 组恢复码」时，通过 `clipboard_write_sensitive`
//! 写入系统剪贴板并在本注册表登记 SHA-256 哈希；后台剪贴板监控线程命中该哈希时自动消费豁免、
//! 绝不将敏感恢复码落入本地剪贴板历史库。
//!
//! @author Ateng
//! @since 2026-12-30

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};

const EXEMPTION_TTL: Duration = Duration::from_secs(60);

/// 进程级敏感剪贴板豁免登记表
#[derive(Default)]
pub struct SensitiveClipboardExemption {
    hashes: Mutex<HashMap<String, Instant>>,
}

impl SensitiveClipboardExemption {
    /// 计算明文内容的 SHA-256 十六进制摘要
    pub fn digest_text(text: &str) -> String {
        Self::digest_bytes(text.as_bytes())
    }

    /// 计算任意字节切片（文本或 PNG 图像）的 SHA-256 十六进制摘要
    pub fn digest_bytes(bytes: &[u8]) -> String {
        let mut hasher = Sha256::new();
        hasher.update(bytes);
        hex::encode(hasher.finalize())
    }

    /// 登记一次敏感剪贴板文本豁免（返回登记的 SHA-256 摘要，不含原文）
    pub fn register_text(&self, text: &str) -> String {
        let hash = Self::digest_text(text);
        self.register_hash(&hash);
        hash
    }

    /// 登记指定内容哈希的一次性采集豁免（供历史回写文本/图片与敏感文本复用）
    pub fn register_hash(&self, content_hash: &str) {
        let now = Instant::now();
        let mut guard = self
            .hashes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.retain(|_, expires_at| *expires_at > now);
        guard.insert(content_hash.to_string(), now + EXEMPTION_TTL);
    }

    /// 供剪贴板监控线程判定内容是否命中敏感豁免（命中即一次性消费移除）
    pub fn consume_if_exempt(&self, content_hash: &str) -> bool {
        let now = Instant::now();
        let mut guard = self
            .hashes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.retain(|_, expires_at| *expires_at > now);
        guard.remove(content_hash).is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sensitive_exemption_registers_and_consumes_once() {
        let registry = SensitiveClipboardExemption::default();
        let hash = registry.register_text("ABCD-1234\nEFGH-5678");
        assert!(!hash.is_empty());
        assert!(registry.consume_if_exempt(&hash));
        assert!(!registry.consume_if_exempt(&hash));
        assert!(!registry.consume_if_exempt("non-existent-hash"));
    }
}
