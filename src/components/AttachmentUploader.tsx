'use client';

import { useEffect, useRef, useState } from 'react';
import { Plus, X, FileText } from 'lucide-react';
import Image from 'next/image';
import { getImageVariantUrl } from '@/lib/image-variant-url';
import { uploadFilesToServer } from '@/lib/upload-client';

interface AttachmentUploaderProps {
  urls: string[];
  onChange: (nextUrls: string[]) => void;
  label?: string;
  maxCount?: number;
}

export function AttachmentUploader({
  urls,
  onChange,
  label = '上传附件',
  maxCount = 5,
}: AttachmentUploaderProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  // v2.1.98：同步闩拦同一 tick 的第二次上传；urlsRef 始终读最新附件列表，上传期间删掉的附件不会被写回
  const uploadingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const urlsRef = useRef(urls);
  urlsRef.current = urls;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');

  async function uploadFiles(fileList: FileList | File[]) {
    if (uploadingRef.current) return;
    const files = Array.from(fileList);
    if (files.length === 0) return;
    if (urlsRef.current.length + files.length > maxCount) {
      setError(`最多只能上传 ${maxCount} 个文件`);
      return;
    }

    uploadingRef.current = true;
    setError('');
    setUploading(true);
    try {
      const result = await uploadFilesToServer(files);
      if (!mountedRef.current) return;
      if (!result.ok) {
        setError(result.error);
        return;
      }
      const next = [...urlsRef.current, ...result.urls].slice(0, maxCount);
      urlsRef.current = next;
      onChangeRef.current(next);
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error && err.message ? err.message : '附件上传失败，请检查服务器连接');
      }
    } finally {
      uploadingRef.current = false;
      if (mountedRef.current) setUploading(false);
    }
  }

  function handlePaste(e: React.ClipboardEvent) {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      uploadFiles(files);
    }
  }

  return (
    <div
      onPaste={handlePaste}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        if (e.dataTransfer.files.length > 0) uploadFiles(e.dataTransfer.files);
      }}
      tabIndex={0}
      className="outline-hidden"
    >
      <div className="flex flex-wrap items-center gap-3">
        {urls.map((url, idx) => {
          const isPdf = url.toLowerCase().endsWith('.pdf');
          return (
            <div
              key={url + idx}
              className="relative w-20 h-20 rounded-sm border border-slate-200 bg-slate-50 flex items-center justify-center overflow-hidden group"
            >
              {isPdf ? (
                <a
                  href={url}
                  target="_blank"
                  rel="noreferrer"
                  className="flex flex-col items-center text-[10px] text-brand-600"
                >
                  <FileText className="w-6 h-6 mb-0.5" />
                  <span>PDF附件</span>
                </a>
              ) : (
                <a href={url} target="_blank" rel="noreferrer" className="w-full h-full">
                  <Image src={getImageVariantUrl(url, 160)} alt="附件" width={80} height={80} unoptimized className="w-full h-full object-cover" />
                </a>
              )}
              <button
                type="button"
                onClick={() => onChange(urls.filter((_, i) => i !== idx))}
                className="absolute top-0.5 right-0.5 w-4 h-4 rounded-full bg-black/60 text-white flex items-center justify-center opacity-0 group-hover:opacity-100 transition"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          );
        })}

        {urls.length < maxCount && (
          <button
            type="button"
            disabled={uploading}
            onClick={() => inputRef.current?.click()}
            className="w-20 h-20 rounded-sm border border-dashed border-slate-300 hover:border-brand-500 bg-slate-50 hover:bg-brand-50/40 flex flex-col items-center justify-center text-slate-500 transition"
          >
            <Plus className="w-5 h-5 mb-1" />
            <span className="text-[11px]">{uploading ? '上传中...' : label}</span>
          </button>
        )}

        <div className="text-[11px] text-slate-400 leading-5">
          <div>最多上传 {maxCount} 个附件，每个附件最大 10MB（JPG/PNG/WEBP/PDF）</div>
          <div>支持“拖拽上传”和选中本区域后“Ctrl+V 复制粘贴上传”</div>
          {error && <div className="text-red-500 font-medium">{error}</div>}
        </div>
      </div>

      <input
        ref={inputRef}
        type="file"
        multiple
        accept=".jpg,.jpeg,.png,.webp,.pdf"
        className="hidden"
        onChange={(e) => {
          if (e.target.files) uploadFiles(e.target.files);
          e.target.value = '';
        }}
      />
    </div>
  );
}
