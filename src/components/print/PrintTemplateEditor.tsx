'use client';
import { CspStyled } from '@/lib/csp-nonce';


import { appAlert } from '@/lib/app-dialog';
import { uploadFilesToServer } from '@/lib/upload-client';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Image from 'next/image';
import {
  Undo2,
  Redo2,
  Bold,
  Underline,
  AlignLeft,
  AlignCenter,
  AlignRight,
  Trash2,
  Grid,
  Eye,
  Save,
  CopyPlus,
  X,
  Type,
  Image as ImageIcon,
  Square,
  Minus,
  Table2,
  AlignHorizontalJustifyStart,
  AlignVerticalJustifyStart,
  ArrowUp,
  ArrowDown,
  Download,
} from 'lucide-react';
import {
  DEFAULT_TABLE_COLUMNS,
  DOC_TYPE_LABELS,
  PAPER_PRESETS,
  PrintElement,
  PrintPaperType,
  PrintTemplateRecord,
  SAMPLE_PRINT_CONTEXT,
  TableColumnConfig,
  ensureAllTableColumns,
} from '@/lib/print-template';
import { PrintRenderer } from './PrintRenderer';

const PX_PER_MM = 3.7795275591;
const mmToPx = (mm: number) => mm * PX_PER_MM;
const pxToMm = (px: number) => Math.round((px / PX_PER_MM) * 2) / 2;

interface PaletteField {
  label: string;
  type: PrintElement['type'];
  text?: string;
  imageUrl?: string;
  w?: number;
  h?: number;
}

const PALETTE_GROUPS: Array<{ title: string; items: PaletteField[] }> = [
  {
    title: '基础工具',
    items: [
      { label: '自定义文本', type: 'text', text: '自定义说明文字', w: 50, h: 6 },
      { label: '图片/印章/二维码', type: 'image', imageUrl: '{{shop_stamp}}', w: 28, h: 28 },
      { label: '矩形框', type: 'rect', w: 40, h: 18 },
      { label: '横线段', type: 'line_h', w: 80, h: 2 },
      { label: '竖线段', type: 'line_v', w: 2, h: 30 },
    ],
  },
  {
    title: '店铺信息',
    items: [
      { label: '店铺名称', type: 'text', text: '{{shop_name}}', w: 90, h: 8 },
      { label: '店铺地址', type: 'text', text: '店铺地址：{{shop_address}}', w: 100, h: 5.5 },
      { label: '店铺电话', type: 'text', text: '店铺电话：{{shop_phone}}', w: 70, h: 5.5 },
      { label: '开户银行', type: 'text', text: '开户银行：{{shop_bank}}', w: 85, h: 5.5 },
      { label: '银行账号', type: 'text', text: '银行账号：{{shop_bank_account}}', w: 85, h: 5.5 },
      { label: '店铺 Logo', type: 'image', imageUrl: '{{shop_logo}}', w: 24, h: 24 },
    ],
  },
  {
    title: '客户信息',
    items: [
      { label: '客户名称', type: 'text', text: '客户名称：{{customer_name}}', w: 75, h: 5.5 },
      { label: '客户税号', type: 'text', text: '客户税号：{{customer_tax_no}}', w: 75, h: 5.5 },
      { label: '收货地址', type: 'text', text: '收货地址：{{delivery_address}}', w: 110, h: 5.5 },
      { label: '收货人电话', type: 'text', text: '收货电话：{{receiver_phone}}', w: 65, h: 5.5 },
      { label: '收货人', type: 'text', text: '收货人：{{receiver_name}}', w: 50, h: 5.5 },
      { label: '客户备注', type: 'text', text: '客户备注：{{customer_remark}}', w: 80, h: 5.5 },
    ],
  },
  {
    title: '整单信息',
    items: [
      { label: '单据编号', type: 'text', text: '单据编号：{{order_no}}', w: 70, h: 5.5 },
      { label: '单据日期', type: 'text', text: '单据日期：{{order_date}}', w: 60, h: 5.5 },
      { label: '业务员', type: 'text', text: '业务员：{{salesperson_name}}', w: 50, h: 5.5 },
      { label: '制单人', type: 'text', text: '制单人：{{creator_name}}', w: 50, h: 5.5 },
      { label: '整单折扣', type: 'text', text: '整单折扣：{{discount_percent}}', w: 50, h: 5.5 },
      { label: '整单优惠', type: 'text', text: '整单优惠：{{discount_amount}}', w: 52, h: 5.5 },
      { label: '折后金额', type: 'text', text: '折后金额：{{discounted_amount}}', w: 55, h: 5.5 },
      { label: '运费', type: 'text', text: '运费：{{freight_amount}}', w: 45, h: 5.5 },
      { label: '抹零', type: 'text', text: '抹零：{{rounding_amount}}', w: 45, h: 5.5 },
      { label: '本单应收', type: 'text', text: '本单应收：{{receivable_amount}}', w: 58, h: 5.5 },
      { label: '收款账户', type: 'text', text: '收款账户：{{account_name}}', w: 58, h: 5.5 },
      { label: '本单实收', type: 'text', text: '本单实收：{{received_amount}}', w: 55, h: 5.5 },
      { label: '本单欠款', type: 'text', text: '本单欠款：{{unpaid_amount}}', w: 55, h: 5.5 },
      { label: '此前欠款', type: 'text', text: '此前欠款：{{previous_debt}}', w: 55, h: 5.5 },
      { label: '累计欠款', type: 'text', text: '累计欠款：{{total_debt}}', w: 58, h: 5.5 },
      { label: '合计大写金额', type: 'text', text: '合计大写：{{amount_upper}}', w: 95, h: 5.5 },
      { label: '单据备注', type: 'text', text: '备注：{{order_remark}}', w: 120, h: 5.5 },
      { label: '页码', type: 'text', text: '第{{page_no}}页 / 共{{page_total}}页', w: 50, h: 5 },
    ],
  },
];

interface PrintTemplateEditorProps {
  initialTemplate: PrintTemplateRecord;
  shopLogoUrl?: string | null;
  shopStampUrl?: string | null;
  onClose: () => void;
  onSaved: (saved: PrintTemplateRecord) => void;
}

