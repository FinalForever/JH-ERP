import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PrintRenderer } from '../../../../src/components/print/PrintRenderer.tsx';
import type { PrintTemplateRecord } from '../../../../src/lib/print-template.ts';
import type { SalesOrderRow } from '../../../../src/lib/types.ts';
import { useApp } from '../lib/app-context.tsx';
import { buildRenderContext, docLabel, loadTemplates, renderDocumentImage, renderServerPdf, shareDocumentImage, type DocKind } from '../lib/documents.ts';
import { describeError } from '../lib/api.ts';
import { describeMobileResult, printPdfBlob, sharePdfBlob } from '../lib/bridge.ts';
import { orderTextSummary, shareText } from '../lib/order-summary.ts';
import { renderPdfPreview } from '../lib/pdf-preview.ts';
import { Icon } from './Icon.tsx';
import { OptionSheet } from './pickers.tsx';
import { Sheet, Tabs } from './ui.tsx';
import { ZoomViewer } from './ZoomViewer.tsx';

export type ShareTab = 'text' | 'image' | 'pdf';

interface PreviewState {
  status: 'loading' | 'ready' | 'error';
  error?: string;
  /** 预览图（图片页签为 PNG 本身；PDF 页签为 PDF 逐页渲染图） */
  pages?: string[];
  totalPages?: number;
  previewPageCount?: number;
  dataUrl?: string;
  pdf?: Blob;
  /** PDF 已生成但 pdf.js 渲染失败时，仍可分享，只是无法预览 */
  previewError?: string;
}

/**
 * 单据底部操作：「打印」（AirPrint）+「分享」。
 * 分享面板：单据（文字）/ 图片 / PDF 三个页签，显示当前模板并可更换，先预览后分享；点预览可全屏捏合放大。
 * 离屏渲染与电脑版相同的打印模板；图片预览保留浅灰页间留缝，实际分享时重生成仅带浅虚线的 PNG；PDF 预览使用服务器生成的同一份文件。
 */
