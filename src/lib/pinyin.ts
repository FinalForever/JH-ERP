import { pinyin } from 'pinyin-pro';

/**
 * 自动生成中文拼音首字母（用于商品与客户快速拼音检索）
 */
export function toPinyinInitials(text: string): string {
  if (!text) return '';
  try {
    const initials = pinyin(text, {
      pattern: 'first',
      toneType: 'none',
      type: 'string',
      separator: '',
    });
    return initials.toLowerCase().replace(/[^a-z0-9]/g, '');
  } catch {
    return text.toLowerCase().replace(/[^a-z0-9]/g, '');
  }
}
