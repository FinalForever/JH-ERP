'use client';

import React from 'react';
import { SearchClearButton } from '@/components/SearchClearButton';

interface AdvancedSearchInputProps {
  value: string;
  onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onClear: () => void;
  /** 无障碍标签，例如「清除商品名称」 */
  clearLabel: string;
  placeholder?: string;
  onKeyDown?: (e: React.KeyboardEvent<HTMLInputElement>) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  maxLength?: number;
  /** 输入框额外样式（高度/字体等），宽度与右侧 pr-7 由本组件统一控制 */
  inputClassName?: string;
  wrapperClassName?: string;
  type?: 'text' | 'number';
  step?: string;
}

/**
 * v2.2.78：高级查询/高级搜索里的可清除输入框。
 * 有内容时在右侧显示与顶部搜索框一致的 × 按钮（SearchClearButton），点击只清除本输入框内容；
 * 输入框统一预留 pr-7，避免文字被 × 遮挡。
 */
export function AdvancedSearchInput({
  value,
  onChange,
  onClear,
  clearLabel,
  placeholder,
  onKeyDown,
  onFocus,
  onBlur,
  maxLength,
  inputClassName = 'h-8',
  wrapperClassName = 'relative flex-1 min-w-0',
  type = 'text',
  step,
}: AdvancedSearchInputProps) {
  return (
    <div className={wrapperClassName}>
      <input
        type={type}
        step={step}
        placeholder={placeholder}
        value={value}
        onChange={onChange}
        onKeyDown={onKeyDown}
        onFocus={onFocus}
        onBlur={onBlur}
        maxLength={maxLength}
        className={`w-full min-w-0 pl-2 pr-7 border border-slate-300 rounded-sm bg-white focus:border-brand-500 focus:outline-hidden ${inputClassName}`}
      />
      <SearchClearButton visible={Boolean(value)} onClear={onClear} label={clearLabel} />
    </div>
  );
}
