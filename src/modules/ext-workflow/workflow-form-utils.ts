import type { BackendFieldPermission, WorkflowAttachmentItemVO } from '@/bridge';

/**
 * 审批工作流规范表单 Schema（`{ widgets }`）解析、节点字段权限裁决、标准控件必填校验与增量提取纯引擎。
 *
 * 设计边界：
 * - 完整支持只读查看全部字段（含明细子表与受控附件一键本机直开）；
 * - 完整支持节点可写/必填的标准单值控件（单行文本、多行文本、数字、日期、日期区间、时间、下拉、字典下拉、单选、多选、开关）；
 * - 若当前审批节点将 `subform`（明细子表）、`file-upload`（附件上传）或人员/部门选择器设为可写/必填，
 *   标记 `hasComplexEditableFields = true`，引导审批人经安全链接一键直达配套 Web 后台完成编辑。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface WorkflowFormOption {
  label: string;
  value: string;
}

export interface ParsedWorkflowField {
  key: string;
  type: string;
  label: string;
  placeholder?: string;
  permission: BackendFieldPermission;
  options: WorkflowFormOption[];
  multiple: boolean;
  min?: number;
  max?: number;
  step?: number;
  children: ParsedWorkflowField[];
}

const STANDARD_WRITABLE_TYPES = new Set([
  'input',
  'textarea',
  'input-number',
  'select',
  'dict-select',
  'radio',
  'checkbox',
  'switch',
  'date-picker',
  'date-range',
  'time-picker',
]);

const COMPLEX_WRITABLE_TYPES = new Set(['subform', 'file-upload', 'user-picker', 'dept-picker']);

function isRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function normalizeWidgetType(rawType: unknown): string {
  const lower = String(rawType ?? '')
    .trim()
    .toLowerCase();
  if (lower === 'el-input' || lower === 'text') return 'input';
  if (lower === 'el-textarea') return 'textarea';
  if (lower === 'el-input-number' || lower === 'number') return 'input-number';
  if (lower === 'el-select') return 'select';
  if (lower === 'el-radio' || lower === 'radio-group') return 'radio';
  if (lower === 'el-checkbox' || lower === 'checkbox-group' || lower === 'el-checkbox-group') {
    return 'checkbox';
  }
  if (lower === 'el-switch') return 'switch';
  if (lower === 'el-date-picker' || lower === 'date') return 'date-picker';
  if (lower === 'el-date-range') return 'date-range';
  if (lower === 'el-time-picker' || lower === 'time') return 'time-picker';
  return lower || 'input';
}

function normalizePermission(
  rawPerm: unknown,
  defaultEditable: boolean,
): BackendFieldPermission {
  const upper = String(rawPerm ?? '')
    .trim()
    .toUpperCase();
  if (upper === 'HIDDEN' || upper === 'READONLY' || upper === 'EDITABLE' || upper === 'REQUIRED') {
    return upper;
  }
  return defaultEditable ? 'EDITABLE' : 'READONLY';
}

function extractOptions(widget: Record<string, unknown>): WorkflowFormOption[] {
  const props = isRecord(widget.props) ? widget.props : {};
  const rawOptions = Array.isArray(props.options)
    ? props.options
    : Array.isArray(widget.options)
      ? widget.options
      : [];
  const out: WorkflowFormOption[] = [];
  for (const opt of rawOptions) {
    if (typeof opt === 'string' || typeof opt === 'number') {
      out.push({ label: String(opt), value: String(opt) });
    } else if (isRecord(opt)) {
      const value = opt.value !== undefined ? String(opt.value) : String(opt.label ?? '');
      const label = opt.label !== undefined ? String(opt.label) : value;
      if (value) out.push({ label, value });
    }
  }
  return out;
}

function readOptionalNumber(val: unknown): number | undefined {
  if (val === null || val === undefined || val === '') return undefined;
  const num = Number(val);
  return Number.isFinite(num) ? num : undefined;
}

/**
 * 解析规范表单 Schema 与当前节点字段权限映射（自动剥离 `HIDDEN` 字段）。
 */
