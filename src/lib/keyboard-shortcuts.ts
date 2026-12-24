export interface EnterKeyLikeEvent {
  key: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  keyCode?: number;
  nativeEvent?: unknown;
  preventDefault(): void;
}

/**
 * 统一处理输入框回车触发查询/提交，避开中文输入法候选词上屏（isComposing / keyCode 229）及组合键。
 */
export function isPlainEnterKey(event: EnterKeyLikeEvent): boolean {
  if (event.key !== 'Enter') return false;
  if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false;
  const native = (event.nativeEvent ?? {}) as { isComposing?: boolean; keyCode?: number };
  if (native.isComposing || event.keyCode === 229 || native.keyCode === 229) return false;
  return true;
}

export function onEnterKeyDown<E extends EnterKeyLikeEvent = EnterKeyLikeEvent>(action: () => void) {
  return (event: E) => {
    if (!isPlainEnterKey(event)) return;
    event.preventDefault();
    action();
  };
}
