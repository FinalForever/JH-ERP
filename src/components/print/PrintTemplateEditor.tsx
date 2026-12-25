'use client';
import { CspStyled } from '@/lib/csp-nonce';
import { EditorNumberInput } from '@/components/print/EditorNumberInput';


import { appAlert, appConfirm } from '@/lib/app-dialog';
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
  AlignHorizontalJustifyCenter,
  AlignHorizontalJustifyEnd,
  AlignVerticalJustifyStart,
  AlignVerticalJustifyCenter,
  AlignVerticalJustifyEnd,
  AlignHorizontalDistributeCenter,
  AlignVerticalDistributeCenter,
  Magnet,
  Ruler,
  ArrowUp,
  ArrowDown,
  Download,
  ArrowUpToLine,
  FoldVertical,
  ArrowDownToLine,
  RefreshCw,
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
  EDITOR_DYNAMIC_PREVIEW_ROWS,
  MIN_TABLE_ROW_HEIGHT_MM,
  ensureAllTableColumns,
  ensureA4SalesTableColumns,
  expandTableForFixedRows,
  isTableRowHeightFixed,
  isTableRowsFixed,
  summaryRowCells,
  syncDynamicTableLayout,
  tableRowHeightsMm,
  tableShowsTotalRow,
  cssFlexJustify,
  cssObjectPosition,
  elementVAlign,
  supportsContentVAlign,
  tableRowVAlign,
  type PrintVAlign,
  type TableRowKind,
} from '@/lib/print-template';
import { PrintRenderer } from './PrintRenderer';
import {
  alignRects,
  boundingRect,
  centerGroupOnPage,
  distributeRects,
  editorContentRect,
  handlesForType,
  resizeRect,
  snapMove,
  snapResize,
  type AlignMode,
  type GuideLine,
  type ResizeHandle,
  type UserGuides,
} from '@/lib/print-editor-geometry';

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

const RESIZE_HANDLE_CLASS: Record<ResizeHandle, string> = {
  nw: '-left-1 -top-1 cursor-nwse-resize',
  n: 'left-1/2 -ml-1 -top-1 cursor-ns-resize',
  ne: '-right-1 -top-1 cursor-nesw-resize',
  e: '-right-1 top-1/2 -mt-1 cursor-ew-resize',
  se: '-right-1 -bottom-1 cursor-nwse-resize',
  s: 'left-1/2 -ml-1 -bottom-1 cursor-ns-resize',
  sw: '-left-1 -bottom-1 cursor-nesw-resize',
  w: '-left-1 top-1/2 -mt-1 cursor-ew-resize',
};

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

function normalizeTableColumnsForEditor(
  template: Pick<PrintTemplateRecord, 'paperType' | 'docType'>,
  columns?: TableColumnConfig[],
  customAttrs?: Array<{ id: string; name: string; enabled?: boolean }>
): TableColumnConfig[] {
  if (template.paperType === 'A4' && template.docType === 'SALES_ORDER') {
    return ensureA4SalesTableColumns(columns, customAttrs);
  }
  return ensureAllTableColumns(columns, customAttrs);
}