export function parseWorkflowFormFields(
  rawSchema: Record<string, unknown> | null | undefined,
  fieldPermissions: Record<string, string> | null | undefined,
  editableContext: boolean,
): { fields: ParsedWorkflowField[]; hasComplexEditableFields: boolean } {
  const rawList = Array.isArray(rawSchema?.widgets)
    ? rawSchema.widgets
    : Array.isArray(rawSchema?.widgetList)
      ? rawSchema.widgetList
      : [];

  const fields: ParsedWorkflowField[] = [];
  let hasComplexEditableFields = false;

  function walk(nodes: unknown[]): void {
    for (const rawNode of nodes) {
      if (!isRecord(rawNode)) continue;
      const type = normalizeWidgetType(rawNode.type);
      const childrenRaw = Array.isArray(rawNode.children) ? rawNode.children : [];

      // 布局容器（grid / card）直接展平子字段
      if (type === 'grid' || type === 'card') {
        walk(childrenRaw);
        continue;
      }

      const key = String(rawNode.modelKey ?? rawNode.field ?? rawNode.id ?? '').trim();
      if (!key) continue;

      const perm = normalizePermission(fieldPermissions?.[key], false);
      if (perm === 'HIDDEN') {
        continue;
      }

      const effectivePerm: BackendFieldPermission = editableContext ? perm : 'READONLY';
      const props = isRecord(rawNode.props) ? rawNode.props : {};
      const label = String(rawNode.label ?? key).trim() || key;

      const parsedChildren: ParsedWorkflowField[] = [];
      if (type === 'subform') {
        for (const childRaw of childrenRaw) {
          if (!isRecord(childRaw)) continue;
          const childKey = String(childRaw.modelKey ?? childRaw.field ?? childRaw.id ?? '').trim();
          if (!childKey) continue;
          const childPerm = normalizePermission(fieldPermissions?.[`${key}.${childKey}`], false);
          if (childPerm === 'HIDDEN') continue;
          parsedChildren.push({
            key: childKey,
            type: normalizeWidgetType(childRaw.type),
            label: String(childRaw.label ?? childKey).trim() || childKey,
            placeholder:
              typeof childRaw.placeholder === 'string' ? childRaw.placeholder : undefined,
            permission: editableContext ? childPerm : 'READONLY',
            options: extractOptions(childRaw),
            multiple: Boolean(isRecord(childRaw.props) && childRaw.props.multiple),
            children: [],
          });
        }
      }

      if (
        editableContext &&
        (effectivePerm === 'EDITABLE' || effectivePerm === 'REQUIRED') &&
        COMPLEX_WRITABLE_TYPES.has(type)
      ) {
        hasComplexEditableFields = true;
      }

      fields.push({
        key,
        type,
        label,
        placeholder:
          typeof rawNode.placeholder === 'string'
            ? rawNode.placeholder
            : typeof props.placeholder === 'string'
              ? props.placeholder
              : undefined,
        permission: effectivePerm,
        options: extractOptions(rawNode),
        multiple: Boolean(props.multiple || type === 'checkbox'),
        min: readOptionalNumber(props.min),
        max: readOptionalNumber(props.max),
        step: readOptionalNumber(props.step),
        children: parsedChildren,
      });
    }
  }

  walk(rawList);
  return { fields, hasComplexEditableFields };
}

export function isStandardWritableField(field: ParsedWorkflowField): boolean {
  return (
    (field.permission === 'EDITABLE' || field.permission === 'REQUIRED') &&
    STANDARD_WRITABLE_TYPES.has(field.type)
  );
}

/**
 * 校验当前节点全部标准必填字段，返回字段级错误提示映射（空对象代表校验通过）。
 */
export function validateRequiredWorkflowFields(
  fields: readonly ParsedWorkflowField[],
  values: Readonly<Record<string, unknown>>,
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const field of fields) {
    if (field.permission !== 'REQUIRED') continue;
    if (!STANDARD_WRITABLE_TYPES.has(field.type)) continue;

    const val = values[field.key];
    if (field.type === 'switch') {
      continue;
    }
    if (field.type === 'input-number') {
      if (val === null || val === undefined || val === '' || Number.isNaN(Number(val))) {
        errors[field.key] = `请填写「${field.label}」`;
      }
      continue;
    }
    if (field.type === 'checkbox' || field.type === 'date-range' || field.multiple) {
      const list = Array.isArray(val) ? val.filter((v) => String(v ?? '').trim().length > 0) : [];
      if (list.length === 0) {
        errors[field.key] = `请选择「${field.label}」`;
      }
      continue;
    }
    if (val === null || val === undefined || String(val).trim() === '') {
      errors[field.key] = `请填写「${field.label}」`;
    }
  }
  return errors;
}

/**
 * 仅提取当前节点可写/必填标准字段的数据，避免向后端误提交只读或隐藏字段。
 */
export function collectWritableWorkflowFormData(
  fields: readonly ParsedWorkflowField[],
  values: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (!isStandardWritableField(field)) continue;
    if (values[field.key] !== undefined) {
      out[field.key] = values[field.key];
    }
  }
  return out;
}

/**
 * 从表单字段值安全提取标准附件对象列表（兼容对象数组与单对象）。
 */
export function extractAttachmentItems(rawValue: unknown): WorkflowAttachmentItemVO[] {
  const list = Array.isArray(rawValue) ? rawValue : rawValue ? [rawValue] : [];
  const out: WorkflowAttachmentItemVO[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const rawId = item.fileId ?? item.id;
    const fileId = rawId != null ? String(rawId).trim() : '';
    const fileName = String(item.fileName ?? item.name ?? '').trim() || `附件-${fileId}`;
    if (!fileId) continue;
    out.push({
      fileId,
      fileName,
      fileSize: readOptionalNumber(item.fileSize),
      contentType: typeof item.contentType === 'string' ? item.contentType : undefined,
    });
  }
  return out;
}

/**
 * 格式化只读表单值用于展示。
 */
export function formatReadonlyFieldValue(
  field: ParsedWorkflowField,
  value: unknown,
): string {
  if (value === null || value === undefined || value === '') {
    return '—';
  }
  if (field.type === 'switch') {
    return value ? '是' : '否';
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '—';
    if (field.type === 'date-range') {
      return value.map((v) => String(v ?? '')).join(' 至 ');
    }
    return value
      .map((item) => {
        if (isRecord(item)) {
          return String(item.label ?? item.nickname ?? item.deptName ?? item.fileName ?? item.id ?? '');
        }
        const matched = field.options.find((opt) => opt.value === String(item));
        return matched ? matched.label : String(item);
      })
      .filter(Boolean)
      .join('、');
  }
  if (isRecord(value)) {
    return String(value.label ?? value.nickname ?? value.deptName ?? value.name ?? JSON.stringify(value));
  }
  const matched = field.options.find((opt) => opt.value === String(value));
  return matched ? matched.label : String(value);
}

/**
 * 格式化附件字节大小为易读文本。
 */
export function formatAttachmentSize(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
