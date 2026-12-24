'use client';

import React from 'react';
import { X } from 'lucide-react';

interface SearchClearButtonProps {
  visible: boolean;
  onClear: () => void;
  className?: string;
}

export function SearchClearButton({ visible, onClear, className = '' }: SearchClearButtonProps) {
  if (!visible) return null;
  return (
    <button
      type="button"
      onClick={onClear}
      aria-label="清空搜索"
      title="清空搜索"
      className={`jh-search-clear-btn absolute right-0.5 top-1/2 -translate-y-1/2 w-7 h-7 flex items-center justify-center rounded-full text-white transition-colors ${className}`}
    >
      <span className="w-4 h-4 rounded-full bg-slate-300 hover:bg-slate-400 flex items-center justify-center transition-colors">
        <X className="w-2.5 h-2.5 stroke-[2.5]" />
      </span>
    </button>
  );
}