export function PrintTemplateEditor({
  initialTemplate,
  shopLogoUrl,
  shopStampUrl,
  onClose,
  onSaved,
}: PrintTemplateEditorProps) {
  const [tpl, setTpl] = useState<PrintTemplateRecord>(() => initialTemplate);
  // 当前模板字段保持原样；不固定行数时表格框按当前行高字段收缩，下方内容紧随表格（与打印一致）
  const normalizedInit = syncDynamicTableLayout(
    initialTemplate,
    (initialTemplate.layoutJson?.elements || []).map((el) => el.type === 'table' ? { ...el, columns: normalizeTableColumnsForEditor(initialTemplate, el.columns) } : el)
  );
  const [elements, setElements] = useState<PrintElement[]>(normalizedInit);
  // v2.1.98：上传图片是异步的，完成后必须基于最新画布元素回写（旧闭包会把期间改动的元素覆盖掉）
  const elementsRef = useRef(elements);
  elementsRef.current = elements;
  const tplRef = useRef(tpl);
  tplRef.current = tpl;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // v2.2.30：合并 history 与 histIdx 为原子状态，避免异步回调（如上传图片）捕获过期 histIdx 截断历史栈导致撤销崩溃
  const [historyState, setHistoryState] = useState<{ stack: PrintElement[][]; idx: number }>(() => ({
    stack: [normalizedInit],
    idx: 0,
  }));
  const { stack: history, idx: histIdx } = historyState;

  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [editingTextId, setEditingTextId] = useState<string | null>(null);
  const [resizingCol, setResizingCol] = useState(false);
  const activeDragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => { activeDragCleanupRef.current?.(); activeDragCleanupRef.current = null; }, []);
  const [snapGrid, setSnapGrid] = useState(true);
  const [systemFonts, setSystemFonts] = useState<string[]>([]);
  const [hasDesktopFontsBridge, setHasDesktopFontsBridge] = useState(false);
  const [refreshingFonts, setRefreshingFonts] = useState(false);
  const loadSystemFonts = useCallback(async (refresh = false) => {
    const bridge = typeof window !== 'undefined'
      ? (window as unknown as { erpDesktop?: { getSystemFonts?: (opts?: { refresh?: boolean }) => Promise<{ ok?: boolean; fonts?: string[] }> } }).erpDesktop
      : null;
    if (!bridge?.getSystemFonts) return;
    if (mountedRef.current) setHasDesktopFontsBridge(true);
    if (refresh && mountedRef.current) setRefreshingFonts(true);
    try {
      const res = await (refresh ? bridge.getSystemFonts({ refresh: true }) : bridge.getSystemFonts());
      if (!mountedRef.current || !res?.ok || !Array.isArray(res.fonts)) return;
      const defaults = new Set(['JHPrint Sans SC', 'Microsoft YaHei', 'SimSun', 'NSimSun', 'SimHei', '微软雅黑', '宋体', '新宋体', '黑体']);
      setSystemFonts(res.fonts.filter((f) => typeof f === 'string' && f.trim() && !f.startsWith('@') && !defaults.has(f.trim())));
    } catch {
      // 忽略本机字体枚举异常
    } finally {
      if (refresh && mountedRef.current) setRefreshingFonts(false);
    }
  }, []);
  useEffect(() => {
    void loadSystemFonts(false);
  }, [loadSystemFonts]);
  // 智能参考线与吸附（拖动 / 缩放时对齐其他元素的边与中心、页面与内容区中心线），按住 Alt 临时不吸附
  const [smartGuides, setSmartGuides] = useState(true);
  const [showRulers, setShowRulers] = useState(true);
  const [liveGuides, setLiveGuides] = useState<GuideLine[]>([]);
  // 从标尺拖出的固定参考线（mm），随模板保存在 layoutJson.guides，打印渲染不使用
  const [userGuides, setUserGuides] = useState<Required<UserGuides>>(() => {
    const g = (initialTemplate.layoutJson as { guides?: UserGuides } | undefined)?.guides;
    const clean = (list?: number[]) => (Array.isArray(list) ? list.filter((n) => Number.isFinite(n)).slice(0, 50) : []);
    return { v: clean(g?.v), h: clean(g?.h) };
  });
  // 拖动 / 缩放结束后浏览器会在画布上补发一次 click，忽略它以免清空选中（控制点消失）
  const suppressCanvasClickRef = useRef(false);
  const [pendingGuide, setPendingGuide] = useState<{ axis: 'v' | 'h'; pos: number } | null>(null);
  const [zoom, setZoom] = useState<number>(1); // 默认 100% (1:1)
  const [rightTab, setRightTab] = useState<'paper' | 'table'>('paper');
  const [selectedColKey, setSelectedColKey] = useState<TableColumnConfig['key'] | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  const [saving, setSaving] = useState(false);
  /** v2.1.95：保存模板是写操作，`saving` 是异步 state，同一 tick 内的第二次提交拦不住，
   *  连点「保存」会建出两份同名模板（另存为时尤其明显）。 */
  const savingRef = useRef(false);
  const savedSnapshotRef = useRef<string>('');
  useEffect(() => {
    if (!savedSnapshotRef.current) {
      savedSnapshotRef.current = JSON.stringify({ tpl, elements, userGuides });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; elementId: string } | null>(null);
  const [uploadingImg, setUploadingImg] = useState(false);
  /** v2.1.98：同步闩拦同一 tick 的重复上传 */
  const uploadBusyRef = useRef(false);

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
    if (uploadBusyRef.current) return;
    uploadBusyRef.current = true;
    setUploadingImg(true);
    try {
      const result = await uploadFilesToServer([file]);
      if (!mountedRef.current) return;
      if (result.ok) {
        const uploadedUrl = result.urls[0];
        commitElements(elementsRef.current.map((item) => (item.id === elId ? { ...item, imageUrl: uploadedUrl } : item)));
      } else {
        appAlert(`上传图片失败：${result.error}`);
      }
    } finally {
      uploadBusyRef.current = false;
      setUploadingImg(false);
    }
  }

  const canvasRef = useRef<HTMLDivElement>(null);
  // v2.2.09：编辑器根容器引用，供全局快捷键判断自身是否仍在可见容器内。
  const containerRef = useRef<HTMLDivElement>(null);

  // 同步商品设置中的自定义属性到打印模板表格列设置
  useEffect(() => {
    const ac = new AbortController();
    fetch('/api/settings', { signal: ac.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (ac.signal.aborted || !d) return;
        const customAttrs = d?.settings?.productFieldConfig?.customAttributes;
        if (Array.isArray(customAttrs) && customAttrs.length > 0) {
          const applyCustomAttrs = (list: PrintElement[]) =>
            list.map((el) =>
              el.type === 'table'
                ? { ...el, columns: normalizeTableColumnsForEditor(initialTemplate, el.columns, customAttrs) }
                : el
            );
          setElements((prev) => applyCustomAttrs(prev));
          setHistoryState((prev) => ({
            ...prev,
            stack: prev.stack.map((snapshot) => applyCustomAttrs(snapshot)),
          }));
          if (savedSnapshotRef.current) {
            try {
              const parsed = JSON.parse(savedSnapshotRef.current) as {
                tpl?: unknown;
                elements?: PrintElement[];
                userGuides?: unknown;
              };
              if (Array.isArray(parsed.elements)) {
                savedSnapshotRef.current = JSON.stringify({
                  ...parsed,
                  elements: applyCustomAttrs(parsed.elements),
                });
              }
            } catch {
              // ignore malformed snapshot
            }
          }
        }
      })
      .catch(() => {});
    return () => ac.abort();
  }, [initialTemplate]);

  const lastCommitAtRef = useRef(0);
  const lastCommitKeyRef = useRef('');
  const commitElements = useCallback((raw: PrintElement[]) => {
    // 动态表格（不固定行数）：每次提交后按打印规则重排表格高度与下方随动内容，编辑器即所打
    const prevElements = elementsRef.current;
    const next = syncDynamicTableLayout(tplRef.current, raw);
    setElements(next);
    const now = Date.now();
    const withinWindow = now - lastCommitAtRef.current < 400;
    let commitKey = '';
    if (prevElements.length === next.length && prevElements.every((el, idx) => el.id === next[idx]?.id)) {
      const diffs: string[] = [];
      for (let idx = 0; idx < next.length; idx += 1) {
        const prevEl = prevElements[idx] as unknown as Record<string, unknown>;
        const nextEl = next[idx] as unknown as Record<string, unknown>;
        const keys = new Set([...Object.keys(prevEl), ...Object.keys(nextEl)]);
        const changedKeys: string[] = [];
        for (const key of keys) {
          if (prevEl[key] !== nextEl[key]) changedKeys.push(key);
        }
        if (changedKeys.length > 0) {
          changedKeys.sort();
          diffs.push(`${next[idx].id}:${changedKeys.join(',')}`);
        }
      }
      commitKey = diffs.join('|');
    }
    const shouldCoalesce = withinWindow && commitKey !== '' && commitKey === lastCommitKeyRef.current;
    lastCommitAtRef.current = now;
    lastCommitKeyRef.current = commitKey;
    setHistoryState((prev) => {
      const sliced = prev.stack.slice(0, prev.idx + 1);
      if (shouldCoalesce && sliced.length > 1) {
        const merged = [...sliced.slice(0, -1), next];
        return { stack: merged, idx: merged.length - 1 };
      }
      const nextStack = [...sliced, next].slice(-40);
      return { stack: nextStack, idx: nextStack.length - 1 };
    });
  }, []);

  // 纸张高度或页脚分隔线变化会影响「页脚区固定元素」判定：同步一次动态表格排版
  useEffect(() => {
    setElements((prev) => syncDynamicTableLayout({ heightMm: tpl.heightMm, footerHeightMm: tpl.footerHeightMm }, prev));
  }, [tpl.heightMm, tpl.footerHeightMm]);

  const undo = useCallback(() => {
    if (histIdx <= 0) return;
    const nextIdx = Math.min(history.length - 1, histIdx - 1);
    const target = history[nextIdx];
    if (!target) return;
    lastCommitAtRef.current = 0;
    lastCommitKeyRef.current = '';
    setHistoryState((prev) => ({ ...prev, idx: nextIdx }));
    setElements(target);
  }, [histIdx, history]);

  const redo = useCallback(() => {
    if (histIdx >= history.length - 1) return;
    const nextIdx = histIdx + 1;
    const target = history[nextIdx];
    if (!target) return;
    lastCommitAtRef.current = 0;
    lastCommitKeyRef.current = '';
    setHistoryState((prev) => ({ ...prev, idx: nextIdx }));
    setElements(target);
  }, [histIdx, history]);

  const primarySelected = useMemo(
    () => (selectedIds.length === 1 ? elements.find((e) => e.id === selectedIds[0]) || null : null),
    [selectedIds, elements]
  );

  const selectedElements = useMemo(() => elements.filter((e) => selectedIds.includes(e.id)), [selectedIds, elements]);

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

  // v2.1.23：框内内容垂直对齐（只改内容位置，不移动框）。文字 / 图片写 vAlign；商品明细表四类行一起设置
  const applyContentVAlign = useCallback(
    (vAlign: PrintVAlign) => {
      if (selectedIds.length === 0) return;
      commitElements(elements.map((el) => {
        if (!selectedIds.includes(el.id) || !supportsContentVAlign(el.type)) return el;
        if (el.type === 'table') return { ...el, headerVAlign: vAlign, bodyVAlign: vAlign, subtotalVAlign: vAlign, totalVAlign: vAlign };
        return { ...el, vAlign };
      }));
    },
    [selectedIds, elements, commitElements]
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
      // v2.2.09：编辑器被隐藏（父容器 [hidden]）时不能再占用 Delete、方向键、Ctrl+Z 等全局快捷键。
      if (!containerRef.current || containerRef.current.closest('[hidden]')) return;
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
      headerRowHeightMm: 6.5,
      subtotalRowHeightMm: 6.5,
      totalRowHeightMm: 6.5,
      fixedRowsEnabled: true,
      fixedRows: 6,
      fixedRowHeight: true,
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

  /** 排列：选中 1 个元素时相对内容区（页面）对齐/居中；多个时相对所选整体外包框 */
  function arrangeSelected(mode: AlignMode) {
    if (selectedIds.length === 0) return;
    const selected = elements.filter((e) => selectedIds.includes(e.id));
    const moved = alignRects(selected, mode, editorContentRect(tpl));
    const byId = new Map(moved.map((e) => [e.id, e]));
    commitElements(elements.map((e) => byId.get(e.id) || e));
  }

  function distributeSelected(axis: 'x' | 'y') {
    if (selectedIds.length < 3) return;
    const selected = elements.filter((e) => selectedIds.includes(e.id));
    const moved = distributeRects(selected, axis);
    const byId = new Map(moved.map((e) => [e.id, e]));
    commitElements(elements.map((e) => byId.get(e.id) || e));
  }

  /** 在页面（内容区 / 页边距安全区）内居中：多选时整体平移，保持相对位置 */
  function centerSelectedOnPage(axis: 'x' | 'y') {
    if (selectedIds.length === 0) return;
    const selected = elements.filter((e) => selectedIds.includes(e.id));
    const moved = centerGroupOnPage(selected, editorContentRect(tpl), axis);
    const byId = new Map(moved.map((e) => [e.id, e]));
    commitElements(elements.map((e) => byId.get(e.id) || e));
  }

  /** 右侧面板数值输入：位置与尺寸 (mm) */
  function setSelectedGeometry(patch: Partial<Pick<PrintElement, 'x' | 'y' | 'w' | 'h'>>) {
    if (!primarySelected) return;
    const clean: Partial<PrintElement> = {};
    for (const [k, v] of Object.entries(patch) as Array<[keyof typeof patch, number | undefined]>) {
      if (v === undefined || !Number.isFinite(v)) continue;
      const min = k === 'w' ? 2 : k === 'h' ? 1 : 0;
      const max = k === 'x' || k === 'w' ? tpl.widthMm : tpl.heightMm;
      clean[k] = Math.round(Math.max(min, Math.min(max, v)) * 100) / 100;
    }
    commitElements(elements.map((e) => (e.id === primarySelected.id ? { ...e, ...clean } : e)));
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
    activeDragCleanupRef.current = () => { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); window.removeEventListener('pointercancel', onUp); };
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
    activeDragCleanupRef.current = () => { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); window.removeEventListener('pointercancel', onUp); };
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
          layoutJson: { elements, guides: userGuides },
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
    if (savingRef.current) return;
    savingRef.current = true;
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
        layoutJson: { elements: JSON.parse(JSON.stringify(elements)), guides: userGuides },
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
      savedSnapshotRef.current = JSON.stringify({ tpl: data.template, elements, userGuides });
      onSaved(data.template);
      appAlert(saveAsNew ? `已另存为新模板「${data.template.name}」` : '打印模板保存成功！');
    } catch (err) {
      appAlert(err instanceof Error ? `保存异常：${err.message}` : '网络或服务异常，打印模板保存失败');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  const snapStepMm = snapGrid ? 2 : 0.5;
  const selectedCol = tableElement?.columns?.find((c) => c.key === selectedColKey) || null;

  const pageBox = { widthMm: tpl.widthMm, heightMm: tpl.heightMm, content: editorContentRect(tpl) };

  function startElementPointer(e: React.PointerEvent<HTMLElement>, id: string, resizeHandle: ResizeHandle | null = null) {
    if (editingTextId || resizingCol || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const hit = elements.find((item) => item.id === id);
    if (!hit) return;
    const resize = Boolean(resizeHandle);
    const movingIds = !resize && e.shiftKey
      ? (selectedIds.includes(id) ? selectedIds : [...selectedIds, id])
      : !resize && selectedIds.includes(id) ? selectedIds : [id];
    setSelectedIds(movingIds);
    const initial = elements.map((item) => ({ ...item }));
    const selected = initial.filter((item) => movingIds.includes(item.id));
    const others = initial.filter((item) => !movingIds.includes(item.id));
    const startBox = boundingRect(selected);
    const startX = e.clientX;
    const startY = e.clientY;
    const scale = PX_PER_MM * zoom;
    // 约 6 屏幕像素内吸附
    const threshold = 6 / scale;
    let latest = initial;
    let moved = false;
    const snap = (v: number) => Math.round(v / snapStepMm) * snapStepMm;
    const onMove = (ev: PointerEvent) => {
      const dx = (ev.clientX - startX) / scale;
      const dy = (ev.clientY - startY) / scale;
      if (!moved && Math.abs(ev.clientX - startX) < 2 && Math.abs(ev.clientY - startY) < 2) return;
      moved = true;
      const useGuides = smartGuides && !ev.altKey;
      if (resizeHandle) {
        const base = selected[0];
        const isLineH = base.type === 'line_h';
        const isLineV = base.type === 'line_v';
        let rect = resizeRect(base, resizeHandle, dx, isLineH ? 0 : dy, {
          keepRatio: ev.shiftKey && !isLineH && !isLineV,
          minW: isLineV ? base.w : 4,
          minH: isLineH ? base.h : 2,
          bounds: { widthMm: tpl.widthMm, heightMm: tpl.heightMm },
        });
        if (isLineV) rect = { ...rect, x: base.x, w: base.w };
        if (snapGrid && !useGuides) {
          const r = rect;
          const right = resizeHandle.includes('e');
          const left = resizeHandle.includes('w');
          const bottom = resizeHandle.startsWith('s');
          const top = resizeHandle.startsWith('n');
          if (right) rect = { ...rect, w: Math.max(4, snap(r.x + r.w) - r.x) };
          if (left) { const nx = snap(r.x); rect = { ...rect, x: nx, w: Math.max(4, r.x + r.w - nx) }; }
          if (bottom) rect = { ...rect, h: Math.max(2, snap(r.y + r.h) - r.y) };
          if (top) { const ny = snap(r.y); rect = { ...rect, y: ny, h: Math.max(2, r.y + r.h - ny) }; }
        }
        let guides: GuideLine[] = [];
        if (useGuides && !ev.shiftKey) {
          const snapped = snapResize(rect, resizeHandle, others, pageBox, threshold, userGuides, isLineV ? base.w : 4, isLineH ? base.h : 2);
          rect = snapped.rect;
          guides = snapped.guides;
        }
        setLiveGuides(guides);
        latest = initial.map((item) => (item.id === id ? { ...item, ...rect } : item));
      } else {
        const minDx = -startBox.x;
        const maxDx = tpl.widthMm - startBox.x - startBox.w;
        const minDy = -startBox.y;
        const maxDy = tpl.heightMm - startBox.y - startBox.h;
        let moveX = Math.max(minDx, Math.min(maxDx, dx));
        let moveY = Math.max(minDy, Math.min(maxDy, dy));
        let guides: GuideLine[] = [];
        if (useGuides) {
          const result = snapMove({ ...startBox, x: startBox.x + moveX, y: startBox.y + moveY }, others, pageBox, threshold, userGuides);
          if (result.dx !== 0 || result.guides.some((g) => g.axis === 'x')) moveX += result.dx; else if (snapGrid) moveX = snap(moveX);
          if (result.dy !== 0 || result.guides.some((g) => g.axis === 'y')) moveY += result.dy; else if (snapGrid) moveY = snap(moveY);
          guides = result.guides;
        } else if (snapGrid) {
          moveX = snap(moveX);
          moveY = snap(moveY);
        }
        moveX = Math.max(minDx, Math.min(maxDx, moveX));
        moveY = Math.max(minDy, Math.min(maxDy, moveY));
        setLiveGuides(guides);
        latest = initial.map((item) => movingIds.includes(item.id)
          ? { ...item, x: Math.round((item.x + moveX) * 100) / 100, y: Math.round((item.y + moveY) * 100) / 100 }
          : item);
      }
      setElements(latest);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      setLiveGuides([]);
      if (moved) {
        commitElements(latest);
        suppressCanvasClickRef.current = true;
        setTimeout(() => { suppressCanvasClickRef.current = false; }, 0);
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp, { once: true });
    window.addEventListener('pointercancel', onUp, { once: true });
    activeDragCleanupRef.current = () => { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); window.removeEventListener('pointercancel', onUp); };
  }

  /** 从标尺拖出参考线（或拖动已有参考线）；拖回标尺 / 拖出纸张即删除 */
  function startGuideDrag(e: React.PointerEvent<HTMLElement>, axis: 'v' | 'h', existingIndex: number | null = null) {
    if (e.button !== 0 || !canvasRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    const scale = PX_PER_MM * zoom;
    const posFrom = (ev: { clientX: number; clientY: number }) => {
      const rect = canvasRef.current!.getBoundingClientRect();
      const raw = axis === 'v' ? (ev.clientX - rect.left) / scale : (ev.clientY - rect.top) / scale;
      return Math.round(raw * 2) / 2;
    };
    const limit = axis === 'v' ? tpl.widthMm : tpl.heightMm;
    if (existingIndex !== null) {
      setUserGuides((g) => ({ ...g, [axis]: g[axis].filter((_, i) => i !== existingIndex) }));
    }
    setPendingGuide({ axis, pos: posFrom(e) });
    const onMove = (ev: PointerEvent) => setPendingGuide({ axis, pos: posFrom(ev) });
    const onUp = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      const pos = posFrom(ev);
      setPendingGuide(null);
      if (pos > 0 && pos < limit) setUserGuides((g) => ({ ...g, [axis]: [...g[axis], pos].slice(-50) }));
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    activeDragCleanupRef.current = () => { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); window.removeEventListener('pointercancel', onUp); };
  }

  /** 右侧「位置与尺寸」：X / Y / 宽 / 高 (mm) 数值输入，适用于所有元素（横线只改长度，竖线只改高度） */
  function renderGeometryPanel() {
    if (!primarySelected) return null;
    const el = primarySelected;
    const fields: Array<[keyof Pick<PrintElement, 'x' | 'y' | 'w' | 'h'>, string, boolean]> = [
      ['x', 'X', true],
      ['y', 'Y', true],
      ['w', '宽', el.type !== 'line_v'],
      ['h', '高', el.type !== 'line_h' && !(el.type === 'table' && !isTableRowsFixed(el))],
    ];
    return (
      <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-2" data-testid="geometry-panel">
        <div className="font-semibold text-slate-800">位置与尺寸 (mm)</div>
        <div className="grid grid-cols-2 gap-2">
          {fields.map(([key, label, enabled]) => (
            <label key={key} className="flex items-center gap-1.5 min-w-0">
              <span className="w-4 text-slate-500 shrink-0">{label}</span>
              <EditorNumberInput
                key={`${el.id}:${key}`}
                disabled={!enabled}
                ariaLabel={`${label} (mm)`}
                min={key === 'x' || key === 'y' ? 0 : 0.5}
                max={key === 'x' || key === 'w' ? tpl.widthMm : tpl.heightMm}
                value={Math.round(Number(el[key]) * 100) / 100}
                onCommit={(v) => setSelectedGeometry({ [key]: v })}
                className="flex-1"
                inputClassName="w-full"
              />
            </label>
          ))}
        </div>
        {el.type === 'table' && !isTableRowsFixed(el) && (
          <div className="text-[10px] text-brand-700 leading-4">未勾选「固定行数」：表格高度随商品行数自动伸缩，编辑器按表头 + 1 行示例 + 小计 + 合计显示实际高度。</div>
        )}
        <div className="text-[10px] text-slate-500 leading-4">拖动四边控制点只改宽或高，四角自由缩放，按住 Shift 保持比例；按住 Alt 拖动临时关闭吸附。</div>
      </div>
    );
  }

  return (
    <div ref={containerRef} data-print-template-editor className="fixed inset-0 z-50 bg-[#e8edf3] flex flex-col overflow-hidden select-none">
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
            className="h-7 px-1.5 border border-slate-200 rounded-sm bg-white disabled:opacity-40 max-w-[180px]"
          >
            <option value="JHPrint Sans SC">内置清晰字体 (针打推荐)</option>
            <option value="Microsoft YaHei">微软雅黑</option>
            <option value="SimSun">宋体 (原生 GDI 清晰)</option>
            <option value="SimHei">黑体</option>
            {primarySelected?.fontFamily &&
              !['JHPrint Sans SC', 'Microsoft YaHei', 'SimSun', 'SimHei'].includes(primarySelected.fontFamily) &&
              !systemFonts.includes(primarySelected.fontFamily) && (
                <option value={primarySelected.fontFamily}>{primarySelected.fontFamily}</option>
              )}
            {systemFonts.length > 0 && (
              <optgroup label="本机系统字体">
                {systemFonts.map((font) => (
                  <option key={font} value={font}>{font}</option>
                ))}
              </optgroup>
            )}
          </select>
          {hasDesktopFontsBridge && (
            <button
              type="button"
              disabled={refreshingFonts}
              onClick={() => void loadSystemFonts(true)}
              className="p-1.5 rounded-sm hover:bg-slate-100 disabled:opacity-40 text-slate-600"
              title="刷新本机字体列表（新装字体后可点击刷新）"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshingFonts ? 'animate-spin' : ''}`} />
            </button>
          )}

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
              <button key={al} type="button" disabled={selectedIds.length === 0} title={al === 'left' ? '文字左对齐' : al === 'center' ? '文字居中' : '文字右对齐'} onClick={() => updateSelectedProps({ align: al })} className={`p-1.5 rounded-sm disabled:opacity-30 ${primarySelected?.align === al ? 'bg-brand-50 text-brand-600' : 'hover:bg-slate-100'}`}>
                <Icon className="w-4 h-4" />
              </button>
            );
          })}

          <span className="w-px h-4 bg-slate-200 mx-1" />
          {/* v2.1.23：框内内容垂直对齐（文字 / 图片 / 表格单元格），不移动框本身 */}
          {(() => {
            const canVAlign = selectedElements.some((el) => supportsContentVAlign(el.type));
            const current: PrintVAlign | null = primarySelected && supportsContentVAlign(primarySelected.type)
              ? primarySelected.type === 'table'
                ? (() => {
                    const kinds: TableRowKind[] = ['header', 'body', 'subtotal', 'total'];
                    const values = kinds.map((k) => tableRowVAlign(primarySelected, k));
                    return values.every((v) => v === values[0]) ? values[0] : null;
                  })()
                : elementVAlign(primarySelected)
              : null;
            return ([
              ['top', ArrowUpToLine, '内容上对齐（框内文字 / 图片靠上，框不动）'],
              ['middle', FoldVertical, '内容垂直居中（框内文字 / 图片上下居中，框不动）'],
              ['bottom', ArrowDownToLine, '内容下对齐（框内文字 / 图片靠下，框不动）'],
            ] as const).map(([v, Icon, title]) => (
              <button key={v} type="button" data-content-valign={v} disabled={!canVAlign} onClick={() => applyContentVAlign(v)} title={title} aria-label={title} aria-pressed={current === v}
                className={`p-1.5 rounded-sm disabled:opacity-30 ${current === v ? 'bg-brand-50 text-brand-600' : 'hover:bg-slate-100'}`}>
                <Icon className="w-4 h-4" />
              </button>
            ));
          })()}

          <span className="w-px h-4 bg-slate-200 mx-1" />
          {/* 排列：单选相对页面（内容区）对齐 / 居中；多选相对所选整体对齐；3 个以上可等距分布 */}
          {([
            ['left', AlignHorizontalJustifyStart, '元素左对齐（移动元素框；单选时对齐页面内容区左边）'],
            ['hcenter', AlignHorizontalJustifyCenter, '元素水平居中（移动元素框；单选时在页面内水平居中）'],
            ['right', AlignHorizontalJustifyEnd, '元素右对齐（移动元素框；单选时对齐页面内容区右边）'],
            ['top', AlignVerticalJustifyStart, '元素顶对齐（移动元素框；单选时对齐页面内容区上边）'],
            ['vmiddle', AlignVerticalJustifyCenter, '元素垂直居中（移动元素框；单选时在页面内垂直居中）'],
            ['bottom', AlignVerticalJustifyEnd, '元素底对齐（移动元素框）'],
          ] as const).map(([mode, Icon, title]) => (
            <button key={mode} type="button" disabled={selectedIds.length === 0} onClick={() => arrangeSelected(mode)} title={title} aria-label={title} className="p-1.5 rounded-sm hover:bg-slate-100 disabled:opacity-30">
              <Icon className="w-4 h-4" />
            </button>
          ))}
          <button type="button" disabled={selectedIds.length < 3} onClick={() => distributeSelected('x')} title="水平等距分布（选中 3 个及以上）" aria-label="水平等距分布" className="p-1.5 rounded-sm hover:bg-slate-100 disabled:opacity-30">
            <AlignHorizontalDistributeCenter className="w-4 h-4" />
          </button>
          <button type="button" disabled={selectedIds.length < 3} onClick={() => distributeSelected('y')} title="垂直等距分布（选中 3 个及以上）" aria-label="垂直等距分布" className="p-1.5 rounded-sm hover:bg-slate-100 disabled:opacity-30">
            <AlignVerticalDistributeCenter className="w-4 h-4" />
          </button>
          <button type="button" disabled={selectedIds.length === 0} onClick={() => centerSelectedOnPage('x')} title="页面水平居中（多选时整体居中）" className="px-1.5 py-1 rounded-sm hover:bg-slate-100 disabled:opacity-30 whitespace-nowrap">
            页面水平居中
          </button>
          <button type="button" disabled={selectedIds.length === 0} onClick={() => centerSelectedOnPage('y')} title="页面垂直居中（多选时整体居中）" className="px-1.5 py-1 rounded-sm hover:bg-slate-100 disabled:opacity-30 whitespace-nowrap">
            页面垂直居中
          </button>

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
          <button
            type="button"
            onClick={() => setSmartGuides((v) => !v)}
            title="拖动 / 缩放时显示参考线并自动吸附到其他元素的边与中心、页面中心线（按住 Alt 临时关闭）"
            className={`flex items-center gap-1 px-2 py-1 rounded-sm border whitespace-nowrap ${
              smartGuides ? 'border-brand-500 bg-brand-50 text-brand-700' : 'border-slate-200 text-slate-600'
            }`}
          >
            <Magnet className="w-3.5 h-3.5" /> 参考线吸附
          </button>
          <button
            type="button"
            onClick={() => setShowRulers((v) => !v)}
            title="显示标尺：从上方 / 左侧标尺拖出固定参考线，拖回标尺即删除"
            className={`flex items-center gap-1 px-2 py-1 rounded-sm border whitespace-nowrap ${
              showRulers ? 'border-brand-500 bg-brand-50 text-brand-700' : 'border-slate-200 text-slate-600'
            }`}
          >
            <Ruler className="w-3.5 h-3.5" /> 标尺
          </button>
          {userGuides.v.length + userGuides.h.length > 0 && (
            <button type="button" onClick={() => setUserGuides({ v: [], h: [] })} title="清除全部固定参考线" className="px-1.5 py-1 rounded-sm text-slate-500 hover:bg-slate-100 whitespace-nowrap">
              清除参考线
            </button>
          )}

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
          <button
            type="button"
            onClick={async () => {
              const currentSnap = JSON.stringify({ tpl, elements, userGuides });
              if (savedSnapshotRef.current && currentSnap !== savedSnapshotRef.current) {
                const ok = await appConfirm('当前打印模板有未保存的修改，确定直接关闭吗？');
                if (!ok) return;
              }
              onClose();
            }}
            className="p-1.5 rounded-sm hover:bg-slate-100 text-slate-500"
          >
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
            if (suppressCanvasClickRef.current) return;
            setSelectedIds([]);
            setEditingTextId(null);
          }}
        >
          <CspStyled as="div"
            className="mx-auto w-fit relative"
            cssStyle={{
              width: `${mmToPx(tpl.widthMm) * zoom}px`,
              height: `${mmToPx(tpl.heightMm) * zoom}px`,
            }}
          >
            {/* 标尺（毫米）：从上方标尺向下拖出水平参考线，从左侧标尺向右拖出竖直参考线；标尺上的小三角可拖动，双击或拖出纸张删除 */}
            {showRulers && (
              <>
                <CspStyled as="div"
                  title="按住向下拖动，拉出水平参考线"
                  onClick={(e) => e.stopPropagation()}
                  onPointerDown={(e) => startGuideDrag(e, 'h')}
                  className="absolute left-0 right-0 bg-white/95 border border-slate-300 cursor-s-resize overflow-hidden text-[9px] text-slate-500 select-none"
                  cssStyle={{
                    top: '-18px',
                    height: '16px',
                    backgroundImage: `repeating-linear-gradient(to right, #94a3b8 0 1px, transparent 1px ${mmToPx(10) * zoom}px), repeating-linear-gradient(to right, #cbd5e1 0 1px, transparent 1px ${mmToPx(5) * zoom}px), repeating-linear-gradient(to right, #e2e8f0 0 1px, transparent 1px ${mmToPx(1) * zoom}px)`,
                    backgroundSize: '100% 16px, 100% 9px, 100% 5px',
                    backgroundPosition: 'left bottom, left bottom, left bottom',
                    backgroundRepeat: 'no-repeat',
                  }}
                >
                  {Array.from({ length: Math.floor(tpl.widthMm / 10) + 1 }).map((_, i) => (
                    <CspStyled as="span" key={i} className="absolute top-0 pl-0.5 leading-none" cssStyle={{ left: `${mmToPx(i * 10) * zoom}px` }}>{i * 10}</CspStyled>
                  ))}
                  {userGuides.v.map((pos, i) => (
                    <CspStyled as="span" key={`gv${i}`} title={`竖直参考线 ${pos}mm（拖动移动，双击删除）`}
                      onPointerDown={(e) => startGuideDrag(e, 'v', i)}
                      onDoubleClick={(e) => { e.stopPropagation(); setUserGuides((g) => ({ ...g, v: g.v.filter((_, j) => j !== i) })); }}
                      className="absolute bottom-0 w-0 h-0 border-x-4 border-x-transparent border-b-[7px] border-b-cyan-500 cursor-ew-resize"
                      cssStyle={{ left: `${mmToPx(pos) * zoom - 4}px` }} />
                  ))}
                </CspStyled>
                <CspStyled as="div"
                  title="按住向右拖动，拉出竖直参考线"
                  onClick={(e) => e.stopPropagation()}
                  onPointerDown={(e) => startGuideDrag(e, 'v')}
                  className="absolute top-0 bottom-0 bg-white/95 border border-slate-300 cursor-e-resize overflow-hidden text-[9px] text-slate-500 select-none"
                  cssStyle={{
                    left: '-18px',
                    width: '16px',
                    backgroundImage: `repeating-linear-gradient(to bottom, #94a3b8 0 1px, transparent 1px ${mmToPx(10) * zoom}px), repeating-linear-gradient(to bottom, #cbd5e1 0 1px, transparent 1px ${mmToPx(5) * zoom}px), repeating-linear-gradient(to bottom, #e2e8f0 0 1px, transparent 1px ${mmToPx(1) * zoom}px)`,
                    backgroundSize: '16px 100%, 9px 100%, 5px 100%',
                    backgroundPosition: 'right top, right top, right top',
                    backgroundRepeat: 'no-repeat',
                  }}
                >
                  {Array.from({ length: Math.floor(tpl.heightMm / 10) + 1 }).map((_, i) => (
                    <CspStyled as="span" key={i} className="absolute left-0 pt-0.5 leading-none" cssStyle={{ top: `${mmToPx(i * 10) * zoom}px` }}>{i * 10}</CspStyled>
                  ))}
                  {userGuides.h.map((pos, i) => (
                    <CspStyled as="span" key={`gh${i}`} title={`水平参考线 ${pos}mm（拖动移动，双击删除）`}
                      onPointerDown={(e) => startGuideDrag(e, 'h', i)}
                      onDoubleClick={(e) => { e.stopPropagation(); setUserGuides((g) => ({ ...g, h: g.h.filter((_, j) => j !== i) })); }}
                      className="absolute right-0 w-0 h-0 border-y-4 border-y-transparent border-r-[7px] border-r-cyan-500 cursor-ns-resize"
                      cssStyle={{ top: `${mmToPx(pos) * zoom - 4}px` }} />
                  ))}
                </CspStyled>
              </>
            )}
            <CspStyled as="div"
              ref={canvasRef}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const raw = e.dataTransfer.getData('application/erp-field');
                if (!raw || !canvasRef.current) return;
                let field: PaletteField;
                try {
                  field = JSON.parse(raw) as PaletteField;
                } catch {
                  return;
                }
                if (!field || typeof field !== 'object') return;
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

              {/* 固定参考线（标尺拖出）、拖动中的参考线与智能对齐参考线：仅编辑器显示，不参与打印 */}
              {userGuides.v.map((pos, i) => (
                <CspStyled as="div" key={`uv${i}`} className="pointer-events-none absolute top-0 bottom-0 border-l border-cyan-500/70" cssStyle={{ left: `${mmToPx(pos)}px`, zIndex: 40 }} />
              ))}
              {userGuides.h.map((pos, i) => (
                <CspStyled as="div" key={`uh${i}`} className="pointer-events-none absolute left-0 right-0 border-t border-cyan-500/70" cssStyle={{ top: `${mmToPx(pos)}px`, zIndex: 40 }} />
              ))}
              {pendingGuide && (
                <CspStyled as="div"
                  className={`pointer-events-none absolute border-cyan-500 border-dashed ${pendingGuide.axis === 'v' ? 'top-0 bottom-0 border-l' : 'left-0 right-0 border-t'}`}
                  cssStyle={pendingGuide.axis === 'v' ? { left: `${mmToPx(pendingGuide.pos)}px`, zIndex: 41 } : { top: `${mmToPx(pendingGuide.pos)}px`, zIndex: 41 }}
                >
                  <span className="absolute text-[10px] bg-cyan-500 text-white px-1 rounded-sm whitespace-nowrap">{pendingGuide.pos}mm</span>
                </CspStyled>
              )}
              {liveGuides.map((g, i) => (
                <CspStyled as="div"
                  key={`lg${i}`}
                  data-guide={`${g.axis}:${g.kind}`}
                  className={`pointer-events-none absolute ${g.kind === 'page' ? 'border-sky-500' : g.kind === 'user' ? 'border-cyan-500' : 'border-pink-500'} ${g.axis === 'x' ? 'border-l' : 'border-t'} ${g.kind === 'page' ? 'border-dashed' : ''}`}
                  cssStyle={g.axis === 'x'
                    ? { left: `${mmToPx(g.pos)}px`, top: `${mmToPx(g.from)}px`, height: `${Math.max(1, mmToPx(g.to - g.from))}px`, zIndex: 45 }
                    : { top: `${mmToPx(g.pos)}px`, left: `${mmToPx(g.from)}px`, width: `${Math.max(1, mmToPx(g.to - g.from))}px`, zIndex: 45 }}
                />
              ))}

              {/* 画布元素 */}
              {elements.map((el) => {
                const isSelected = selectedIds.includes(el.id);
                const visibleCols = (el.columns || []).filter((c) => c.visible);
                // 动态表格只预览 1 行示例（v2.1.16 去掉多余空白行），与 editorTableHeightMm / 打印 1 行单据一致
                const previewRows = isTableRowsFixed(el) ? Math.min(8, Math.max(1, el.fixedRows || 6)) : EDITOR_DYNAMIC_PREVIEW_ROWS;
                const dynamicTable = el.type === 'table' && !isTableRowsFixed(el);
                const tableRowsMm = el.type === 'table' ? tableRowHeightsMm(el) : null;
                const rowHpx = tableRowsMm ? mmToPx(tableRowsMm.body) : 0;

                return (
                  <CspStyled as="div"
                    key={el.id}
                    onPointerDown={(e) => startElementPointer(e, el.id)}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (suppressCanvasClickRef.current) return;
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
                    {/* 8 个控制点：四边只改宽或高，四角自由缩放，按住 Shift 保持比例；横线 / 竖线只能改长度 */}
                    {isSelected && selectedIds.length === 1 && handlesForType(el.type).filter((handle) => !dynamicTable || handle === 'e' || handle === 'w').map((handle) => (
                      <CspStyled as="span" key={handle} data-handle={handle} title={handle.length === 1 ? (handle === 'n' || handle === 's' ? '拖动调整高度' : '拖动调整宽度') : '拖动自由缩放（Shift 保持比例）'}
                        onPointerDown={(e) => startElementPointer(e, el.id, handle)}
                        className={`absolute z-30 w-2 h-2 bg-white border border-brand-600 ${handle.length === 1 ? 'rounded-sm' : 'rounded-full'} ${RESIZE_HANDLE_CLASS[handle]}`} />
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
                          data-valign={elementVAlign(el)}
                          cssStyle={{
                            fontSize: `${el.fontSize || 9}pt`,
                            fontFamily: el.fontFamily || 'Microsoft YaHei',
                            fontWeight: el.bold ? 700 : 400,
                            textDecoration: el.underline ? 'underline' : 'none',
                            textAlign: el.align || 'left',
                            lineHeight: 1.25,
                            ...(elementVAlign(el) === 'top' ? {} : { display: 'flex', flexDirection: 'column', justifyContent: cssFlexJustify(elementVAlign(el)) }),
                          }}
                          className="w-full h-full overflow-hidden whitespace-pre-wrap text-slate-900"
                        >
                          {elementVAlign(el) === 'top' ? el.text : <div>{el.text}</div>}
                        </CspStyled>
                      )
                    )}

                    {el.type === 'image' && (
                      <div className="w-full h-full border border-dashed border-slate-400/70 bg-transparent flex items-center justify-center text-[10px] text-slate-500">
                        {el.imageUrl && !el.imageUrl.startsWith('{{') ? (
                          <CspStyled as={Image} src={el.imageUrl} alt="图片" width={Math.max(1, Math.round(mmToPx(el.w)))} height={Math.max(1, Math.round(mmToPx(el.h)))} unoptimized className="w-full h-full object-contain" cssStyle={{ objectPosition: cssObjectPosition(elementVAlign(el)) }} />
                        ) : el.imageUrl === '{{shop_logo}}' && shopLogoUrl ? (
                          <CspStyled as={Image} src={shopLogoUrl} alt="店铺Logo" width={Math.max(1, Math.round(mmToPx(el.w)))} height={Math.max(1, Math.round(mmToPx(el.h)))} unoptimized className="w-full h-full object-contain" cssStyle={{ objectPosition: cssObjectPosition(elementVAlign(el)) }} />
                        ) : el.imageUrl === '{{shop_stamp}}' && shopStampUrl ? (
                          <CspStyled as={Image} src={shopStampUrl} alt="印章" width={Math.max(1, Math.round(mmToPx(el.w)))} height={Math.max(1, Math.round(mmToPx(el.h)))} unoptimized className="w-full h-full object-contain opacity-85" cssStyle={{ objectPosition: cssObjectPosition(elementVAlign(el)) }} />
                        ) : (
                          <span className="bg-slate-50/90 px-1.5 py-0.5 rounded-sm">{el.imageUrl === '{{shop_logo}}' ? '店铺Logo' : '右键可置顶/置底 · 右侧上传图片'}</span>
                        )}
                      </div>
                    )}

                    {el.type === 'rect' && <div className="w-full h-full border border-slate-900" />}
                    {el.type === 'line_h' && <div className="w-full border-t border-slate-900 mt-1" />}
                    {el.type === 'line_v' && <div className="h-full border-l border-slate-900 ml-1" />}

                    {/* 商品明细表：干净渲染，点击表头选中列，拖动表头竖线改列宽（不再遮挡上方客户行！） */}
                    {el.type === 'table' && tableRowsMm && (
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
                            <CspStyled as="tr" cssStyle={{ height: `${mmToPx(tableRowsMm.header)}px`, backgroundColor: 'rgba(248, 250, 252, 0.72)' }}>
                              {visibleCols.map((col, colIdx) => {
                                const totalColW = visibleCols.reduce((sum, c) => sum + (c.widthMm || 15), 0) || 1;
                                const nextCol = visibleCols[colIdx + 1];
                                return (
                                  <CspStyled as="th"
                                    key={col.key}
                                    onClick={() => setSelectedColKey(col.key)}
                                    cssStyle={{ width: `${((col.widthMm || 15) / totalColW) * 100}%`, verticalAlign: tableRowVAlign(el, 'header') }}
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
                                  <CspStyled as="td"
                                    key={col.key}
                                    data-valign={tableRowVAlign(el, 'body')}
                                    cssStyle={{ verticalAlign: tableRowVAlign(el, 'body') }}
                                    className={`${el.showAllBorders === false ? '' : 'border border-slate-800'} px-1 text-center text-slate-400`}
                                  >
                                    {rIdx === 0 ? `#${col.label}` : ''}
                                  </CspStyled>
                                ))}
                              </CspStyled>
                            ))}
                            {(() => {
                              const borderCls = el.showAllBorders === false ? '' : 'border border-slate-800';
                              // 与打印一致：金额在「金额」列下，勾选「打印合计和小计数量」时数量单独落在「数量」列下
                              const layout = summaryRowCells(visibleCols, Boolean(el.showSubtotalQty));
                              const cellsFor = (label: string, qtyText: string, amountText: string, weight: string, vAlign: PrintVAlign) =>
                                layout.cells.map((cell, ci) => {
                                  if (cell.kind === 'label') {
                                    return (
                                      <CspStyled as="td" key={`l${ci}`} colSpan={cell.span} cssStyle={{ verticalAlign: vAlign }} className={`${borderCls} px-1.5 ${weight} text-slate-800 whitespace-nowrap overflow-hidden`}>
                                        {label}{layout.qtyInLabel ? `（数量：${qtyText}）` : ''}{layout.amountInLabel ? ` ${amountText}` : ''}
                                      </CspStyled>
                                    );
                                  }
                                  if (cell.kind === 'qty' || cell.kind === 'amount') {
                                    return (
                                      <CspStyled as="td" key={`${cell.kind}${ci}`} data-summary-cell={cell.kind} cssStyle={{ verticalAlign: vAlign }} className={`${borderCls} px-1 text-right font-mono ${weight} text-slate-700 whitespace-nowrap`}>
                                        {cell.kind === 'qty' ? qtyText : amountText}
                                      </CspStyled>
                                    );
                                  }
                                  return <td key={`b${ci}`} colSpan={cell.span} className={borderCls} />;
                                });
                              return (
                                <>
                                  {el.showPageSubtotal && (
                                    <CspStyled as="tr" cssStyle={{ height: `${mmToPx(tableRowsMm.subtotal)}px` }}>
                                      {cellsFor('本页小计', '#数量小计', '¥#本页小计', 'font-semibold', tableRowVAlign(el, 'subtotal'))}
                                    </CspStyled>
                                  )}
                                  {tableShowsTotalRow(el) && (
                                    <CspStyled as="tr" cssStyle={{ height: `${mmToPx(tableRowsMm.total)}px` }}>
                                      {cellsFor(el.showUpperTotal ? '合计（金额大写）：人民币大写金额' : '合计', '#总数量', '¥#合计金额', 'font-bold', tableRowVAlign(el, 'total'))}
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
                      <EditorNumberInput
                        ariaLabel="纸张宽 (mm)"
                        min={20}
                        max={600}
                        decimals={1}
                        value={tpl.widthMm}
                        onCommit={(v) => setTpl({ ...tpl, widthMm: v })}
                        className="w-full"
                        inputClassName="w-full"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-[11px] text-slate-500">高 (mm)</span>
                      <EditorNumberInput
                        ariaLabel="纸张高 (mm)"
                        min={20}
                        max={1000}
                        decimals={1}
                        value={tpl.heightMm}
                        onCommit={(v) => setTpl({ ...tpl, heightMm: v })}
                        className="w-full"
                        inputClassName="w-full"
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
                        <EditorNumberInput
                          ariaLabel={`页边距${lbl} (mm)`}
                          min={0}
                          max={150}
                          value={tpl[key]}
                          onCommit={(v) => setTpl({ ...tpl, [key]: v })}
                          className="flex-1"
                          inputClassName="w-full"
                        />
                      </label>
                    ))}
                  </div>
                </div>

                  {renderGeometryPanel()}

                  {primarySelected?.type === 'image' && (
                    <div className="p-3 bg-brand-50/60 border border-brand-200 rounded-lg space-y-2.5">
                      <div className="font-semibold text-slate-800">图片 / 印章设置</div>
                      <div className="grid grid-cols-2 gap-2">
                        <label className="space-y-1">
                          <span className="text-[11px] text-slate-600">宽 (mm)</span>
                          <EditorNumberInput
                            key={`${primarySelected.id}:imgw`}
                            ariaLabel="图片宽 (mm)"
                            min={4}
                            max={tpl.widthMm}
                            value={primarySelected.w}
                            onCommit={(nextW) => {
                              commitElements(
                                elements.map((item) =>
                                  item.id === primarySelected.id ? { ...item, w: nextW } : item
                                )
                              );
                            }}
                            className="w-full"
                            inputClassName="w-full"
                          />
                        </label>
                        <label className="space-y-1">
                          <span className="text-[11px] text-slate-600">高 (mm)</span>
                          <EditorNumberInput
                            key={`${primarySelected.id}:imgh`}
                            ariaLabel="图片高 (mm)"
                            min={4}
                            max={tpl.heightMm}
                            value={primarySelected.h}
                            onCommit={(nextH) => {
                              commitElements(
                                elements.map((item) =>
                                  item.id === primarySelected.id ? { ...item, h: nextH } : item
                                )
                              );
                            }}
                            className="w-full"
                            inputClassName="w-full"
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
                {primarySelected?.type === 'table' && renderGeometryPanel()}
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
                      <EditorNumberInput
                        key={`${tableElement.id}:${selectedCol.key}:w`}
                        ariaLabel="选中列宽度 (mm)"
                        min={6}
                        max={200}
                        value={Number(selectedCol.widthMm || 15)}
                        onCommit={(nextW) => {
                          const cols = (tableElement.columns || []).map((c) =>
                            c.key === selectedCol.key ? { ...c, widthMm: nextW } : c
                          );
                          updateTable({ columns: cols });
                        }}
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
                          <span onClick={() => setSelectedColKey(col.key)} className="truncate flex-1">{col.label}</span></label>
                        <EditorNumberInput
                          key={`${tableElement.id}:${col.key}:listw`}
                          ariaLabel={`${col.label}列宽 (mm)`}
                          suffix="mm"
                          min={6}
                          max={200}
                          value={Number(col.widthMm || 15)}
                          onCommit={(nextW) => updateTable({ columns: (tableElement.columns || []).map((c) => (c.key === col.key ? { ...c, widthMm: nextW } : c)) })}
                          className="mr-1"
                          inputClassName="w-11"
                        />
                        <div className="flex items-center gap-0.5 text-slate-400">
                          <button type="button" onClick={() => moveColumn(idx, -1)} title="上移此列（调整列顺序）" aria-label={`${col.label}列上移`} className="p-0.5 hover:text-brand-600"><ArrowUp className="w-3 h-3" /></button>
                          <button type="button" onClick={() => moveColumn(idx, 1)} title="下移此列（调整列顺序）" aria-label={`${col.label}列下移`} className="p-0.5 hover:text-brand-600"><ArrowDown className="w-3 h-3" /></button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* 表格设置（严格对标图7：小计 / 合计 / 大写 / 框线 / 固定行数 / 固定行高） */}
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
                    {/* v2.1.16：四类行高分别设置（明细行高 = 旧版「表格行高」；只有明细行需要放参考图片时调高） */}
                    <div className="bg-slate-50 p-2 rounded-sm border border-slate-200 space-y-1.5" data-row-heights>
                      {([
                        { key: 'headerRowHeightMm', label: '表头行高 (mm)' },
                        { key: 'rowHeightMm', label: '明细行高 (mm)' },
                        { key: 'subtotalRowHeightMm', label: '本页小计行高 (mm)' },
                        { key: 'totalRowHeightMm', label: '合计行高 (mm)' },
                      ] as const).map(({ key, label }) => {
                        const effective = tableRowHeightsMm(tableElement);
                        const value = key === 'headerRowHeightMm' ? effective.header
                          : key === 'rowHeightMm' ? effective.body
                            : key === 'subtotalRowHeightMm' ? effective.subtotal : effective.total;
                        const disabled = (key === 'subtotalRowHeightMm' && !tableElement.showPageSubtotal)
                          || (key === 'totalRowHeightMm' && !tableShowsTotalRow(tableElement));
                        return (
                          <div key={key} className={`flex items-center justify-between gap-2 ${disabled ? 'opacity-50' : ''}`}>
                            <span className="text-[11px] text-slate-700 font-medium">{label}</span>
                            <EditorNumberInput
                              key={`${tableElement.id}:${key}`}
                              ariaLabel={label}
                              min={MIN_TABLE_ROW_HEIGHT_MM}
                              max={60}
                              disabled={disabled}
                              value={value}
                              onCommit={(v) => updateTable({ [key]: v } as Partial<PrintElement>)}
                            />
                          </div>
                        );
                      })}
                      <p className="text-[11px] leading-relaxed text-slate-500">明细行可调高以放参考图片；表头、本页小计、合计保持正常高度。</p>
                    </div>

                    {/* v2.1.23：四类行单元格内容垂直对齐（缺省垂直居中 = 旧版效果） */}
                    <div className="bg-slate-50 p-2 rounded-sm border border-slate-200 space-y-1.5" data-row-valign>
                      <p className="text-[11px] text-slate-700 font-semibold">单元格垂直对齐</p>
                      {([
                        { kind: 'header', key: 'headerVAlign', label: '表头' },
                        { kind: 'body', key: 'bodyVAlign', label: '明细' },
                        { kind: 'subtotal', key: 'subtotalVAlign', label: '本页小计' },
                        { kind: 'total', key: 'totalVAlign', label: '合计' },
                      ] as const).map(({ kind, key, label }) => {
                        const value = tableRowVAlign(tableElement, kind);
                        return (
                          <div key={key} className="flex items-center justify-between gap-2">
                            <span className="text-[11px] text-slate-700 font-medium">{label}</span>
                            <div className="inline-flex rounded-sm border border-slate-300 overflow-hidden" role="group" aria-label={`${label}垂直对齐`}>
                              {([['top', '上'], ['middle', '中'], ['bottom', '下']] as const).map(([v, text]) => (
                                <button key={v} type="button" data-valign-option={`${kind}:${v}`} aria-pressed={value === v}
                                  onClick={() => updateTable({ [key]: v } as Partial<PrintElement>)}
                                  className={`px-2 h-6 text-[11px] border-l first:border-l-0 border-slate-300 ${value === v ? 'bg-brand-500 text-white' : 'bg-white text-slate-600 hover:bg-slate-100'}`}>
                                  {text}
                                </button>
                              ))}
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    <label className="flex items-center gap-2 cursor-pointer font-medium text-brand-700">
                      <input
                        type="checkbox"
                        checked={isTableRowsFixed(tableElement)}
                        onChange={(e) => {
                          const fixedRows = tableElement.fixedRows || 6;
                          const patched = elements.map((el) => (el.id === tableElement.id ? { ...el, fixedRowsEnabled: e.target.checked, fixedRows } : el));
                          // 勾选固定行数：表格框恢复为容纳每页行数的高度；取消：表格框收缩为实际高度（commitElements 内同步）
                          commitElements(e.target.checked ? expandTableForFixedRows(tpl, patched, fixedRows) : patched);
                        }}
                        className="accent-brand-500"
                      />
                      <span>固定行数</span>
                    </label>
                    <p className="pl-6 text-[11px] leading-relaxed text-slate-500">
                      {isTableRowsFixed(tableElement)
                        ? '每页固定行数，不足补空行，表格保持设计高度，表格下方内容位置固定。'
                        : '不勾选：表格随商品行数自动伸缩，表格下方的结算、备注、签收等内容紧随表格下移，排满一页才分页（页码与页脚区内容固定在底部）。'}
                    </p>

                    {isTableRowsFixed(tableElement) && (
                      <div className="flex items-center justify-between gap-2 pl-4 bg-brand-50/50 p-2 rounded-sm border border-brand-100">
                        <span className="text-[11px] text-slate-600">每页行数</span>
                        <EditorNumberInput
                          key={`${tableElement.id}:fixedRows`}
                          ariaLabel="每页行数"
                          integer
                          min={1}
                          max={40}
                          value={tableElement.fixedRows ?? 6}
                          onCommit={(v) => updateTable({ fixedRows: v })}
                        />
                      </div>
                    )}

                    <label className="flex items-center gap-2 cursor-pointer font-medium text-brand-700">
                      <input
                        type="checkbox"
                        checked={isTableRowHeightFixed(tableElement)}
                        onChange={(e) => updateTable({ fixedRowHeight: e.target.checked })}
                        className="accent-brand-500"
                      />
                      <span>固定行高</span>
                    </label>
                    <p className="pl-6 text-[11px] leading-relaxed text-slate-500">
                      {isTableRowHeightFixed(tableElement)
                        ? '明细行严格使用上方「明细行高」，内容过长不换行（超出部分省略）；不固定行数时每页行数 = 可用高度 ÷ 明细行高。'
                        : isTableRowsFixed(tableElement)
                          ? '不勾选：内容过长自动换行撑高该行（最小为明细行高）；固定行数时换行可能使表格超出设计高度。'
                          : '不勾选：内容过长自动换行撑高该行（最小为明细行高），按实际行高排版分页。'}
                    </p>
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
