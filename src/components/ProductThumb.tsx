'use client';
import { CspStyled } from '@/lib/csp-nonce';


import { useState } from 'react';
import { Image as ImageIcon } from 'lucide-react';
import Image from 'next/image';
import { getImageVariantUrl } from '@/lib/image-variant-url';

interface ProductThumbProps {
  src?: string | null;
  alt?: string;
  size?: 'sm' | 'md';
  showPlaceholder?: boolean;
}

/**
 * 商品缩略图 + 鼠标悬停浮层放大预览（fixed 定位，绝不被滚动表格 overflow 裁切）
 */
export function ProductThumb({ src, alt = '', size = 'md', showPlaceholder = true }: ProductThumbProps) {
  const [hoverPos, setHoverPos] = useState<{ left: number; top: number } | null>(null);
  const boxCls = size === 'sm' ? 'w-7 h-7' : 'w-8 h-8';

  if (!src) {
    if (!showPlaceholder) return null;
    return (
      <div
        className={`${boxCls} rounded-sm border border-slate-200 bg-slate-100/80 flex items-center justify-center text-slate-300 shrink-0`}
        title="暂无商品图片"
      >
        <ImageIcon className="w-4 h-4" />
      </div>
    );
  }

  function handleMouseEnter(e: React.MouseEvent<HTMLDivElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const previewSize = 240;
    const gap = 10;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;

    let left = rect.right + gap;
    if (left + previewSize > vw - 12) {
      left = Math.max(12, rect.left - previewSize - gap);
    }
    let top = rect.top - 40;
    if (top + previewSize > vh - 12) {
      top = Math.max(12, vh - previewSize - 12);
    }
    if (top < 12) top = 12;

    setHoverPos({ left, top });
  }

  return (
    <>
      <div
        onMouseEnter={handleMouseEnter}
        onMouseLeave={() => setHoverPos(null)}
        className={`${boxCls} rounded-sm border border-slate-200 bg-white overflow-hidden flex items-center justify-center shrink-0 cursor-zoom-in`}
      >
        <Image src={getImageVariantUrl(src, 96)} alt={alt} width={size === 'sm' ? 28 : 32} height={size === 'sm' ? 28 : 32} unoptimized className="w-full h-full object-contain" />
      </div>

      {hoverPos && (
        <CspStyled as="div"
          cssStyle={{
            position: 'fixed',
            left: `${hoverPos.left}px`,
            top: `${hoverPos.top}px`,
            width: '240px',
            height: '240px',
            zIndex: 9999,
          }}
          className="pointer-events-none bg-white rounded-xl shadow-2xl border border-slate-200 p-2 flex items-center justify-center"
        >
          <Image src={getImageVariantUrl(src, 480)} alt={alt} width={240} height={240} unoptimized className="w-auto h-auto max-w-full max-h-full object-contain rounded-sm" />
        </CspStyled>
      )}
    </>
  );
}
