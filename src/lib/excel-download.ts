import { appAlert } from '@/lib/app-dialog';

/**
 * v2.2.64：以 fetch 触发 Excel 导出，避免服务端返回 400/403/500 JSON 时浏览器直接跳转展示裸 JSON 文本。
 */
export async function downloadExcelWithAlert(url: string, fallbackFilename: string): Promise<void> {
  try {
    const res = await fetch(url, { credentials: 'same-origin' });
    if (!res.ok) {
      let message = `导出失败（HTTP ${res.status}）`;
      try {
        const data = (await res.json()) as { error?: string };
        if (data?.error) message = data.error;
      } catch {
        // non-JSON response
      }
      await appAlert(message);
      return;
    }
    const blob = await res.blob();
    let filename = fallbackFilename;
    const disposition = res.headers.get('Content-Disposition') || '';
    const utf8Match = disposition.match(/filename\*=UTF-8''([^;]+)/i);
    const plainMatch = disposition.match(/filename="?([^";]+)"?/i);
    if (utf8Match?.[1]) {
      try { filename = decodeURIComponent(utf8Match[1]); } catch { /* keep fallback */ }
    } else if (plainMatch?.[1]) {
      filename = plainMatch[1];
    }
    const objectUrl = URL.createObjectURL(blob);
    try {
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } finally {
      setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
    }
  } catch (err) {
    await appAlert(err instanceof Error ? `导出失败：${err.message}` : '导出失败，请稍后重试');
  }
}
