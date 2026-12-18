import { useEffect, useRef, useState } from 'react';
import { useApp } from '../lib/app-context.tsx';
import { describeError } from '../lib/api.ts';
import { prepareImageForUpload } from '../lib/image-upload.ts';
import { thumbUrl } from './pickers.tsx';
import { Icon } from './Icon.tsx';

/**
 * 图片上传格：点「+」由系统弹出「拍照 / 照片图库 / 选取文件」（<input type=file accept=image/*>），
 * 压缩后上传到服务器 /api/uploads（与电脑版同一接口），保存的是 /api/uploads/... 地址。
 */
export function ImageUploader({ urls, onChange, max = 5, keepPng = false, label = '添加图片' }: { urls: string[]; onChange: (urls: string[]) => void; max?: number; keepPng?: boolean; label?: string }) {
  const { api, toast } = useApp();
  const input = useRef<HTMLInputElement>(null);
  // v2.1.96：`urls` 是 props，异步上传期间可能已经变了（用户又删了一张/父组件换了数据），
  // 剩余额度与合并都读这个 ref 的最新值——旧代码闭包里拿的是点击那一刻的 urls，
  // 上传完成后 `onChange([...urls, ...added])` 会把期间删掉的图又写回去。
  const urlsRef = useRef(urls);
  urlsRef.current = urls;
  // v2.1.97：在途上传数也要用 ref 同步累加。`uploading` 是 state，同一批还没传完时再点「+」选图，
  // 额度只扣了 urls 里的张数、没扣在途的，两批加起来就会超出 max（服务端与界面都按 max 控制）；
  // 计数器又旧代码是每次 `setUploading(files.length)` 直接赋值，第二批写上去会把第一批的计数冲掉。
  const uploadingRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const [uploading, setUploading] = useState(0);

  async function handleFiles(list: FileList | null) {
    const remain = Math.max(0, max - urlsRef.current.length - uploadingRef.current);
    const files = Array.from(list || []).slice(0, remain);
    if (input.current) input.current.value = '';
    if (files.length === 0) return;
    uploadingRef.current += files.length;
    setUploading((count) => count + files.length);
    const added: string[] = [];
    for (const file of files) {
      if (!mountedRef.current) break;
      try {
        const prepared = await prepareImageForUpload(file, { keepPng });
        const saved = await api.upload(prepared.blob, prepared.filename);
        if (!mountedRef.current) break;
        added.push(saved.url);
      } catch (error) {
        if (mountedRef.current) toast(`图片上传失败：${describeError(error)}`);
      } finally {
        uploadingRef.current = Math.max(0, uploadingRef.current - 1);
        if (mountedRef.current) setUploading((count) => Math.max(0, count - 1));
      }
    }
    if (mountedRef.current && added.length) {
      const merged = [...urlsRef.current, ...added].slice(0, max);
      urlsRef.current = merged;
      onChange(merged);
    }
  }

  return (
    <div className="image-grid">
      {urls.map((url, index) => (
        <div key={`${url}-${index}`} className="image-cell">
          <img src={thumbUrl(url, 240) || url} alt="" />
          <button type="button" className="image-remove" aria-label="删除图片" onClick={() => onChange(urls.filter((_, i) => i !== index))}><Icon name="close" size={14} stroke={2.4} /></button>
        </div>
      ))}
      {Array.from({ length: uploading }).map((_, index) => <div key={`u${index}`} className="image-cell add uploading">上传中…</div>)}
      {urls.length + uploading < max ? (
        <button type="button" className="image-cell add" aria-label={label} onClick={() => input.current?.click()}>
          <Icon name="plus" size={28} stroke={1.6} />
        </button>
      ) : null}
      <input ref={input} type="file" accept="image/*" multiple={max - urls.length - uploading > 1} hidden onChange={(event) => void handleFiles(event.target.files)} />
    </div>
  );
}
