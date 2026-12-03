'use client';

import { useEffect, useState } from 'react';
import { Server } from 'lucide-react';
import { appAlert } from '@/lib/app-dialog';
import { getMobileBridge } from '@/lib/mobile-bridge';

export function MobileServerSwitchButton({ className, label = '切换服务器' }: { className?: string; label?: string }) {
  const [available, setAvailable] = useState(false);
  useEffect(() => { setAvailable(getMobileBridge() !== null); }, []);
  if (!available) return null;
  return (
    <button
      type="button"
      className={`inline-flex items-center justify-center gap-1 ${className || 'rounded-sm px-2 py-1 text-xs text-slate-200 hover:bg-white/10'}`}
      onClick={async () => {
        const bridge = getMobileBridge();
        if (!bridge || !(await bridge.openServerSettings())) await appAlert('无法打开服务器设置，请重启客户端后重试。');
      }}
      aria-label={label}
      title={label}
    >
      <Server className="h-3.5 w-3.5" />
      <span>{label}</span>
    </button>
  );
}
