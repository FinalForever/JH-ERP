'use client';
import { CspStyled } from '@/lib/csp-nonce';


import { ReactNode } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react';
import { SortDirection } from '@/lib/list-sorting';

interface SortableColumnHeaderProps {
  label: ReactNode;
  sortKey: string;
  activeSortKey: string;
  direction: SortDirection;
  onSort: (key: string) => void;
  align?: 'left' | 'right' | 'center';
  className?: string;
  cssStyle?: React.CSSProperties;
  dataColKey?: string;
  children?: ReactNode;
}

export function SortableColumnHeader({
  label,
  sortKey,
  activeSortKey,
  direction,
  onSort,
  align = 'left',
  className = '',
  cssStyle,
  dataColKey,
  children,
}: SortableColumnHeaderProps) {
  const active = activeSortKey === sortKey;
  const SortIcon = active ? (direction === 'asc' ? ArrowUp : ArrowDown) : ArrowUpDown;
  const ariaSort = active ? (direction === 'asc' ? 'ascending' : 'descending') : 'none';

  return (
    <CspStyled as="th"
      aria-sort={ariaSort}
      data-col-key={dataColKey}
      cssStyle={cssStyle}
      className={`relative select-none truncate ${className}`}
    >
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        aria-label={`按${typeof label === 'string' ? label : sortKey}排序${active ? (direction === 'asc' ? '，当前升序' : '，当前降序') : ''}`}
        title={`点击按${typeof label === 'string' ? label : sortKey}排序`}
        className={`inline-flex items-center gap-1 hover:text-brand-600 ${align === 'right' ? 'w-full justify-end' : align === 'center' ? 'justify-center' : ''}`}
      >
        <span>{label}</span>
        <SortIcon aria-hidden="true" className="w-3 h-3 shrink-0 text-slate-400" />
      </button>
      {children}
    </CspStyled>
  );
}
