import type { JSONContent } from '@tiptap/react';

/**
 * 轻量级规范 Markdown ⇄ Tiptap ProseMirror 双向序列化工具。
 *
 * 架构不变量：
 * 1. 隔离库与云端始终以规范 Markdown 纯文本作为唯一真源（`ws_notes.content`），严禁将编辑器私有 HTML/JSON 落库；
 * 2. 双向支持标题（H1~H3）、粗体/斜体/删除线/行内代码、安全外链（仅 `http://` / `https://` / `mailto:`）、
 *    无序列表、有序列表、任务复选列表（`- [ ]` / `- [x]`）、引用块、围栏代码块与分隔线；
 * 3. 解析与输出均纯函数零 DOM 依赖，便于脱离浏览器环境直接单元测试与快速双向保真。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const SAFE_HREF_REGEX = /^(https?:\/\/|mailto:)/i;

function sanitizeHref(raw: string): string | null {
  const trimmed = raw.trim();
  return SAFE_HREF_REGEX.test(trimmed) ? trimmed : null;
}

/** 将行内 Markdown 文本解析为 Tiptap Inline JSON 节点数组 */
function parseInlineMarkdown(text: string): JSONContent[] {
  if (!text) return [];
  const nodes: JSONContent[] = [];
  let cursor = 0;

  // 按顺序匹配行内代码、安全链接、粗体、删除线、斜体
  const tokenRegex =
    /(`[^`]+`)|(\[([^\]]+)\]\(([^)\s]+)\))|(\*\*([^*]+)\*\*)|(~~([^~]+)~~)|(\*([^*]+)\*)/g;

  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > cursor) {
      nodes.push({ type: 'text', text: text.slice(cursor, match.index) });
    }

    if (match[1]) {
      const codeText = match[1].slice(1, -1);
      nodes.push({ type: 'text', text: codeText, marks: [{ type: 'code' }] });
    } else if (match[2] && match[3] && match[4]) {
      const safeHref = sanitizeHref(match[4]);
      if (safeHref) {
        nodes.push({
          type: 'text',
          text: match[3],
          marks: [{ type: 'link', attrs: { href: safeHref } }],
        });
      } else {
        nodes.push({ type: 'text', text: match[3] });
      }
    } else if (match[5] && match[6]) {
      nodes.push({ type: 'text', text: match[6], marks: [{ type: 'bold' }] });
    } else if (match[7] && match[8]) {
      nodes.push({ type: 'text', text: match[8], marks: [{ type: 'strike' }] });
    } else if (match[9] && match[10]) {
      nodes.push({ type: 'text', text: match[10], marks: [{ type: 'italic' }] });
    }

    cursor = match.index + match[0].length;
  }

  if (cursor < text.length) {
    nodes.push({ type: 'text', text: text.slice(cursor) });
  }

  return nodes;
}

/** 将规范 Markdown 文本解析为 Tiptap `doc` JSON 文档 */
export function markdownToTiptapDoc(markdown: string): JSONContent {
  const normalized = markdown.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const content: JSONContent[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // 1. 围栏代码块 ```lang
    if (trimmed.startsWith('```')) {
      const language = trimmed.slice(3).trim() || null;
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith('```')) {
        codeLines.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) i += 1;
      const codeText = codeLines.join('\n');
      content.push({
        type: 'codeBlock',
        attrs: { language },
        content: codeText ? [{ type: 'text', text: codeText }] : [],
      });
      continue;
    }

    // 2. 分隔线 --- / ***
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      content.push({ type: 'horizontalRule' });
      i += 1;
      continue;
    }

    // 3. 标题 # ~ ###
    const headingMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch && headingMatch[1] && headingMatch[2]) {
      content.push({
        type: 'heading',
        attrs: { level: headingMatch[1].length },
        content: parseInlineMarkdown(headingMatch[2].trim()),
      });
      i += 1;
      continue;
    }

    // 4. 任务列表 - [ ] / - [x]
    if (/^-\s+\[([ xX])\]\s+/.test(trimmed)) {
      const items: JSONContent[] = [];
      while (i < lines.length) {
        const taskMatch = (lines[i] ?? '').trim().match(/^-\s+\[([ xX])\]\s+(.*)$/);
        if (!taskMatch) break;
        const checked = (taskMatch[1] ?? '').toLowerCase() === 'x';
        const body = taskMatch[2] ?? '';
        items.push({
          type: 'taskItem',
          attrs: { checked },
          content: [{ type: 'paragraph', content: parseInlineMarkdown(body) }],
        });
        i += 1;
      }
      content.push({ type: 'taskList', content: items });
      continue;
    }

    // 5. 无序列表 - item / * item
    if (/^[-*]\s+/.test(trimmed)) {
      const items: JSONContent[] = [];
      while (i < lines.length) {
        const itemMatch = (lines[i] ?? '').trim().match(/^[-*]\s+(.*)$/);
        if (!itemMatch || /^-\s+\[([ xX])\]\s+/.test((lines[i] ?? '').trim())) break;
        items.push({
          type: 'listItem',
          content: [{ type: 'paragraph', content: parseInlineMarkdown(itemMatch[1] ?? '') }],
        });
        i += 1;
      }
      content.push({ type: 'bulletList', content: items });
      continue;
    }

    // 6. 有序列表 1. item
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: JSONContent[] = [];
      while (i < lines.length) {
        const ordMatch = (lines[i] ?? '').trim().match(/^\d+\.\s+(.*)$/);
        if (!ordMatch) break;
        items.push({
          type: 'listItem',
          content: [{ type: 'paragraph', content: parseInlineMarkdown(ordMatch[1] ?? '') }],
        });
        i += 1;
      }
      content.push({ type: 'orderedList', content: items });
      continue;
    }

    // 7. 引用块 > text
    if (trimmed.startsWith('>')) {
      const quoteParagraphs: JSONContent[] = [];
      while (i < lines.length && (lines[i] ?? '').trim().startsWith('>')) {
        const qLine = (lines[i] ?? '').trim().replace(/^>\s?/, '');
        quoteParagraphs.push({
          type: 'paragraph',
          content: qLine ? parseInlineMarkdown(qLine) : [],
        });
        i += 1;
      }
      content.push({ type: 'blockquote', content: quoteParagraphs });
      continue;
    }

    // 8. 常规段落（合并连续非空普通行）
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i] ?? '';
      const curTrim = cur.trim();
      if (
        !curTrim ||
        curTrim.startsWith('```') ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(curTrim) ||
        /^#{1,3}\s+/.test(cur) ||
        /^[-*]\s+/.test(curTrim) ||
        /^\d+\.\s+/.test(curTrim) ||
        curTrim.startsWith('>')
      ) {
        break;
      }
      paraLines.push(cur);
      i += 1;
    }
    const joined = paraLines.join('\n');
    content.push({
      type: 'paragraph',
      content: parseInlineMarkdown(joined),
    });
  }

  return {
    type: 'doc',
    content: content.length > 0 ? content : [{ type: 'paragraph' }],
  };
}

