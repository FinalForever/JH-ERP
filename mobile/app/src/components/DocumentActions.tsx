import { useEffect, useMemo, useRef, useState } from 'react';
import { PrintRenderer } from '../../../../src/components/print/PrintRenderer.tsx';
import type { PrintTemplateRecord } from '../../../../src/lib/print-template.ts';
import type { SalesOrderRow } from '../../../../src/lib/types.ts';
import { useApp } from '../lib/app-context.tsx';
import { buildRenderContext, docLabel, loadTemplates, printDocument, shareDocumentImage, shareDocumentPdf, type DocKind } from '../lib/documents.ts';
import { describeError } from '../lib/api.ts';
import { Icon } from './Icon.tsx';
import { OptionSheet } from './pickers.tsx';

/**
 * 单据底部操作：打印（AirPrint）、分享 PDF、分享图片、切换模板。
 * 离屏渲染与电脑版相同的打印模板；用户看不到渲染过程。
 */
export function DocumentActions({ order, kind, customerDebt, canPrint = true, canPdf = true, onPrinted }: {
  order: SalesOrderRow;
  kind: DocKind;
  customerDebt?: number;
  canPrint?: boolean;
  canPdf?: boolean;
  onPrinted?: () => void;
}) {
  const { api, settings, toast } = useApp();
  const [templates, setTemplates] = useState<PrintTemplateRecord[]>([]);
  const [templateId, setTemplateId] = useState('');
  const [busy, setBusy] = useState<'' | 'print' | 'pdf' | 'image'>('');
  const [picking, setPicking] = useState(false);
  const printRef = useRef<HTMLDivElement>(null);
  const shareRef = useRef<HTMLDivElement>(null);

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
  const context = useMemo(() => buildRenderContext(order, settings, customerDebt), [order, settings, customerDebt]);
  const label = docLabel(kind, order);
  const baseName = `${label}_${order.orderNo}_${order.customerName}`;

  async function run(action: 'print' | 'pdf' | 'image') {
    if (!template || busy) return;
    const element = action === 'print' ? printRef.current : shareRef.current;
    if (!element) return;
    setBusy(action);
    try {
      const result = action === 'print'
        ? await printDocument(api, element, template, `${label}_${order.orderNo}`)
        : action === 'pdf'
          ? await shareDocumentPdf(api, element, template, `${baseName}.pdf`)
          : await shareDocumentImage(element, `${baseName}.png`);
      if (result.saved) {
        toast(result.message);
        if (action === 'print' && kind !== 'PURCHASE_ORDER') {
          await api.patch(`/api/sales/${order.id}`, { printStatus: 'PRINTED' }).catch(() => undefined);
          onPrinted?.();
        }
      } else if (!result.cancelled && result.message) {
        toast(result.message);
      }
    } catch (error) {
      toast(describeError(error, '操作失败'));
    } finally {
      setBusy('');
    }
  }

  return (
    <>
      <div className="btn-row" style={{ width: '100%' }}>
        {canPrint ? (
          <button type="button" className="btn ghost" disabled={!template || Boolean(busy)} onClick={() => run('print')}>
            <Icon name="printer" size={18} />{busy === 'print' ? '生成中…' : '打印'}
          </button>
        ) : null}
        {canPdf ? (
          <>
            <button type="button" className="btn ghost" disabled={!template || Boolean(busy)} onClick={() => run('pdf')}>
              <Icon name="share" size={18} />{busy === 'pdf' ? '生成中…' : 'PDF'}
            </button>
            <button type="button" className="btn ghost" disabled={!template || Boolean(busy)} onClick={() => run('image')}>
              <Icon name="image" size={18} />{busy === 'image' ? '生成中…' : '图片'}
            </button>
          </>
        ) : null}
      </div>
      {templates.length > 1 ? (
        <button type="button" className="sub" style={{ marginTop: 8, width: '100%' }} onClick={() => setPicking(true)}>
          模板：{template?.name}（{template?.widthMm}×{template?.heightMm}mm）· 切换
        </button>
      ) : null}
      {picking ? (
        <OptionSheet title="选择打印模板" value={templateId}
          options={templates.map((item) => ({ value: item.id, label: item.name, sub: `${item.widthMm}×${item.heightMm}mm` }))}
          onPick={setTemplateId} onClose={() => setPicking(false)} />
      ) : null}
      {template ? (
        <div className="offscreen" aria-hidden="true">
          <PrintRenderer ref={printRef} template={template} context={context} showTractorHoles={false} mode="print" />
          <PrintRenderer ref={shareRef} template={template} context={context} showTractorHoles={false} mode="image" />
        </div>
      ) : null}
    </>
  );
}