export function PrintTemplateEditor({
  initialTemplate,
  shopLogoUrl,
  shopStampUrl,
  onClose,
  onSaved,
}: PrintTemplateEditorProps) {
  const [tpl, setTpl] = useState<PrintTemplateRecord>(initialTemplate);
  const normalizedInit = (initialTemplate.layoutJson?.elements || []).map((el) => el.type === 'table' ? { ...el, columns: ensureAllTableColumns(el.columns) } : el);
  const [elements, setElements] = useState<PrintElement[]>(normalizedInit);
  const [history, setHistory] = useState<PrintElement[][]>([normalizedInit]);
  const [histIdx, setHistIdx] = useState(0);

  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [editingTextId, setEditingTextId] = useState<string | null>(null);
  const [resizingCol, setResizingCol] = useState(false);
  const [snapGrid, setSnapGrid] = useState(true);
  const [zoom, setZoom] = useState<number>(1); // 默认 100% (1:1)
  const [rightTab, setRightTab] = useState<'paper' | 'table'>('paper');
  const [selectedColKey, setSelectedColKey] = useState<TableColumnConfig['key'] | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; elementId: string } | null>(null);
  const [uploadingImg, setUploadingImg] = useState(false);

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [contextMenu]);

  function bringToFront(id: string) {
    const maxZ = elements.reduce((m, el) => Math.max(m, el.zIndex ?? (el.type === 'table' ? 10 : 20)), 20);
    const target = elements.find((el) => el.id === id);
    if (!target) return;
    const next = [...elements.filter((el) => el.id !== id), { ...target, zIndex: maxZ + 1 }];
    commitElements(next);
    setContextMenu(null);
  }

  function sendToBack(id: string) {
    const minZ = elements.reduce((m, el) => Math.min(m, el.zIndex ?? (el.type === 'table' ? 10 : 20)), 10);
    const target = elements.find((el) => el.id === id);
    if (!target) return;
    const next = [{ ...target, zIndex: Math.max(1, minZ - 1) }, ...elements.filter((el) => el.id !== id)];
    commitElements(next);
    setContextMenu(null);
  }

  function duplicateElement(id: string) {
    const target = elements.find((el) => el.id === id);
    if (!target) return;
    const copy: PrintElement = {
      ...target,
      id: `el_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      x: Math.min(tpl.widthMm - target.w, target.x + 5),
      y: Math.min(tpl.heightMm - target.h, target.y + 5),
    };
    commitElements([...elements, copy]);
    setSelectedIds([copy.id]);
    setContextMenu(null);
  }

  async function handleUploadElementImage(elId: string, file: File) {
    setUploadingImg(true);
    try {
      const result = await uploadFilesToServer([file]);
      if (result.ok) {
        const uploadedUrl = result.urls[0];
        commitElements(elements.map((item) => (item.id === elId ? { ...item, imageUrl: uploadedUrl } : item)));
      } else {
        appAlert(`上传图片失败：${result.error}`);
      }
    } finally {
      setUploadingImg(false);
    }
  }

  const canvasRef = useRef<HTMLDivElement>(null);

  // 同步商品设置中的自定义属性到打印模板表格列设置
  useEffect(() => {
    fetch('/api/settings')
      .then((r) => r.json())
      .then((d) => {
        const customAttrs = d?.settings?.productFieldConfig?.customAttributes;
        if (Array.isArray(customAttrs) && customAttrs.length > 0) {
          setElements((prev) =>
            prev.map((el) =>
              el.type === 'table'
                ? { ...el, columns: ensureAllTableColumns(el.columns, customAttrs) }
                : el
            )
          );
        }
      })
      .catch(() => {});
  }, []);

  const commitElements = useCallback(
    (next: PrintElement[]) => {
      setElements(next);
      setHistory((prev) => {
        const sliced = prev.slice(0, histIdx + 1);
        return [...sliced, next].slice(-40);
      });
      setHistIdx((i) => Math.min(39, i + 1));
    },
    [histIdx]
  );

  const undo = useCallback(() => {
    if (histIdx <= 0) return;
    const nextIdx = histIdx - 1;
    setHistIdx(nextIdx);
    setElements(history[nextIdx]);
  }, [histIdx, history]);

  const redo = useCallback(() => {
    if (histIdx >= history.length - 1) return;
    const nextIdx = histIdx + 1;
    setHistIdx(nextIdx);
    setElements(history[nextIdx]);
  }, [histIdx, history]);

  const primarySelected = useMemo(
    () => (selectedIds.length === 1 ? elements.find((e) => e.id === selectedIds[0]) || null : null),
    [selectedIds, elements]
  );

  const tableElement = useMemo(() => elements.find((e) => e.type === 'table') || null, [elements]);

  // 选中表格时右侧自动切换为“表格设置”（对标图7）
  useEffect(() => {
    if (primarySelected?.type === 'table') {
      setRightTab('table');
    } else if (primarySelected?.type === 'image' || selectedIds.length === 0) {
      setRightTab('paper');
    }
  }, [primarySelected, selectedIds.length]);

  const updateSelectedProps = useCallback(
    (patch: Partial<PrintElement>) => {
      if (selectedIds.length === 0) return;
      commitElements(elements.map((el) => (selectedIds.includes(el.id) ? { ...el, ...patch } : el)));
    },
    [selectedIds, elements, commitElements]
  );

  const updateTable = useCallback(
    (patch: Partial<PrintElement>) => {
      if (!tableElement) return;
      commitElements(elements.map((el) => (el.id === tableElement.id ? { ...el, ...patch } : el)));
    },
    [tableElement, elements, commitElements]
  );

  const deleteSelected = useCallback(() => {
    if (selectedIds.length === 0) return;
    commitElements(elements.filter((el) => !selectedIds.includes(el.id)));
    setSelectedIds([]);
  }, [selectedIds, elements, commitElements]);

  // 键盘微调 (0.5mm)、Delete 删除、Ctrl+Z / Ctrl+Y
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (editingTextId) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        undo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        redo();
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selectedIds.length > 0) {
          e.preventDefault();
          deleteSelected();
        }
        return;
      }
      if (selectedIds.length > 0 && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
        e.preventDefault();
        const step = 0.5;
        const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
        const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
        commitElements(
          elements.map((el) =>
            selectedIds.includes(el.id)
              ? { ...el, x: Math.max(0, Math.round((el.x + dx) * 2) / 2), y: Math.max(0, Math.round((el.y + dy) * 2) / 2) }
              : el
          )
        );
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editingTextId, selectedIds, elements, commitElements, deleteSelected, undo, redo]);

  function addField(field: PaletteField, dropXMm?: number, dropYMm?: number) {
    const id = `el_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const x = dropXMm !== undefined ? Math.max(0, Math.round(dropXMm)) : tpl.marginLeft + 6;
    const y = dropYMm !== undefined ? Math.max(0, Math.round(dropYMm)) : tpl.marginTop + 12;
    const nextEl: PrintElement = {
      id,
      type: field.type,
      x,
      y,
      w: field.w || 60,
      h: field.h || 6,
      text: field.text,
      imageUrl: field.imageUrl,
      fontSize: 9,
      align: 'left',
      bold: false,
      underline: false,
    };
    commitElements([...elements, nextEl]);
    setSelectedIds([id]);
  }

  function addTableElement() {
    if (tableElement) {
      setSelectedIds([tableElement.id]);
      setRightTab('table');
      return;
    }
    const id = 'el_table';
    const nextEl: PrintElement = {
      id,
      type: 'table',
      x: tpl.marginLeft + 4,
      y: Math.min(38, tpl.heightMm / 3),
      w: Math.max(60, tpl.widthMm - tpl.marginLeft - tpl.marginRight - 8),
      h: Math.max(36, tpl.heightMm * 0.45),
      fontSize: 8.5,
      rowHeightMm: 6.5,
      fixedRowsEnabled: true,
      fixedRows: 6,
      showPageSubtotal: true,
      showTotalRow: true,
      showUpperTotal: true,
      showSubtotalQty: false,
      showAllBorders: true,
      columns: DEFAULT_TABLE_COLUMNS.map((c) => ({ ...c })),
    };
    commitElements([...elements, nextEl]);
    setSelectedIds([id]);
    setRightTab('table');
  }

  function alignSelectedBatch(mode: 'left' | 'top') {
    if (selectedIds.length < 2) return;
    const selected = elements.filter((e) => selectedIds.includes(e.id));
    if (mode === 'left') {
      const minX = Math.min(...selected.map((e) => e.x));
      commitElements(elements.map((e) => (selectedIds.includes(e.id) ? { ...e, x: minX } : e)));
    } else {
      const minY = Math.min(...selected.map((e) => e.y));
      commitElements(elements.map((e) => (selectedIds.includes(e.id) ? { ...e, y: minY } : e)));
    }
  }

  function moveColumn(colIdx: number, dir: -1 | 1) {
    if (!tableElement?.columns) return;
    const cols = [...tableElement.columns];
    const targetIdx = colIdx + dir;
    if (targetIdx < 0 || targetIdx >= cols.length) return;
    [cols[colIdx], cols[targetIdx]] = [cols[targetIdx], cols[colIdx]];
    updateTable({ columns: cols });
  }

  function startColumnResize(
    tableId: string,
    leftKey: TableColumnConfig['key'],
    rightKey: TableColumnConfig['key'],
    startClientX: number
  ) {
    const targetTable = elements.find((e) => e.id === tableId && e.columns);
    if (!targetTable?.columns) return;
    const visCols = targetTable.columns.filter((c) => c.visible);
    const leftCol = visCols.find((c) => c.key === leftKey);
    const rightCol = visCols.find((c) => c.key === rightKey);
    if (!leftCol || !rightCol) return;

    const leftInit = leftCol.widthMm || 15;
    const rightInit = rightCol.widthMm || 15;
    const totalColW = visCols.reduce((sum, c) => sum + (c.widthMm || 15), 0) || targetTable.w || 180;
    const mmPerPx = (totalColW / Math.max(20, targetTable.w)) / (PX_PER_MM * zoom);
    const MIN_MM = 6;

    setResizingCol(true);
    let latestElements = elements;

    function onMove(ev: PointerEvent) {
      const rawDeltaMm = (ev.clientX - startClientX) * mmPerPx;
      const clampedDelta = Math.round(Math.max(MIN_MM - leftInit, Math.min(rightInit - MIN_MM, rawDeltaMm)) * 2) / 2;
      const nextLeft = Math.round((leftInit + clampedDelta) * 2) / 2;
      const nextRight = Math.round((rightInit - clampedDelta) * 2) / 2;
      latestElements = latestElements.map((el) =>
        el.id === tableId && el.columns
          ? {
              ...el,
              columns: el.columns.map((c) => {
                if (c.key === leftKey) return { ...c, widthMm: nextLeft };
                if (c.key === rightKey) return { ...c, widthMm: nextRight };
                return c;
              }),
            }
          : el
      );
      setElements(latestElements);
    }
    function onUp() {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      setResizingCol(false);
      commitElements(latestElements);
    }
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp, { once: true });
    window.addEventListener('pointercancel', onUp, { once: true });
  }

  function startFooterLineDrag(startClientY: number) {
    const startFooter = tpl.footerHeightMm;
    function onMove(ev: PointerEvent) {
      const deltaMm = (startClientY - ev.clientY) / (PX_PER_MM * zoom);
      const nextH = Math.max(0, Math.min(60, Math.round((startFooter + deltaMm) * 2) / 2));
      setTpl((t) => ({ ...t, footerHeightMm: nextH }));
    }
    function onUp() {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    }
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp, { once: true });
    window.addEventListener('pointercancel', onUp, { once: true });
  }

  function handleExportCurrent() {
    const safeName = (tpl.name || '打印模板').replace(/[\\/:*?"<>|]/g, '_');
    const payload = {
      format: 'JH-ERP-PRINT-TEMPLATE',
      version: 1,
      exportedAt: new Date().toISOString(),
      templates: [
        {
          name: tpl.name,
          docType: tpl.docType,
          paperType: tpl.paperType,
          widthMm: tpl.widthMm,
          heightMm: tpl.heightMm,
          marginTop: tpl.marginTop,
          marginBottom: tpl.marginBottom,
          marginLeft: tpl.marginLeft,
          marginRight: tpl.marginRight,
          repeatHeader: tpl.repeatHeader,
          repeatFooter: tpl.repeatFooter,
          footerHeightMm: tpl.footerHeightMm,
          layoutJson: { elements },
        },
      ],
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `打印模板-${safeName}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  async function handleSave(saveAsNew = false) {
    setSaving(true);
    try {
      const baseName = (tpl.name || '').trim() || `${DOC_TYPE_LABELS[tpl.docType]}自定义模板`;
      const finalName = saveAsNew ? `${baseName.slice(0, 72)} (副本)` : baseName.slice(0, 80);
      const safeNum = (v: unknown, fallback: number, min: number, max: number) => {
        const n = Number(v);
        if (!Number.isFinite(n)) return fallback;
        return Math.max(min, Math.min(max, n));
      };
      const payload = {
        name: finalName,
        docType: tpl.docType,
        isDefault: saveAsNew ? false : Boolean(tpl.isDefault),
        paperType: tpl.paperType || 'HALF',
        widthMm: safeNum(tpl.widthMm, 241, 20, 600),
        heightMm: safeNum(tpl.heightMm, 140, 20, 1000),
        marginTop: safeNum(tpl.marginTop, 5, 0, 150),
        marginBottom: safeNum(tpl.marginBottom, 6, 0, 150),
        marginLeft: safeNum(tpl.marginLeft, 5, 0, 150),
        marginRight: safeNum(tpl.marginRight, 5, 0, 150),
        repeatHeader: Boolean(tpl.repeatHeader),
        repeatFooter: Boolean(tpl.repeatFooter),
        footerHeightMm: safeNum(tpl.footerHeightMm, 8, 0, 150),
        layoutJson: { elements: JSON.parse(JSON.stringify(elements)) },
      };
      const url = saveAsNew || !tpl.id ? '/api/print-templates' : `/api/print-templates/${tpl.id}`;
      const method = saveAsNew || !tpl.id ? 'POST' : 'PATCH';
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        appAlert(data.error || `保存模板失败 (HTTP ${res.status})`);
        return;
      }
      setTpl(data.template);
      onSaved(data.template);
      appAlert(saveAsNew ? `已另存为新模板「${data.template.name}」` : '打印模板保存成功！');
    } catch (err) {
      appAlert(err instanceof Error ? `保存异常：${err.message}` : '网络或服务异常，打印模板保存失败');
    } finally {
      setSaving(false);
    }
  }

  const snapStepMm = snapGrid ? 2 : 0.5;
  const selectedCol = tableElement?.columns?.find((c) => c.key === selectedColKey) || null;

  function startElementPointer(e: React.PointerEvent<HTMLElement>, id: string, resize = false, corner = 'se') {
    if (editingTextId || resizingCol || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const hit = elements.find((item) => item.id === id);
    if (!hit) return;
    const movingIds = !resize && e.shiftKey
      ? (selectedIds.includes(id) ? selectedIds : [...selectedIds, id])
      : !resize && selectedIds.includes(id) ? selectedIds : [id];
    setSelectedIds(movingIds);
    const initial = elements.map((item) => ({ ...item }));
    const selected = initial.filter((item) => movingIds.includes(item.id));
    const startX = e.clientX;
    const startY = e.clientY;
    const scale = PX_PER_MM * zoom;
    let latest = initial;
    const snap = (v: number) => Math.round(v / snapStepMm) * snapStepMm;
    const onMove = (ev: PointerEvent) => {
      const dx = (ev.clientX - startX) / scale;
      const dy = (ev.clientY - startY) / scale;
      if (resize) {
        const base = selected[0];
        const right = corner.includes('e');
        const bottom = corner.includes('s');
        let x = base.x, y = base.y, w = base.w, h = base.h;
        if (right) w = Math.max(4, base.w + dx); else { w = Math.max(4, base.w - dx); x = base.x + base.w - w; }
        if (bottom) h = Math.max(2, base.h + dy); else { h = Math.max(2, base.h - dy); y = base.y + base.h - h; }
        if (snapGrid) {
          if (right) w = Math.max(4, snap(w)); else x = snap(x);
          if (bottom) h = Math.max(2, snap(h)); else y = snap(y);
        }
        const maxX = Math.max(0, tpl.widthMm - 4);
        const maxY = Math.max(0, tpl.heightMm - 2);
        if (right) {
          x = Math.max(0, Math.min(maxX, x));
          w = Math.max(4, Math.min(w, tpl.widthMm - x));
        } else {
          x = Math.max(0, Math.min(maxX, base.x + base.w - 4, x));
          w = Math.max(4, Math.min(base.x + base.w - x, tpl.widthMm - x));
        }
        if (bottom) {
          y = Math.max(0, Math.min(maxY, y));
          h = Math.max(2, Math.min(h, tpl.heightMm - y));
        } else {
          y = Math.max(0, Math.min(maxY, base.y + base.h - 2, y));
          h = Math.max(2, Math.min(base.y + base.h - y, tpl.heightMm - y));
        }
        latest = initial.map((item) => item.id === id ? { ...item, x, y, w, h } : item);
      } else {
        const minDx = Math.max(...selected.map((item) => -item.x));
        const maxDx = Math.min(...selected.map((item) => tpl.widthMm - item.x - item.w));
        const minDy = Math.max(...selected.map((item) => -item.y));
        const maxDy = Math.min(...selected.map((item) => tpl.heightMm - item.y - item.h));
        let moveX = Math.max(minDx, Math.min(maxDx, dx));
        let moveY = Math.max(minDy, Math.min(maxDy, dy));
        if (snapGrid) { moveX = snap(moveX); moveY = snap(moveY); }
        latest = initial.map((item) => movingIds.includes(item.id) ? { ...item, x: Math.max(0, Math.min(tpl.widthMm - item.w, item.x + moveX)), y: Math.max(0, Math.min(tpl.heightMm - item.h, item.y + moveY)) } : item);
      }
      setElements(latest);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      commitElements(latest);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp, { once: true });
    window.addEventListener('pointercancel', onUp, { once: true });
  }


  return (
    <div className="fixed inset-0 z-50 bg-[#e8edf3] flex flex-col overflow-hidden select-none">
      {/* 顶部轻量格式栏 */}
      <header className="h-12 bg-white border-b border-slate-200 px-3 flex items-center justify-between gap-2 text-xs shrink-0">
        <div className="flex items-center gap-2">
          <span className="px-2 py-0.5 rounded-sm bg-brand-50 text-brand-700 font-semibold whitespace-nowrap">
            {DOC_TYPE_LABELS[tpl.docType]}
          </span>
          <input
            value={tpl.name}
            onChange={(e) => setTpl({ ...tpl, name: e.target.value })}
            className="h-8 w-32 px-2 border border-slate-300 rounded-sm font-medium focus:border-brand-500 focus:outline-hidden"
            placeholder="模板名称"
          />
          <label className="inline-flex items-center gap-1 cursor-pointer text-slate-600 whitespace-nowrap">
            <input
              type="checkbox"
              checked={tpl.isDefault}
              onChange={(e) => setTpl({ ...tpl, isDefault: e.target.checked })}
              className="accent-brand-500"
            />
            <span>默认</span>
          </label>
        </div>

        {/* 中间快捷排版与缩放 */}
        <div className="flex items-center gap-1 overflow-x-auto">
          <button type="button" onClick={undo} disabled={histIdx <= 0} title="撤销 (Ctrl+Z)" className="p-1.5 rounded-sm hover:bg-slate-100 disabled:opacity-30">
            <Undo2 className="w-4 h-4" />
          </button>
          <button type="button" onClick={redo} disabled={histIdx >= history.length - 1} title="重做 (Ctrl+Y)" className="p-1.5 rounded-sm hover:bg-slate-100 disabled:opacity-30">
            <Redo2 className="w-4 h-4" />
          </button>
          <span className="w-px h-4 bg-slate-200 mx-1" />

          <select
            value={primarySelected?.fontSize || 9}
            disabled={selectedIds.length === 0}
            onChange={(e) => updateSelectedProps({ fontSize: Number(e.target.value) })}
            className="h-7 px-1.5 border border-slate-200 rounded-sm bg-white disabled:opacity-40"
          >
            {[7.5, 8, 8.5, 9, 10, 11, 12, 14, 16, 18, 22].map((sz) => (
              <option key={sz} value={sz}>{sz}pt</option>
            ))}
          </select>

          <select
            value={primarySelected?.fontFamily || 'Microsoft YaHei'}
            disabled={selectedIds.length === 0}
            onChange={(e) => updateSelectedProps({ fontFamily: e.target.value })}
            className="h-7 px-1.5 border border-slate-200 rounded-sm bg-white disabled:opacity-40"
          >
            <option value="Microsoft YaHei">微软雅黑</option>
            <option value="SimSun">宋体 (针打推荐)</option>
            <option value="SimHei">黑体</option>
          </select>

          <button type="button" disabled={selectedIds.length === 0} onClick={() => updateSelectedProps({ bold: !primarySelected?.bold })} className={`p-1.5 rounded-sm disabled:opacity-30 ${primarySelected?.bold ? 'bg-brand-50 text-brand-600' : 'hover:bg-slate-100'}`} title="加粗">
            <Bold className="w-4 h-4" />
          </button>
          <button type="button" disabled={selectedIds.length === 0} onClick={() => updateSelectedProps({ underline: !primarySelected?.underline })} className={`p-1.5 rounded-sm disabled:opacity-30 ${primarySelected?.underline ? 'bg-brand-50 text-brand-600' : 'hover:bg-slate-100'}`} title="下划线">
            <Underline className="w-4 h-4" />
          </button>

          <span className="w-px h-4 bg-slate-200 mx-1" />
          {(['left', 'center', 'right'] as const).map((al) => {
            const Icon = al === 'left' ? AlignLeft : al === 'center' ? AlignCenter : AlignRight;
            return (
              <button key={al} type="button" disabled={selectedIds.length === 0} onClick={() => updateSelectedProps({ align: al })} className={`p-1.5 rounded-sm disabled:opacity-30 ${primarySelected?.align === al ? 'bg-brand-50 text-brand-600' : 'hover:bg-slate-100'}`}>
                <Icon className="w-4 h-4" />
              </button>
            );
          })}

          {selectedIds.length >= 2 && (
            <>
              <button type="button" onClick={() => alignSelectedBatch('left')} title="多选左对齐" className="p-1.5 rounded-sm bg-brand-50 text-brand-600">
                <AlignHorizontalJustifyStart className="w-4 h-4" />
              </button>
              <button type="button" onClick={() => alignSelectedBatch('top')} title="多选顶对齐" className="p-1.5 rounded-sm bg-brand-50 text-brand-600">
                <AlignVerticalJustifyStart className="w-4 h-4" />
              </button>
            </>
          )}

          <span className="w-px h-4 bg-slate-200 mx-1" />
          <select
            value={zoom}
            onChange={(e) => setZoom(Number(e.target.value))}
            title="画布显示比例（不影响实际打印毫米尺寸）"
            className="h-7 px-1.5 border border-slate-200 rounded-sm bg-white"
          >
            <option value={0.75}>75%</option>
            <option value={1}>100% (1:1)</option>
            <option value={1.25}>125%</option>
          </select>

          <button
            type="button"
            onClick={() => setSnapGrid((v) => !v)}
            className={`flex items-center gap-1 px-2 py-1 rounded-sm border whitespace-nowrap ${
              snapGrid ? 'border-brand-500 bg-brand-50 text-brand-700' : 'border-slate-200 text-slate-600'
            }`}
          >
            <Grid className="w-3.5 h-3.5" /> 网格
          </button>

          <button type="button" disabled={selectedIds.length === 0} onClick={deleteSelected} title="删除选中元素 (Delete)" className="p-1.5 rounded-sm text-red-500 hover:bg-red-50 disabled:opacity-30">
            <Trash2 className="w-4 h-4" />
          </button>
        </div>

        {/* 右侧操作按钮 */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button type="button" onClick={() => setShowPreview(true)} className="px-2.5 py-1.5 rounded-sm border border-slate-300 hover:border-brand-500 flex items-center gap-1">
            <Eye className="w-3.5 h-3.5" /> 预览
          </button>
          <button type="button" onClick={handleExportCurrent} title="导出当前模板 (.json) 分享给他人使用" className="px-2.5 py-1.5 rounded-sm border border-slate-300 hover:border-brand-500 flex items-center gap-1">
            <Download className="w-3.5 h-3.5" /> 导出
          </button>
          <button type="button" disabled={saving} onClick={() => handleSave(true)} className="px-2.5 py-1.5 rounded-sm border border-slate-300 hover:border-brand-500 flex items-center gap-1">
            <CopyPlus className="w-3.5 h-3.5" /> 另存为
          </button>
          <button type="button" disabled={saving} onClick={() => handleSave(false)} className="px-3.5 py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white font-medium flex items-center gap-1">
            <Save className="w-3.5 h-3.5" /> {saving ? '保存中' : '保存'}
          </button>
          <button type="button" onClick={onClose} className="p-1.5 rounded-sm hover:bg-slate-100 text-slate-500">
            <X className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* 三栏极简主体 */}
      <div className="flex-1 flex min-h-0">
        {/* 左栏：元素与字段库 */}
        <aside className="w-52 bg-white border-r border-slate-200 overflow-y-auto p-3 space-y-3.5 text-xs shrink-0">
          <div className="text-[11px] text-slate-400">点击或拖拽字段到中间画布</div>

          <div className="space-y-1.5">
            <div className="font-semibold text-slate-700">核心组件</div>
            <button
              type="button"
              onClick={addTableElement}
              className="w-full py-2 px-2 rounded-sm border border-brand-300 bg-brand-50/60 hover:bg-brand-50 text-brand-700 font-medium flex items-center justify-center gap-1.5"
            >
              <Table2 className="w-4 h-4" /> 商品明细表
            </button>
          </div>

          {PALETTE_GROUPS.map((group) => (
            <div key={group.title} className="space-y-1.5">
              <div className="font-semibold text-slate-700">{group.title}</div>
              <div className="grid grid-cols-2 gap-1.5">
                {group.items.map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    draggable
                    onDragStart={(e) => e.dataTransfer.setData('application/erp-field', JSON.stringify(item))}
                    onClick={() => addField(item)}
                    className="px-1.5 py-1.5 rounded-sm border border-slate-200 bg-slate-50 hover:border-brand-500 hover:bg-brand-50/40 text-slate-700 text-[11px] truncate flex items-center justify-center gap-1"
                    title={`点击或拖拽添加「${item.label}」`}
                  >
                    {item.type === 'text' && group.title === '基础工具' && <Type className="w-3 h-3 shrink-0" />}
                    {item.type === 'image' && <ImageIcon className="w-3 h-3 shrink-0" />}
                    {item.type === 'rect' && <Square className="w-3 h-3 shrink-0" />}
                    {(item.type === 'line_h' || item.type === 'line_v') && <Minus className="w-3 h-3 shrink-0" />}
                    <span className="truncate">{item.label}</span>
                  </button>
                ))}
              </div>
            </div>
          ))}
        </aside>

        {/* 中栏：1:1 毫米级画布（使用 block + overflow-auto + mx-auto w-fit 彻底防止任何分辨率下裁切） */}
        <main
          className="flex-1 overflow-auto p-6 relative"
          onClick={() => {
            setSelectedIds([]);
            setEditingTextId(null);
          }}
        >
          <CspStyled as="div"
            className="mx-auto w-fit"
            cssStyle={{
              width: `${mmToPx(tpl.widthMm) * zoom}px`,
              height: `${mmToPx(tpl.heightMm) * zoom}px`,
            }}
          >
            <CspStyled as="div"
              ref={canvasRef}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const raw = e.dataTransfer.getData('application/erp-field');
                if (!raw || !canvasRef.current) return;
                const field = JSON.parse(raw) as PaletteField;
                const rect = canvasRef.current.getBoundingClientRect();
                const xMm = pxToMm((e.clientX - rect.left) / zoom);
                const yMm = pxToMm((e.clientY - rect.top) / zoom);
                addField(field, xMm, yMm);
              }}
              className="relative bg-white shadow-xl border border-slate-300 origin-top-left"
              cssStyle={{
                width: `${mmToPx(tpl.widthMm)}px`,
                height: `${mmToPx(tpl.heightMm)}px`,
                transform: `scale(${zoom})`,
                backgroundImage: snapGrid ? `radial-gradient(#cbd5e1 1px, transparent 1px)` : undefined,
                backgroundSize: snapGrid ? `${mmToPx(2)}px ${mmToPx(2)}px` : undefined,
              }}
            >
              {/* 针式连续纸 14mm 两侧定位孔撕边装饰（一等分 / 二等分 / 三等分） */}
              {(tpl.paperType === 'HALF' || tpl.paperType === 'FULL' || tpl.paperType === 'THIRD') && (
                <>
                  <CspStyled as="div"
                    className="pointer-events-none absolute top-0 bottom-0 left-0 border-r border-dashed border-slate-300 flex flex-col justify-between items-center py-3"
                    cssStyle={{ width: `${mmToPx(14)}px` }}
                  >
                    {Array.from({ length: tpl.paperType === 'FULL' ? 20 : tpl.paperType === 'THIRD' ? 7 : 10 }).map((_, i) => (
                      <span key={i} className="w-3 h-3 rounded-full bg-slate-200 border border-slate-300" />
                    ))}
                  </CspStyled>
                  <CspStyled as="div"
                    className="pointer-events-none absolute top-0 bottom-0 right-0 border-l border-dashed border-slate-300 flex flex-col justify-between items-center py-3"
                    cssStyle={{ width: `${mmToPx(14)}px` }}
                  >
                    {Array.from({ length: tpl.paperType === 'FULL' ? 20 : tpl.paperType === 'THIRD' ? 7 : 10 }).map((_, i) => (
                      <span key={i} className="w-3 h-3 rounded-full bg-slate-200 border border-slate-300" />
                    ))}
                  </CspStyled>
                </>
              )}

              {/* 页边距虚线安全区（针式纸自动以两侧 14mm 孔边为基准，左 5 / 右 5 即左右对称居中） */}
              <CspStyled as="div"
                className="pointer-events-none absolute border border-dashed border-brand-300/80"
                cssStyle={{
                  top: `${mmToPx(tpl.marginTop)}px`,
                  bottom: `${mmToPx(tpl.marginBottom)}px`,
                  left: `${mmToPx((tpl.paperType === 'HALF' || tpl.paperType === 'FULL' || tpl.paperType === 'THIRD' ? 14 : 0) + tpl.marginLeft)}px`,
                  right: `${mmToPx((tpl.paperType === 'HALF' || tpl.paperType === 'FULL' || tpl.paperType === 'THIRD' ? 14 : 0) + tpl.marginRight)}px`,
                }}
              />

              {/* 可直接上下拖动的页脚分隔线 */}
              <CspStyled as="div"
                onMouseDown={(e) => {
                  e.stopPropagation();
                  startFooterLineDrag(e.clientY);
                }}
                cssStyle={{ bottom: `${mmToPx(tpl.footerHeightMm)}px` }}
                className="absolute left-2 right-2 border-t border-dashed border-amber-500 cursor-ns-resize z-10 flex justify-end"
              >
                <span className="text-[10px] bg-amber-50 text-amber-700 border border-amber-300 px-1.5 -mt-2.5 rounded-sm">
                  页脚分隔线 ({tpl.footerHeightMm}mm)
                </span>
              </CspStyled>

              {/* 画布元素 */}
              {elements.map((el) => {
                const isSelected = selectedIds.includes(el.id);
                const visibleCols = (el.columns || []).filter((c) => c.visible);
                const previewRows = el.fixedRowsEnabled ? Math.min(8, Math.max(1, el.fixedRows || 6)) : 2;
                const rowHpx = mmToPx(Math.max(4.5, el.rowHeightMm || 6.5));

                return (
                  <CspStyled as="div"
                    key={el.id}
                    onPointerDown={(e) => startElementPointer(e, el.id)}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (e.shiftKey) {
                        setSelectedIds((prev) =>
                          prev.includes(el.id) ? prev.filter((id) => id !== el.id) : [...prev, el.id]
                        );
                      } else {
                        setSelectedIds([el.id]);
                      }
                    }}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      if (el.type === 'text') setEditingTextId(el.id);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setSelectedIds([el.id]);
                      setContextMenu({ x: e.clientX, y: e.clientY, elementId: el.id });
                    }}
                    cssStyle={{
                      position: 'absolute',
                      left: `${mmToPx(el.x)}px`,
                      top: `${mmToPx(el.y)}px`,
                      width: `${mmToPx(el.w)}px`,
                      height: `${mmToPx(el.h)}px`,
                      overflow: el.type === 'table' ? 'visible' : undefined,
                      zIndex: el.zIndex ?? (el.type === 'table' ? 10 : 20),
                    }}
                    className={`cursor-move ${isSelected ? 'ring-1 ring-brand-500 bg-brand-50/15' : 'hover:ring-1 hover:ring-brand-300'}`}
                  >
                    {isSelected && selectedIds.length === 1 && (['nw', 'ne', 'sw', 'se'] as const).map((corner) => (
                      <CspStyled as="span" key={corner} onPointerDown={(e) => startElementPointer(e, el.id, true, corner)}
                        className={`absolute z-30 w-2 h-2 bg-white border border-brand-600 rounded-full ${corner === 'nw' ? '-left-1 -top-1 cursor-nwse-resize' : corner === 'ne' ? '-right-1 -top-1 cursor-nesw-resize' : corner === 'sw' ? '-left-1 -bottom-1 cursor-nesw-resize' : '-right-1 -bottom-1 cursor-nwse-resize'}`} />
                    ))}
                    {el.type === 'text' && (
                      editingTextId === el.id ? (
                        <input
                          autoFocus
                          value={el.text || ''}
                          onBlur={() => setEditingTextId(null)}
                          onKeyDown={(e) => e.key === 'Enter' && setEditingTextId(null)}
                          onChange={(e) =>
                            commitElements(elements.map((item) => (item.id === el.id ? { ...item, text: e.target.value } : item)))
                          }
                          className="w-full h-full px-1 bg-white border border-brand-500 text-xs outline-hidden"
                        />
                      ) : (
                        <CspStyled as="div"
                          cssStyle={{
                            fontSize: `${el.fontSize || 9}pt`,
                            fontFamily: el.fontFamily || 'Microsoft YaHei',
                            fontWeight: el.bold ? 700 : 400,
                            textDecoration: el.underline ? 'underline' : 'none',
                            textAlign: el.align || 'left',
                            lineHeight: 1.25,
                          }}
                          className="w-full h-full overflow-hidden whitespace-pre-wrap text-slate-900"
                        >
                          {el.text}
                        </CspStyled>
                      )
                    )}

                    {el.type === 'image' && (
                      <div className="w-full h-full border border-dashed border-slate-400/70 bg-transparent flex items-center justify-center text-[10px] text-slate-500">
                        {el.imageUrl && !el.imageUrl.startsWith('{{') ? (
                          <Image src={el.imageUrl} alt="图片" width={Math.max(1, Math.round(mmToPx(el.w)))} height={Math.max(1, Math.round(mmToPx(el.h)))} unoptimized className="w-full h-full object-contain" />
                        ) : el.imageUrl === '{{shop_logo}}' && shopLogoUrl ? (
                          <Image src={shopLogoUrl} alt="店铺Logo" width={Math.max(1, Math.round(mmToPx(el.w)))} height={Math.max(1, Math.round(mmToPx(el.h)))} unoptimized className="w-full h-full object-contain" />
                        ) : el.imageUrl === '{{shop_stamp}}' && shopStampUrl ? (
                          <Image src={shopStampUrl} alt="印章" width={Math.max(1, Math.round(mmToPx(el.w)))} height={Math.max(1, Math.round(mmToPx(el.h)))} unoptimized className="w-full h-full object-contain opacity-85" />
                        ) : (
                          <span className="bg-slate-50/90 px-1.5 py-0.5 rounded-sm">{el.imageUrl === '{{shop_logo}}' ? '店铺Logo' : '右键可置顶/置底 · 右侧上传图片'}</span>
                        )}
                      </div>
                    )}

                    {el.type === 'rect' && <div className="w-full h-full border border-slate-900" />}
                    {el.type === 'line_h' && <div className="w-full border-t border-slate-900 mt-1" />}
                    {el.type === 'line_v' && <div className="h-full border-l border-slate-900 ml-1" />}

                    {/* 商品明细表：干净渲染，点击表头选中列，拖动表头竖线改列宽（不再遮挡上方客户行！） */}
                    {el.type === 'table' && (
                      <CspStyled as="div"
                        className="w-full"
                        cssStyle={{
                          fontSize: `${el.fontSize || 8.5}pt`,
                          fontFamily: el.fontFamily || '"Microsoft YaHei", "PingFang SC", sans-serif',
                          lineHeight: 1.2,
                        }}
                      >
                        <table className="w-full border-collapse table-fixed">
                          <thead>
                            <CspStyled as="tr" cssStyle={{ height: `${rowHpx}px`, backgroundColor: 'rgba(248, 250, 252, 0.72)' }}>
                              {visibleCols.map((col, colIdx) => {
                                const totalColW = visibleCols.reduce((sum, c) => sum + (c.widthMm || 15), 0) || 1;
                                const nextCol = visibleCols[colIdx + 1];
                                return (
                                  <CspStyled as="th"
                                    key={col.key}
                                    onClick={() => setSelectedColKey(col.key)}
                                    cssStyle={{ width: `${((col.widthMm || 15) / totalColW) * 100}%` }}
                                    className={`border border-slate-800 px-1 relative font-semibold text-center ${
                                      selectedColKey === col.key ? 'bg-brand-100 text-brand-800' : ''
                                    }`}
                                  >
                                    {col.label}
                                    {nextCol && (
                                      <span
                                        onPointerDown={(e) => {
                                          e.preventDefault();
                                          e.stopPropagation();
                                          startColumnResize(el.id, col.key, nextCol.key, e.clientX);
                                        }}
                                        title="左右拖动调整相邻两列宽度（其他列不动）"
                                        className="absolute -right-1 top-0 bottom-0 w-2 z-20 cursor-col-resize hover:bg-brand-500/60"
                                      />
                                    )}
                                  </CspStyled>
                                );
                              })}
                            </CspStyled>
                          </thead>
                          <tbody>
                            {Array.from({ length: previewRows }).map((_, rIdx) => (
                              <CspStyled as="tr" key={rIdx} cssStyle={{ height: `${rowHpx}px` }}>
                                {visibleCols.map((col) => (
                                  <td
                                    key={col.key}
                                    className={`${el.showAllBorders === false ? '' : 'border border-slate-800'} px-1 text-center text-slate-400`}
                                  >
                                    {rIdx === 0 ? `#${col.label}` : ''}
                                  </td>
                                ))}
                              </CspStyled>
                            ))}
                            {(() => {
                              const amtIdx = visibleCols.findIndex((c) => c.key === 'amount');
                              const targetIdx = amtIdx >= 0 ? amtIdx : Math.max(0, visibleCols.length - 1);
                              const leftSpan = Math.max(1, targetIdx);
                              const rightSpan = Math.max(0, visibleCols.length - 1 - targetIdx);
                              const borderCls = el.showAllBorders === false ? '' : 'border border-slate-800';
                              return (
                                <>
                                  {el.showPageSubtotal && (
                                    <CspStyled as="tr" cssStyle={{ height: `${rowHpx}px` }}>
                                      <td colSpan={leftSpan} className={`${borderCls} px-1.5 text-slate-700 font-semibold`}>
                                        本页小计
                                      </td>
                                      <td className={`${borderCls} px-1 text-right font-mono font-semibold text-slate-700`}>
                                        ¥#本页小计
                                      </td>
                                      {rightSpan > 0 && <td colSpan={rightSpan} className={borderCls} />}
                                    </CspStyled>
                                  )}
                                  {el.showTotalRow !== false && (
                                    <CspStyled as="tr" cssStyle={{ height: `${rowHpx}px` }}>
                                      <td colSpan={leftSpan} className={`${borderCls} px-1.5 font-bold text-slate-800`}>
                                        {el.showUpperTotal ? '合计（金额大写）：人民币大写金额' : '合计'}
                                      </td>
                                      <td className={`${borderCls} px-1 text-right font-mono font-bold text-slate-800`}>
                                        ¥#合计金额
                                      </td>
                                      {rightSpan > 0 && <td colSpan={rightSpan} className={borderCls} />}
                                    </CspStyled>
                                  )}
                                </>
                              );
                            })()}
                          </tbody>
                        </table>
                      </CspStyled>
                    )}
                  </CspStyled>
                );
              })}

            </CspStyled>
          </CspStyled>
        </main>

        {/* 右栏：上下文切换「表格设置」（对标图7）与「打印设置」（纸张/边距/换页） */}
        <aside className="w-64 bg-white border-l border-slate-200 flex flex-col text-xs shrink-0">
          <div className="grid grid-cols-2 border-b border-slate-200 shrink-0">
            <button
              type="button"
              onClick={() => setRightTab('paper')}
              className={`py-2.5 font-semibold text-center ${
                rightTab === 'paper' ? 'text-brand-600 border-b-2 border-brand-500 bg-brand-50/30' : 'text-slate-500'
              }`}
            >
              打印设置
            </button>
            <button
              type="button"
              onClick={() => setRightTab('table')}
              className={`py-2.5 font-semibold text-center ${
                rightTab === 'table' ? 'text-brand-600 border-b-2 border-brand-500 bg-brand-50/30' : 'text-slate-500'
              }`}
            >
              表格设置
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-4 space-y-4">
            {rightTab === 'paper' ? (
              <>
                {/* 1. 纸张类型与宽高微调 */}
                <div className="space-y-2">
                  <label className="block text-slate-700 font-semibold">纸张类型</label>
                  <select
                    value={tpl.paperType}
                    onChange={(e) => {
                      const pt = e.target.value as PrintPaperType;
                      const preset = PAPER_PRESETS[pt];
                      setTpl((prev) => ({
                        ...prev,
                        paperType: pt,
                        widthMm: preset.widthMm,
                        heightMm: preset.heightMm,
                        marginTop: preset.marginTop,
                        marginBottom: preset.marginBottom,
                        marginLeft: preset.marginLeft,
                        marginRight: preset.marginRight,
                      }));
                    }}
                    className="w-full h-8 px-2 border border-slate-300 rounded-sm bg-white"
                  >
                    {Object.entries(PAPER_PRESETS).map(([k, v]) => (
                      <option key={k} value={k}>{v.label}</option>
                    ))}
                  </select>
                  <div className="grid grid-cols-2 gap-2 pt-1">
                    <label className="space-y-1">
                      <span className="text-[11px] text-slate-500">宽 (mm)</span>
                      <input
                        type="number"
                        value={tpl.widthMm}
                        onChange={(e) => setTpl({ ...tpl, widthMm: Number(e.target.value) || 210 })}
                        className="w-full min-w-0 h-7 px-2 border border-slate-300 rounded-sm text-center font-mono"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-[11px] text-slate-500">高 (mm)</span>
                      <input
                        type="number"
                        value={tpl.heightMm}
                        onChange={(e) => setTpl({ ...tpl, heightMm: Number(e.target.value) || 139 })}
                        className="w-full min-w-0 h-7 px-2 border border-slate-300 rounded-sm text-center font-mono"
                      />
                    </label>
                  </div>
                </div>

                {/* 2. 上下左右页边距 (mm) — 修复挤压溢出 */}
                <div className="space-y-2 pt-3 border-t border-slate-100">
                  <div className="text-slate-700 font-semibold">页边距 (mm)</div>
                  <div className="grid grid-cols-2 gap-2.5">
                    {([
                      ['marginTop', '上'],
                      ['marginBottom', '下'],
                      ['marginLeft', '左'],
                      ['marginRight', '右'],
                    ] as const).map(([key, lbl]) => (
                      <label key={key} className="flex items-center gap-1.5 min-w-0">
                        <span className="w-4 text-slate-500 shrink-0">{lbl}</span>
                        <input
                          type="number"
                          min={0}
                          max={150}
                          step="0.5"
                          value={tpl[key]}
                          onChange={(e) => setTpl({ ...tpl, [key]: Number(e.target.value) || 0 })}
                          className="w-full min-w-0 h-7 px-1.5 border border-slate-300 rounded-sm font-mono text-center"
                        />
                      </label>
                    ))}
                  </div>
                </div>

                  {primarySelected?.type === 'image' && (
                    <div className="p-3 bg-brand-50/60 border border-brand-200 rounded-lg space-y-2.5">
                      <div className="font-semibold text-slate-800">图片 / 印章设置</div>
                      <div className="grid grid-cols-2 gap-2">
                        <label className="space-y-1">
                          <span className="text-[11px] text-slate-600">宽 (mm)</span>
                          <input
                            type="number"
                            step="0.5"
                            min={4}
                            max={tpl.widthMm}
                            value={primarySelected.w}
                            onChange={(ev) => {
                              const nextW = Math.max(4, Number(ev.target.value) || 4);
                              commitElements(
                                elements.map((item) =>
                                  item.id === primarySelected.id ? { ...item, w: nextW } : item
                                )
                              );
                            }}
                            className="w-full min-w-0 h-7 px-1.5 border border-slate-300 rounded-sm bg-white text-center font-mono"
                          />
                        </label>
                        <label className="space-y-1">
                          <span className="text-[11px] text-slate-600">高 (mm)</span>
                          <input
                            type="number"
                            step="0.5"
                            min={4}
                            max={tpl.heightMm}
                            value={primarySelected.h}
                            onChange={(ev) => {
                              const nextH = Math.max(4, Number(ev.target.value) || 4);
                              commitElements(
                                elements.map((item) =>
                                  item.id === primarySelected.id ? { ...item, h: nextH } : item
                                )
                              );
                            }}
                            className="w-full min-w-0 h-7 px-1.5 border border-slate-300 rounded-sm bg-white text-center font-mono"
                          />
                        </label>
                      </div>
                      <label className="block w-full text-center py-1.5 rounded-sm border border-brand-400 bg-white text-brand-600 hover:bg-brand-50 cursor-pointer font-medium">
                        {uploadingImg ? '上传中...' : '上传 / 更换图片'}
                        <input
                          type="file"
                          accept="image/*"
                          className="hidden"
                          onChange={(ev) => {
                            const f = ev.target.files?.[0];
                            if (f && primarySelected) handleUploadElementImage(primarySelected.id, f);
                            ev.target.value = '';
                          }}
                        />
                      </label>
                      <div className="grid grid-cols-2 gap-1.5">
                        <button
                          type="button"
                          onClick={() => bringToFront(primarySelected.id)}
                          className="py-1 rounded-sm border border-slate-300 bg-white hover:bg-slate-50 text-slate-700"
                        >
                          置于顶层
                        </button>
                        <button
                          type="button"
                          onClick={() => sendToBack(primarySelected.id)}
                          className="py-1 rounded-sm border border-slate-300 bg-white hover:bg-slate-50 text-slate-700"
                        >
                          置于底层
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-sm p-2.5 space-y-2 leading-4">
                    <div className="text-amber-700">
                      针式连续纸默认 <b>上 5 / 下 6 / 左 5 / 右 5</b> 即为居中参数：编辑器与预览均在定位孔内居中显示，实际出纸时自动套用 80 列针打物理补偿（等效左 2 / 右 42），A4 纸独立不受影响。
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        const preset = PAPER_PRESETS[tpl.paperType];
                        setTpl((prev) => ({
                          ...prev,
                          marginTop: preset.marginTop,
                          marginBottom: preset.marginBottom,
                          marginLeft: preset.marginLeft,
                          marginRight: preset.marginRight,
                        }));
                      }}
                      className="w-full py-1.5 rounded-sm bg-amber-500 hover:bg-amber-600 text-white font-medium"
                    >
                      恢复当前纸张默认居中边距
                    </button>
                  </div>

                {/* 3. 每页换页勾选 */}
                <div className="space-y-2.5 pt-3 border-t border-slate-100">
                  <div className="text-slate-700 font-semibold">每页设置</div>
                  <label className="flex items-start gap-2 cursor-pointer text-slate-700">
                    <input type="checkbox" checked={tpl.repeatHeader} onChange={(e) => setTpl({ ...tpl, repeatHeader: e.target.checked })} className="accent-brand-500 mt-0.5" />
                    <span>每页打印商品明细表上方信息</span>
                  </label>
                  <label className="flex items-start gap-2 cursor-pointer text-slate-700">
                    <input type="checkbox" checked={tpl.repeatFooter} onChange={(e) => setTpl({ ...tpl, repeatFooter: e.target.checked })} className="accent-brand-500 mt-0.5" />
                    <span>每页打印商品明细表下方信息</span>
                  </label>
                </div>
              </>
            ) : !tableElement ? (
              <div className="text-center text-slate-400 py-8 space-y-2">
                <div>当前画布还没有商品明细表</div>
                <button type="button" onClick={addTableElement} className="px-3 py-1.5 bg-brand-500 text-white rounded-sm">
                  添加商品明细表
                </button>
              </div>
            ) : (
              <>
                {/* 列名称与列宽度精确参数编辑（选中表头列后可直接改名与输入 mm 宽度） */}
                {selectedCol && (
                  <div className="space-y-2 pb-2.5 border-b border-slate-100">
                    <div className="space-y-1">
                      <label className="text-slate-500 text-[11px]">选中列名称</label>
                      <input
                        value={selectedCol.label}
                        onChange={(e) => {
                          const cols = (tableElement.columns || []).map((c) =>
                            c.key === selectedCol.key ? { ...c, label: e.target.value } : c
                          );
                          updateTable({ columns: cols });
                        }}
                        className="w-full h-7 px-2 border border-slate-300 rounded-sm"
                      />
                    </div>
                    <div className="flex items-center justify-between gap-2 bg-slate-50 p-2 rounded-sm border border-slate-200">
                      <label className="text-slate-600 text-[11px] font-medium">选中列宽度 (mm)</label>
                      <input
                        type="number"
                        step="0.5"
                        min={6}
                        max={200}
                        value={Number(selectedCol.widthMm || 15)}
                        onChange={(e) => {
                          const nextW = Math.max(6, Math.min(200, Number(e.target.value) || 6));
                          const cols = (tableElement.columns || []).map((c) =>
                            c.key === selectedCol.key ? { ...c, widthMm: nextW } : c
                          );
                          updateTable({ columns: cols });
                        }}
                        className="w-20 h-7 px-1.5 border border-slate-300 rounded-sm bg-white text-center font-mono"
                      />
                    </div>
                  </div>
                )}

                {/* 列设置（勾选显示列 + 上下排序，对标图7） */}
                <div className="space-y-1.5">
                  <div className="font-semibold text-slate-700">列设置</div>
                  <div className="space-y-1">
                    {(tableElement.columns || []).map((col, idx) => (
                      <div key={col.key} className="flex items-center justify-between py-1 px-1.5 rounded-sm hover:bg-slate-50">
                        <label className="inline-flex items-center gap-2 cursor-pointer flex-1 min-w-0">
                          <input
                            type="checkbox"
                            checked={col.visible}
                            onChange={(e) => {
                              const cols = (tableElement.columns || []).map((c) =>
                                c.key === col.key ? { ...c, visible: e.target.checked } : c
                              );
                              updateTable({ columns: cols });
                            }}
                            className="accent-brand-500"
                          />
                          <span onClick={() => setSelectedColKey(col.key)} className="truncate flex-1">{col.label}</span><span onClick={() => setSelectedColKey(col.key)} className="text-[10px] font-mono text-slate-400 mr-1">{col.widthMm}mm</span>
                        </label>
                        <div className="flex items-center gap-0.5 text-slate-400">
                          <button type="button" onClick={() => moveColumn(idx, -1)} className="p-0.5 hover:text-brand-600"><ArrowUp className="w-3 h-3" /></button>
                          <button type="button" onClick={() => moveColumn(idx, 1)} className="p-0.5 hover:text-brand-600"><ArrowDown className="w-3 h-3" /></button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* 表格设置（严格对标图7：小计 / 合计 / 大写 / 框线 / 固定行数和行高） */}
                <div className="space-y-2.5 pt-3 border-t border-slate-100">
                  <div className="font-semibold text-slate-700">表格设置</div>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" checked={Boolean(tableElement.showPageSubtotal)} onChange={(e) => updateTable({ showPageSubtotal: e.target.checked })} className="accent-brand-500" />
                    <span>打印本页小计</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" checked={tableElement.showTotalRow !== false} onChange={(e) => updateTable({ showTotalRow: e.target.checked })} className="accent-brand-500" />
                    <span>打印合计</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer pl-4">
                    <input type="checkbox" checked={Boolean(tableElement.showUpperTotal)} onChange={(e) => updateTable({ showUpperTotal: e.target.checked })} className="accent-brand-500" />
                    <span>打印合计金额大写</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer pl-4">
                    <input type="checkbox" checked={Boolean(tableElement.showSubtotalQty)} onChange={(e) => updateTable({ showSubtotalQty: e.target.checked })} className="accent-brand-500" />
                    <span>打印合计和小计数量</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" checked={tableElement.showAllBorders !== false} onChange={(e) => updateTable({ showAllBorders: e.target.checked })} className="accent-brand-500" />
                    <span>显示所有框线</span>
                  </label>

                  {/* 行高（不固定行数时同样可独立设置）与固定每页行数 */}
                  <div className="pt-1 space-y-2">
                    <div className="flex items-center justify-between gap-2 bg-slate-50 p-2 rounded-sm border border-slate-200">
                      <span className="text-[11px] text-slate-700 font-medium">表格行高 (mm)</span>
                      <input
                        type="number"
                        step="0.5"
                        min={4.5}
                        max={20}
                        value={tableElement.rowHeightMm ?? 6.5}
                        onChange={(e) => updateTable({ rowHeightMm: Math.max(4.5, Number(e.target.value) || 6.5) })}
                        className="w-20 h-7 px-1.5 border border-slate-300 rounded-sm bg-white text-center font-mono"
                      />
                    </div>

                    <label className="flex items-center gap-2 cursor-pointer font-medium text-brand-700">
                      <input
                        type="checkbox"
                        checked={Boolean(tableElement.fixedRowsEnabled)}
                        onChange={(e) =>
                          updateTable({
                            fixedRowsEnabled: e.target.checked,
                            fixedRows: tableElement.fixedRows || 6,
                          })
                        }
                        className="accent-brand-500"
                      />
                      <span>固定每页行数（不足补空行）</span>
                    </label>

                    {tableElement.fixedRowsEnabled && (
                      <div className="flex items-center justify-between gap-2 pl-4 bg-brand-50/50 p-2 rounded-sm border border-brand-100">
                        <span className="text-[11px] text-slate-600">每页行数</span>
                        <input
                          type="number"
                          min={1}
                          max={40}
                          value={tableElement.fixedRows ?? 6}
                          onChange={(e) => updateTable({ fixedRows: Math.max(1, Number(e.target.value) || 6) })}
                          className="w-20 h-7 px-1.5 border border-slate-300 rounded-sm bg-white text-center font-mono"
                        />
                      </div>
                    )}
                  </div>
                </div>
              </>
            )}
          </div>
        </aside>
      </div>

      {/* 画布元素右键菜单（复制 / 置于顶层 / 置于底层 / 删除，对标图 56） */}
      {contextMenu && (
        <CspStyled as="div"
          cssStyle={{ position: 'fixed', left: contextMenu.x, top: contextMenu.y, zIndex: 9999 }}
          onClick={(ev) => ev.stopPropagation()}
          className="w-28 bg-white rounded-md shadow-xl border border-slate-200 py-1 text-xs text-slate-700"
        >
          <button
            type="button"
            onClick={() => duplicateElement(contextMenu.elementId)}
            className="w-full text-left px-3 py-1.5 hover:bg-brand-50 hover:text-brand-600"
          >
            复制
          </button>
          <button
            type="button"
            onClick={() => bringToFront(contextMenu.elementId)}
            className="w-full text-left px-3 py-1.5 hover:bg-brand-50 hover:text-brand-600"
          >
            置于顶层
          </button>
          <button
            type="button"
            onClick={() => sendToBack(contextMenu.elementId)}
            className="w-full text-left px-3 py-1.5 hover:bg-brand-50 hover:text-brand-600"
          >
            置于底层
          </button>
          <div className="my-0.5 border-t border-slate-100" />
          <button
            type="button"
            onClick={() => {
              commitElements(elements.filter((item) => item.id !== contextMenu.elementId));
              setSelectedIds([]);
              setContextMenu(null);
            }}
            className="w-full text-left px-3 py-1.5 text-rose-600 hover:bg-rose-50"
          >
            删除
          </button>
        </CspStyled>
      )}

      {/* 预览弹窗 */}
      {showPreview && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <div className="bg-white rounded-lg shadow-2xl w-[96vw] max-w-[1060px] max-h-[92vh] flex flex-col overflow-hidden">
            <div className="px-4 py-2.5 bg-slate-800 text-white flex items-center justify-between text-xs shrink-0">
              <span>所见即所得打印预览（{tpl.name} · {tpl.widthMm}×{tpl.heightMm}mm）</span>
              <button type="button" onClick={() => setShowPreview(false)} className="hover:text-brand-200">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-6 bg-slate-200/80 overflow-auto flex-1">
              <div className="mx-auto w-fit">
                <PrintRenderer
                  template={{ ...tpl, layoutJson: { elements } }}
                  context={{ ...SAMPLE_PRINT_CONTEXT, shopLogoUrl, shopStampUrl }}
                  showTractorHoles={true}
                />
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
