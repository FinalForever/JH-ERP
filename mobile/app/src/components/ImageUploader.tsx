import { useRef, useState } from 'react';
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
  const [uploading, setUploading] = useState(0);

  async function handleFiles(list: FileList | null) {
    const files = Array.from(list || []).slice(0, Math.max(0, max - urlsRef.current.length));
    if (input.current) input.current.value = '';
    if (files.length === 0) return;
    setUploading(files.length);
    const added: string[] = [];
    for (const file of files) {
      try {
        const prepared = await prepareImageForUpload(file, { keepPng });
        const saved = await api.upload(prepared.blob, prepared.filename);
        added.push(saved.url);
      } catch (error) {
        toast(`图片上传失败：${describeError(error)}`);
      } finally {
        setUploading((count) => Math.max(0, count - 1));
      }
    }
    if (added.length) {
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
      <input ref={input} type="file" accept="image/*" multiple={max - urls.length > 1} hidden onChange={(event) => void handleFiles(event.target.files)} />
    </div>
  );
}