/** 将行内 Tiptap 节点序列化回规范 Markdown 行内语法 */
function serializeInlineNodes(nodes?: JSONContent[]): string {
  if (!nodes || nodes.length === 0) return '';
  return nodes
    .map((node) => {
      if (node.type === 'hardBreak') return '\n';
      if (node.type !== 'text' || typeof node.text !== 'string') {
        return serializeInlineNodes(node.content);
      }
      let out = node.text;
      const marks = node.marks ?? [];
      for (const mark of marks) {
        if (mark.type === 'code') {
          out = `\`${out}\``;
        } else if (mark.type === 'bold') {
          out = `**${out}**`;
        } else if (mark.type === 'italic') {
          out = `*${out}*`;
        } else if (mark.type === 'strike') {
          out = `~~${out}~~`;
        } else if (mark.type === 'link') {
          const href = typeof mark.attrs?.href === 'string' ? sanitizeHref(mark.attrs.href) : null;
          if (href) {
            out = `[${out}](${href})`;
          }
        }
      }
      return out;
    })
    .join('');
}

function serializeBlockNode(node: JSONContent): string {
  switch (node.type) {
    case 'paragraph':
      return serializeInlineNodes(node.content);
    case 'heading': {
      const level = Math.max(1, Math.min(3, Number(node.attrs?.level ?? 1)));
      return `${'#'.repeat(level)} ${serializeInlineNodes(node.content)}`;
    }
    case 'codeBlock': {
      const lang = typeof node.attrs?.language === 'string' ? node.attrs.language : '';
      const rawText = (node.content ?? []).map((c) => c.text ?? '').join('');
      return `\`\`\`${lang}\n${rawText}\n\`\`\``;
    }
    case 'horizontalRule':
      return '---';
    case 'blockquote': {
      const lines = (node.content ?? [])
        .map((child) => serializeBlockNode(child))
        .join('\n')
        .split('\n');
      return lines.map((l) => `> ${l}`).join('\n');
    }
    case 'bulletList':
      return (node.content ?? [])
        .map((item) => {
          const text = (item.content ?? []).map((c) => serializeBlockNode(c)).join('\n');
          return `- ${text}`;
        })
        .join('\n');
    case 'orderedList':
      return (node.content ?? [])
        .map((item, idx) => {
          const text = (item.content ?? []).map((c) => serializeBlockNode(c)).join('\n');
          return `${idx + 1}. ${text}`;
        })
        .join('\n');
    case 'taskList':
      return (node.content ?? [])
        .map((item) => {
          const checked = Boolean(item.attrs?.checked);
          const text = (item.content ?? []).map((c) => serializeBlockNode(c)).join('\n');
          return `- [${checked ? 'x' : ' '}] ${text}`;
        })
        .join('\n');
    default:
      return serializeInlineNodes(node.content);
  }
}

/** 将 Tiptap `doc` JSON 序列化回规范 Markdown 纯文本 */
export function tiptapDocToMarkdown(doc: JSONContent): string {
  const blocks = (doc.content ?? []).map((node) => serializeBlockNode(node));
  return blocks.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
}