export function DocumentActions({ order, kind, customerDebt, canPrint = true, canPdf = true, onPrinted, autoPrint = false, canSeeUnitPrice = true, canSeePayable = true, canSeeUnpaid = true }: {
  order: SalesOrderRow;
  kind: DocKind;
  customerDebt?: number;
  canPrint?: boolean;
  canPdf?: boolean;
  onPrinted?: () => void;
  /** v2.1.20：紧凑开单「存并打印」保存后进入详情即自动打印一次 */
  autoPrint?: boolean;
  /** v2.1.93：文字分享的敏感字段门控（进货单价 / 应付实付 / 未付），无权限时输出 *** 而不是假 ¥0.00 */
  canSeeUnitPrice?: boolean;
  canSeePayable?: boolean;
  canSeeUnpaid?: boolean;
}) {
  const { api, settings, toast } = useApp();
  const autoPrinted = useRef(false);
  const [templates, setTemplates] = useState<PrintTemplateRecord[]>([]);
  const [templateId, setTemplateId] = useState('');
  const [printing, setPrinting] = useState(false);
  const [sharing, setSharing] = useState(false);
  // v2.1.98：打印与分享的同步闩（同一 tick 内连点两次，state 还没更新拦不住）
  const printingRef = useRef(false);
  const sharingRef = useRef(false);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<ShareTab>('image');
  const [picking, setPicking] = useState(false);
  const [zoom, setZoom] = useState<string[] | null>(null);
  const [previews, setPreviews] = useState<Record<string, PreviewState>>({});
  const printRef = useRef<HTMLDivElement>(null);
  const shareRef = useRef<HTMLDivElement>(null);
  const jobs = useRef<Record<string, Promise<void>>>({});
  // v2.2.02：离屏渲染的两个 div 跟着当前 `template` 走（同一对节点换模板重渲染），而 `generate` 拿到的是
  // 「调用时的模板」。等渲染帧的这两帧里用户一换模板，`shareRef.current` 里已经是另一套模板的内容，
  // 结果按旧模板的 key 写进 `previews`——图片页签显示的不是当前模板，分享出去的也是错的版式。
  // 用 ref 记住当前真正渲染的模板 id，生成前后各比对一次，不一致就丢弃这一份结果。
  const activeTemplateIdRef = useRef('');

  useEffect(() => {
    let alive = true;
    void loadTemplates(api, kind).then((list) => {
      if (!alive) return;
      setTemplates(list);
      setTemplateId((list.find((item) => item.isDefault) || list[0])?.id || '');
    });
    return () => { alive = false; };
  }, [api, kind]);

  const template = templates.find((item) => item.id === templateId) || templates[0];
  // 渲染期同步当前模板 id（关闭 PrintRenderer 的 template 与它必须是同一个值）
  activeTemplateIdRef.current = template?.id || '';
  const context = useMemo(() => buildRenderContext(order, settings, customerDebt), [order, settings, customerDebt]);
  const label = docLabel(kind, order);
  const baseName = `${label}_${order.orderNo}_${order.customerName}`;
  const isPurchase = kind === 'PURCHASE_ORDER';
  const summary = useMemo(
    () => orderTextSummary(order, { label, shopName: settings?.shopName, partyLabel: isPurchase ? '供应商' : '客户', isPurchase, canSeeUnitPrice, canSeePayable, canSeeUnpaid }),
    [order, label, settings?.shopName, isPurchase, canSeeUnitPrice, canSeePayable, canSeeUnpaid],
  );

  // 单据内容变化（如标记打印、刷新）后清空已生成的预览
  // v2.1.95：同时递增代次。旧代码只清 `previews` 与 `jobs`，而在途的生成任务（可能等了好几帧、
  // 或服务器 PDF 还没回来）仍会把**旧单据内容**的预览图写回 `previews`——新单据的图片页签显示的是上一张单。
  const contextGen = useRef(0);
  useEffect(() => { contextGen.current += 1; setPreviews({}); jobs.current = {}; }, [context]);

  const previewKey = template ? `${tab}:${template.id}` : '';
  const preview = previewKey ? previews[previewKey] : undefined;

  const waitForRender = () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

  const generate = useCallback(async (which: 'image' | 'pdf', target: PrintTemplateRecord) => {
    const key = `${which}:${target.id}`;
    if (key in jobs.current) return jobs.current[key];
    const gen = contextGen.current;
    // v2.2.03：模板已切换时丢弃结果，同时把这份在途状态清掉——从 jobs 摘掉占位，并把仍停在
    // loading 的对应预览移除（无论丢弃发生在等帧、渲染还是服务器 PDF 阶段）。只丢弃不清理的话，
    // 切回该模板时命中的是一个早已放弃、不会写入的 loading 预览，页面永远卡在「正在生成」。
    const clearStaleLoading = () => {
      delete jobs.current[key];
      setPreviews((prev) => {
        if (!prev[key] || prev[key].status !== 'loading') return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    };
    const job = (async () => {
      // 代次不一致 = 这些结果属于上一张单据/上一套字段权限，一律丢掉，不能盖到新预览上；
      // 当前渲染的模板已不是这套模板时同理（结果里的画面是另一套版式）
      const write = (next: PreviewState) => {
        if (activeTemplateIdRef.current !== target.id) {
          clearStaleLoading();
          return;
        }
        if (gen !== contextGen.current) return;
        setPreviews((prev) => ({ ...prev, [key]: next }));
      };
      write({ status: 'loading' });
      try {
        await waitForRender();
        // 等帧期间换了模板：这份结果作废，并把 key 从 jobs 里摘掉（否则再切回这套模板时
        // 命中的是这个早已放弃的 Promise，永远等不到预览写入，页面卡在「正在生成」）
        if (activeTemplateIdRef.current !== target.id) {
          clearStaleLoading();
          return;
        }
        const element = shareRef.current;
        if (!element) throw new Error('模板尚未就绪');
        if (which === 'image') {
          const rendered = await renderDocumentImage(element);
          write({
            status: 'ready', dataUrl: rendered.dataUrl, pages: [rendered.dataUrl],
            totalPages: rendered.totalPages, previewPageCount: rendered.previewPageCount,
          });
        } else {
          const pdf = await renderServerPdf(api, element, target, `${baseName}.pdf`);
          write({ status: 'loading', pdf });
          try {
            const rendered = await renderPdfPreview(pdf, { maxPages: 10 });
            write({ status: 'ready', pdf, pages: rendered.pages, totalPages: rendered.totalPages });
          } catch (error) {
            write({ status: 'ready', pdf, pages: [], previewError: describeError(error, 'PDF 预览失败') });
          }
        }
      } catch (error) {
        if (activeTemplateIdRef.current !== target.id) {
          clearStaleLoading();
          return;
        }
        if (gen === contextGen.current) delete jobs.current[key];
        write({ status: 'error', error: describeError(error, '生成失败') });
      }
    })();
    jobs.current[key] = job;
    return job;
  }, [api, baseName]);

  useEffect(() => {
    if (!open || !template || tab === 'text') return;
    if (!previews[`${tab}:${template.id}`]) void generate(tab, template);
  }, [open, tab, template, previews, generate]);

  useEffect(() => {
    if (!autoPrint || autoPrinted.current || !canPrint || !template) return undefined;
    autoPrinted.current = true;
    const timer = window.setTimeout(() => { void print(); }, 800);
    return () => window.clearTimeout(timer);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoPrint, canPrint, template]);

  async function print() {
    if (!template || printingRef.current) return;
    const element = printRef.current;
    if (!element) return;
    printingRef.current = true;
    setPrinting(true);
    try {
      const pdf = await renderServerPdf(api, element, template, `${label}_${order.orderNo}.pdf`);
      const result = describeMobileResult(await printPdfBlob(pdf, `${label}_${order.orderNo}`), '已发送至打印机', '打印失败');
      if (result.saved) {
        toast(result.message);
        if (!isPurchase) {
          await api.patch(`/api/sales/${order.id}`, { printStatus: 'PRINTED' }).catch(() => undefined);
          onPrinted?.();
        }
      } else if (!result.cancelled && result.message) {
        toast(result.message);
      }
    } catch (error) {
      toast(describeError(error, '打印失败'));
    } finally {
      printingRef.current = false;
      setPrinting(false);
    }
  }

  async function share() {
    if (sharingRef.current) return;
    sharingRef.current = true;
    setSharing(true);
    try {
      if (tab === 'text') {
        const result = await shareText(summary, `${label} ${order.orderNo}`);
        if (result) toast(result);
        return;
      }
      if (!preview || preview.status !== 'ready') { toast('预览生成中，请稍候'); return; }
      let result = null;
      if (tab === 'image' && preview.dataUrl) {
        const element = shareRef.current;
        if (!element) throw new Error('模板尚未就绪');
        result = await shareDocumentImage(element, `${baseName}.png`);
      } else if (tab === 'pdf' && preview.pdf) {
        result = describeMobileResult(await sharePdfBlob(preview.pdf, `${baseName}.pdf`), '已分享 PDF', '分享 PDF 失败');
      }
      if (result && (result.saved || (!result.cancelled && result.message))) toast(result.message);
    } catch (error) {
      toast(describeError(error, '分享失败'));
    } finally {
      sharingRef.current = false;
      setSharing(false);
    }
  }

  const tabs: Array<{ value: ShareTab; label: string }> = [{ value: 'text', label: '单据' }];
  if (canPdf) tabs.push({ value: 'image', label: '图片' }, { value: 'pdf', label: 'PDF' });

  return (
    <>
      <div className="btn-row" style={{ width: '100%' }}>
        {canPrint ? (
          <button type="button" className="btn ghost" disabled={!template || printing} onClick={print}>
            <Icon name="printer" size={18} />{printing ? '生成中…' : '打印'}
          </button>
        ) : null}
        <button type="button" className="btn primary" onClick={() => { setTab(canPdf ? 'image' : 'text'); setOpen(true); }}>
          <Icon name="share" size={18} />分享
        </button>
      </div>

      {open ? (
        <Sheet title="分享" full onClose={() => setOpen(false)} footer={(
          <button type="button" className="btn primary block share-main" disabled={sharing || (tab !== 'text' && preview?.status !== 'ready')} onClick={share}>
            <Icon name="share" size={18} />{sharing ? '正在打开…' : tab === 'text' ? '分享文字' : '分享'}
          </button>
        )}>
          <div className="share-tabs"><Tabs variant="underline" value={tab} options={tabs} onChange={setTab} /></div>
          {tab === 'text' ? (
            <>
              <div className="share-template sub">文字版单据，可直接发送或粘贴到微信</div>
              <pre className="share-text">{summary}</pre>
            </>
          ) : (
            <>
              <div className="share-template">
                <span className="sub ellipsis grow">当前模版：{template ? `${template.name}（${template.widthMm}×${template.heightMm}mm）` : '加载中…'}</span>
                <button type="button" className="chip outline" disabled={templates.length < 2} onClick={() => setPicking(true)}>更换模板</button>
              </div>
              <div className="share-preview">
                {!preview || preview.status === 'loading' ? (
                  <div className="share-preview-msg">{tab === 'pdf' && preview?.pdf ? '正在渲染 PDF 预览…' : `正在生成${tab === 'pdf' ? ' PDF' : '图片'}…`}</div>
                ) : preview.status === 'error' ? (
                  <div className="share-preview-msg danger">
                    {preview.error}
                    <button type="button" className="chip" style={{ marginTop: 10 }} onClick={() => { if (template) { setPreviews((prev) => { const next = { ...prev }; delete next[previewKey]; return next; }); } }}>重试</button>
                  </div>
                ) : preview.pages && preview.pages.length > 0 ? (
                  <button type="button" className="share-preview-btn" aria-label="点击可放大" onClick={() => setZoom(preview.pages || null)}>
                    {preview.pages.map((src, index) => <img key={index} src={src} alt={`预览第 ${index + 1} 页`} />)}
                    <span className="zoom-hint">点击可放大</span>
                  </button>
                ) : (
                  <div className="share-preview-msg">PDF 已生成，可直接分享。<br /><span className="sub">{preview.previewError || '暂无法预览'}</span></div>
                )}
              </div>
              {preview?.totalPages ? (
                <div className="sub center" style={{ marginTop: 6 }}>
                  共 {preview.totalPages} 页
                  {preview.totalPages > (preview.previewPageCount || preview.pages?.length || 0)
                    ? `，预览前 ${preview.previewPageCount || preview.pages?.length} 页${tab === 'image' ? '；分享时将生成每段最多6页的 PNG ZIP' : ''}`
                    : ''}
                </div>
              ) : null}
              <div className="sub center" style={{ marginTop: 6 }}>点「分享」打开系统分享面板，可发送给微信好友、存储到文件或相册</div>
            </>
          )}
        </Sheet>
      ) : null}

      {picking ? (
        <OptionSheet title="更换模板" value={templateId}
          options={templates.map((item) => ({ value: item.id, label: item.name, sub: `${item.widthMm}×${item.heightMm}mm${item.isDefault ? ' · 默认' : ''}` }))}
          onPick={setTemplateId} onClose={() => setPicking(false)} />
      ) : null}
      {zoom ? <ZoomViewer images={zoom} title={`${label} ${order.orderNo}`} onClose={() => setZoom(null)} /> : null}

      {template ? (
        <div className="offscreen" aria-hidden="true">
          <PrintRenderer ref={printRef} template={template} context={context} showTractorHoles={false} mode="print" />
          <PrintRenderer ref={shareRef} template={template} context={context} showTractorHoles={false} mode="image" />
        </div>
      ) : null}
    </>
  );
}
