/**
 * v1.51：应用内弹窗（替代浏览器原生 alert / confirm / prompt）。
 * 任何客户端代码都可以直接调用；<AppDialogHost /> 挂载在根布局里负责渲染。
 * 未挂载（极端情况，如脚本早于界面加载）时退回浏览器原生弹窗，保证提示不丢。
 */
export type AppDialogKind = 'alert' | 'confirm' | 'prompt';

export interface AppDialogOptions {
  title?: string;
  /** 确认按钮文字 */
  okText?: string;
  cancelText?: string;
  /** 危险操作（删除、作废等）：确认按钮显示为红色。不传时按文字内容自动判断 */
  danger?: boolean;
  /** prompt 输入框占位文字 */
  placeholder?: string;
  /** prompt 输入类型，如 number */
  inputType?: 'text' | 'number';
}

export interface AppDialogRequest extends AppDialogOptions {
  id: number;
  kind: AppDialogKind;
  message: string;
  defaultValue?: string;
  resolve: (value: boolean | string | null) => void;
}

type Listener = (request: AppDialogRequest) => void;

let listener: Listener | null = null;
let seq = 0;
const DANGER_WORDS = /删除|作废|清空|重置|解绑|放弃|初始化|撤销|注销|停用/;

export function registerAppDialogHost(next: Listener | null) {
  listener = next;
}

function open(kind: AppDialogKind, message: string, options: AppDialogOptions = {}, defaultValue?: string) {
  const text = String(message ?? '');
  return new Promise<boolean | string | null>((resolve) => {
    if (!listener || typeof window === 'undefined') {
      if (typeof window === 'undefined') return resolve(kind === 'confirm' ? false : null);
      if (kind === 'alert') { window.alert(text); return resolve(true); }
      if (kind === 'confirm') return resolve(window.confirm(text));
      return resolve(window.prompt(text, defaultValue));
    }
    listener({
      id: ++seq,
      kind,
      message: text,
      defaultValue,
      ...options,
      danger: options.danger ?? (kind === 'confirm' && DANGER_WORDS.test(text)),
      resolve,
    });
  });
}

/** 提示（不阻塞后续代码；需要等用户点「知道了」再继续时 await 它） */
export function appAlert(message: string, options?: AppDialogOptions): Promise<void> {
  return open('alert', message, options).then(() => undefined);
}

/** 确认：用户点确定返回 true，取消 / Esc / 点遮罩返回 false */
export function appConfirm(message: string, options?: AppDialogOptions): Promise<boolean> {
  return open('confirm', message, options).then((value) => value === true);
}

/** 输入：返回输入内容；取消返回 null */
export function appPrompt(message: string, defaultValue = '', options?: AppDialogOptions): Promise<string | null> {
  return open('prompt', message, options, defaultValue).then((value) => (typeof value === 'string' ? value : null));
}
