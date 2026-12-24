const TEXT_SELECTABLE_INPUT_TYPES = new Set([
  '',
  'text',
  'search',
  'email',
  'password',
  'url',
  'tel',
  'number',
  'date',
  'datetime-local',
  'month',
  'week',
  'time',
]);

export function isEditableSelectAllTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    tagName?: string;
    type?: string;
    disabled?: boolean;
    isContentEditable?: boolean;
    closest?: (selector: string) => unknown;
  };
  if (el.disabled) return false;
  if (el.isContentEditable) return true;
  const tag = String(el.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const inputType = String(el.type || 'text').toLowerCase();
    return TEXT_SELECTABLE_INPUT_TYPES.has(inputType);
  }
  if (typeof el.closest === 'function') {
    return Boolean(el.closest('[contenteditable]:not([contenteditable="false"]), [data-allow-select-all="true"]'));
  }
  return false;
}

export function isSelectAllShortcut(event: {
  key?: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}): boolean {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return false;
  return String(event.key || '').toLowerCase() === 'a' || event.code === 'KeyA';
}

export function shouldPreventGlobalSelectAll(
  event: {
    key?: string;
    code?: string;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
    target?: EventTarget | null;
  },
  activeElement?: EventTarget | null,
): boolean {
  if (!isSelectAllShortcut(event)) return false;
  if (isEditableSelectAllTarget(event.target ?? null)) return false;
  if (activeElement && isEditableSelectAllTarget(activeElement)) return false;
  return true;
}
