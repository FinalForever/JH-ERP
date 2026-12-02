'use client';

import { useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

interface PaginationBarProps {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  onPageChange: (nextPage: number) => void;
  onPageSizeChange: (nextSize: number) => void;
}

export function PaginationBar({
  page,
  pageSize,
  total,
  totalPages,
  onPageChange,
  onPageSizeChange,
}: PaginationBarProps) {
  const [jumpInput, setJumpInput] = useState('');

  function handleJump(e: React.FormEvent) {
    e.preventDefault();
    const target = parseInt(jumpInput, 10);
    if (Number.isFinite(target) && target >= 1 && target <= totalPages) {
      onPageChange(target);
      setJumpInput('');
    }
  }

  const start = Math.max(1, page - 2);
  const end = Math.min(totalPages, start + 4);
  const pages: number[] = [];
  for (let i = start; i <= end; i++) pages.push(i);

  return (
    <div className="flex flex-wrap items-center justify-between gap-1.5 py-2.5 px-2 sm:px-3 text-xs text-slate-600 bg-white border-t border-slate-200">
      <span className="mr-auto whitespace-nowrap">共 {total} 条</span>

      <button
        type="button"
        disabled={page <= 1}
        onClick={() => onPageChange(page - 1)}
        aria-label="上一页"
        className="inline-flex h-11 w-11 items-center justify-center rounded-sm border border-slate-200 hover:border-brand-500 disabled:opacity-40 sm:h-8 sm:w-8"
      >
        <ChevronLeft className="w-3.5 h-3.5" />
      </button>

      {pages.map((p) => (
        <button
          key={p}
          type="button"
          onClick={() => onPageChange(p)}
          aria-current={p === page ? 'page' : undefined}
          className={`min-w-11 h-11 px-1.5 rounded-sm border text-xs sm:min-w-8 sm:h-8 ${p !== page ? 'hidden sm:inline-flex' : 'inline-flex'} ${
            p === page
              ? 'border-brand-500 text-brand-600 bg-brand-50 font-semibold'
              : 'border-slate-200 hover:border-brand-500'
          } items-center justify-center`}
        >
          {p}
        </button>
      ))}

      <button
        type="button"
        disabled={page >= totalPages}
        onClick={() => onPageChange(page + 1)}
        aria-label="下一页"
        className="inline-flex h-11 w-11 items-center justify-center rounded-sm border border-slate-200 hover:border-brand-500 disabled:opacity-40 sm:h-8 sm:w-8"
      >
        <ChevronRight className="w-3.5 h-3.5" />
      </button>

      <select
        value={pageSize}
        onChange={(e) => onPageSizeChange(Number(e.target.value))}
        aria-label="每页显示条数"
        className="h-11 w-24 border border-slate-200 rounded-sm px-1.5 bg-white focus:border-brand-500 focus:outline-hidden sm:h-8"
      >
        <option value={20}>20 条/页</option>
        <option value={50}>50 条/页</option>
        <option value={100}>100 条/页</option>
      </select>

      <form onSubmit={handleJump} className="hidden sm:flex items-center gap-1">
        <span>跳至</span>
        <input
          type="number"
          min={1}
          max={totalPages}
          value={jumpInput}
          onChange={(e) => setJumpInput(e.target.value)}
          className="w-12 h-8 border border-slate-200 rounded-sm px-1.5 text-center focus:border-brand-500 focus:outline-hidden"
        />
        <span>页</span>
      </form>
    </div>
  );
}
