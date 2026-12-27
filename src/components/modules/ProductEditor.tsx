'use client';

import { appAlert, appConfirm, appPrompt } from '@/lib/app-dialog';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, HelpCircle, Plus, Trash2, X } from 'lucide-react';
import {
  CustomProductAttr,
  DEFAULT_PRODUCT_FIELD_CONFIG,
  ProductFieldConfig,
  ProductItem,
  ProductVariantItem,
  ProductVariantSubPrice,
  Role,
  SystemSettings,
} from '@/lib/types';
import { AttachmentUploader } from '@/components/AttachmentUploader';
import { MobileScanButton } from '@/components/MobileScanButton';
import { round2 } from '@/lib/money';
import { MAX_AUX_UNITS } from '@/lib/order-units';
import { hasForbiddenNegativeStock, toProductStockNumber } from '@/lib/product-stock-validation';
import { generateUniqueBarcode } from '@/lib/barcode-generate';

/**
 * v1.39：商品新增 / 修改 / 复制编辑页（独立工作区标签页）。
 * 版式：顶部「基础信息 / 商品价格 / 商品库存」锚点；主单位 + 最多 2 个辅单位 + 开单默认单位；
 * 规格值标签；价格表按「规格 × 单位」逐行编辑；库存表按规格逐行编辑。
 */

const COMMON_UNITS = ['个', '件', '台', '箱', '包', '袋', '瓶', '盒', '卷', '套', '只', '把', '条', '张', '片', '根', '支', '本', '双', '对', '打', '桶', '罐', '米', '千克', '斤', '吨', '升', '组', '次'];
const PRESET_SPEC_LABELS = ['尺寸', '型号', '容量', '颜色', '规格'];

const STANDARD_FIELD_TOGGLES: Array<{ key: keyof Omit<ProductFieldConfig, 'customAttributes'>; label: string }> = [
  { key: 'barcode', label: '条形码' },
  { key: 'category', label: '商品类别' },
  { key: 'supplierName', label: '供应商' },
  { key: 'brand', label: '品牌' },
  { key: 'weight', label: '重量' },
  { key: 'origin', label: '产地' },
  { key: 'taxCode', label: '税收分类编码' },
  { key: 'remark', label: '备注' },
  { key: 'images', label: '图片' },
  { key: 'spec', label: '规格' },
];

interface AuxUnit {
  slot: string;
  unit: string;
  rate: string;
}

interface PriceCell {
  barcode: string;
  purchasePrice: string;
  retailPrice: string;
  wholesalePrice: string;
}

interface RowState {
  key: string;
  id?: string;
  specName: string;
  skuCode: string;
  taxCode: string;
  image: string;
  isDisabled: boolean;
  stockQty: string;
  stockQtyAtOpen?: string;
  /** 已有规格的期初库存（修改时原样回传，不被当前库存覆盖） */
  initialStock: string;
  initialCost: string;
  /** 'base' = 主单位，其余键 = 辅单位 slot */
  prices: Record<string, PriceCell>;
}

let slotSeq = 0;
const newSlot = () => `aux${Date.now().toString(36)}${(slotSeq++).toString(36)}`;
let rowSeq = 0;
const newRowKey = () => `row${Date.now().toString(36)}${(rowSeq++).toString(36)}`;

const emptyCell = (): PriceCell => ({ barcode: '', purchasePrice: '0', retailPrice: '0', wholesalePrice: '0' });
const numStr = (value: unknown, fallback = '0') => (value === null || value === undefined || value === '' ? fallback : String(value));
const toNum = (value: string) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
};
const toStockNum = (value: string) => toProductStockNumber(value);

function cellFromSource(source: { barcode?: string | null; purchasePrice?: unknown; retailPrice?: unknown; wholesalePrice?: unknown } | null | undefined): PriceCell {
  if (!source) return emptyCell();
  return {
    barcode: source.barcode || '',
    purchasePrice: numStr(source.purchasePrice),
    retailPrice: numStr(source.retailPrice),
    wholesalePrice: numStr(source.wholesalePrice),
  };
}

function emptyRow(specName: string, auxUnits: AuxUnit[], taxCode = ''): RowState {
  const prices: Record<string, PriceCell> = { base: emptyCell() };
  auxUnits.forEach((aux) => { prices[aux.slot] = emptyCell(); });
  return { key: newRowKey(), specName, skuCode: '', taxCode, image: '', isDisabled: false, stockQty: '0', initialStock: '0', initialCost: '0', prices };
}

export type ProductEditorMode = 'new' | 'edit' | 'copy';

interface ProductEditorProps {
  mode: ProductEditorMode;
  productId?: string | null;
  role: Role;
  /** v2.1.91：进货价与成本价分别按 sensitive.purchasePrice / sensitive.costPrice 授权（父组件判定） */
  canManagePurchasePrice?: boolean;
  canManageCostPrice?: boolean;
  /** 字段显示配置（productFieldConfig）后端按 products.settings.edit 校验（父组件判定） */
  canEditFieldConfig?: boolean;
  /** 供应商下拉走 GET /api/suppliers，后端校验 suppliers.view（父组件判定）；未传时仅 ADMIN 拉取 */
  canViewSuppliers?: boolean;
  settings: SystemSettings;
  onSettingsUpdated?: (next: SystemSettings) => void;
  onSaved: (product: { id: string; name: string }) => void;
  onCancel: () => void;
  onDirtyChange?: (dirty: boolean) => void;
}

export function ProductEditor({ mode, productId, role, canManagePurchasePrice, canManageCostPrice, canEditFieldConfig, canViewSuppliers, settings, onSettingsUpdated, onSaved, onCancel, onDirtyChange }: ProductEditorProps) {
  const canSeePurchase = canManagePurchasePrice ?? role === 'ADMIN';
  const canManageCost = canManageCostPrice ?? role === 'ADMIN';
  const canEditFieldCfg = canEditFieldConfig ?? role === 'ADMIN';
  const canViewSupplierOptions = canViewSuppliers ?? role === 'ADMIN';
  const isEdit = mode === 'edit';
  const multiUnitAllowed = settings.enableMultiUnit ?? true;

  const [loading, setLoading] = useState(mode !== 'new');
  const [loadError, setLoadError] = useState('');
  const [original, setOriginal] = useState<ProductItem | null>(null);

  const [form, setForm] = useState({
    name: '',
    category: '',
    supplierName: '',
    brand: '',
    weight: '',
    origin: '',
    taxCode: '',
    remark: '',
    spec: '',
    customPrice: '0',
    images: [] as string[],
    customAttrs: {} as Record<string, string>,
    stockAlertEnabled: Boolean(settings.defaultLowStockAlert ?? true),
    minStock: '10',
  });
  const [primaryUnit, setPrimaryUnit] = useState(settings.defaultUnit ?? '');
  const [enableMultiUnit, setEnableMultiUnit] = useState(false);
  const [auxUnits, setAuxUnits] = useState<AuxUnit[]>([]);
  const [defaultSalesUnit, setDefaultSalesUnit] = useState('');
  const [defaultPurchaseUnit, setDefaultPurchaseUnit] = useState('');
  const [hasMultiSpec, setHasMultiSpec] = useState(false);
  const [specLabel, setSpecLabel] = useState('尺寸');
  const [specInput, setSpecInput] = useState('');
  const [enableSpecImage, setEnableSpecImage] = useState(false);
  const [sortMode, setSortMode] = useState(false);
  /** 单规格时只有一行（key = 'main'）；多规格时每个规格值一行 */
  const [mainRow, setMainRow] = useState<RowState>(() => ({ ...emptyRow('', []), key: 'main' }));
  const [variantRows, setVariantRows] = useState<RowState[]>([]);
  const [productBarcode, setProductBarcode] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  /** v2.1.95：保存商品的同步防重入闩（`saving` 是异步 state，同一 tick 的回车连发会建出两个商品） */
  const savingRef = useRef(false);
  /** v2.1.97：字段显示配置也走 PATCH /api/settings，`savingCfg` 是异步 state，同一 tick 内双击「保存」
   *  会发两次写入，后一次用提交时捕获的旧 draftCfg 把前一次新增的属性/开关覆盖回去。 */
  const savingCfgRef = useRef(false);
  const dialogBusyRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [errMsg, setErrMsg] = useState('');
  const [activeAnchor, setActiveAnchor] = useState<'basic' | 'price' | 'stock'>('basic');
  const [suppliers, setSuppliers] = useState<Array<{ id: string; name: string }>>([]);
  const dirtyRef = useRef(false);
  const primaryUnitTouchedRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  // 字段显示配置（「支持更多功能，点击设置」）
  const [fieldCfg, setFieldCfg] = useState<ProductFieldConfig>(() => ({
    ...DEFAULT_PRODUCT_FIELD_CONFIG,
    ...(settings.productFieldConfig || {}),
    customAttributes: settings.productFieldConfig?.customAttributes || [],
  }));
  const [showFieldDrawer, setShowFieldDrawer] = useState(false);
  const [draftCfg, setDraftCfg] = useState<ProductFieldConfig>(fieldCfg);
  const [savingCfg, setSavingCfg] = useState(false);
  const [showAddAttrModal, setShowAddAttrModal] = useState(false);
  const [newAttrName, setNewAttrName] = useState('');
  const [newAttrType, setNewAttrType] = useState<'select' | 'input'>('select');
  const [newAttrOptions, setNewAttrOptions] = useState<string[]>([]);
  const [newAttrOptionInput, setNewAttrOptionInput] = useState('');

  useEffect(() => {
    setFieldCfg({
      ...DEFAULT_PRODUCT_FIELD_CONFIG,
      ...(settings.productFieldConfig || {}),
      customAttributes: settings.productFieldConfig?.customAttributes || [],
    });
  }, [settings.productFieldConfig]);

  useEffect(() => {
    if (mode === 'new' && !primaryUnitTouchedRef.current) setPrimaryUnit(settings.defaultUnit ?? '');
  }, [mode, settings.defaultUnit]);

  function markDirty() {
    if (!dirtyRef.current) {
      dirtyRef.current = true;
      onDirtyChange?.(true);
    }
  }

  // 载入商品（修改 / 复制）
  useEffect(() => {
    if (mode === 'new' || !productId) return;
    let cancelled = false;
    const controller = new AbortController();
    setLoading(true);
    setLoadError('');
    fetch(`/api/products/${productId}`, { signal: controller.signal })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '读取商品失败');
        return data.product as ProductItem;
      })
      .then((p) => {
        if (cancelled) return;
        const copy = mode === 'copy';
        setOriginal(copy ? null : p);
        setForm({
          name: copy ? `${p.name}（复制）` : p.name,
          category: p.category || '',
          supplierName: p.supplierName || '',
          brand: p.brand || '',
          weight: p.weight || '',
          origin: p.origin || '',
          taxCode: p.taxCode || '',
          remark: p.remark || '',
          spec: p.spec || '',
          customPrice: numStr(p.customPrice),
          images: p.images || [],
          customAttrs: (p.customAttrs as Record<string, string>) || {},
          stockAlertEnabled: Boolean(p.stockAlertEnabled),
          minStock: numStr(p.minStock, '10'),
        });
        setPrimaryUnit(p.primaryUnit ?? '');
        const units: AuxUnit[] = Array.isArray(p.multiUnits)
          ? p.multiUnits.filter((u) => u && u.unit).map((u) => ({ slot: newSlot(), unit: u.unit, rate: numStr(u.rate, '1') }))
          : [];
        setAuxUnits(units);
        setEnableMultiUnit(units.length > 0);
        setDefaultSalesUnit(p.defaultSalesUnit || '');
        setDefaultPurchaseUnit(p.defaultPurchaseUnit || '');
        setHasMultiSpec(Boolean(p.hasMultiSpec));
        setSpecLabel(p.specLabel || '尺寸');
        setProductBarcode(copy ? null : p.barcode || null);

        const multiByUnit = new Map((p.multiUnits || []).map((u) => [u.unit, u]));
        const main: RowState = {
          key: 'main',
          specName: '',
          skuCode: p.skuCode || '',
          taxCode: p.taxCode || '',
          image: '',
          isDisabled: false,
          stockQty: copy ? '0' : numStr(p.stockQty),
          stockQtyAtOpen: copy ? '0' : numStr(p.stockQty),
          initialStock: copy ? '0' : numStr(p.initialStock),
          initialCost: numStr(p.initialCost ?? p.costPrice),
          prices: { base: { ...cellFromSource(p), barcode: copy ? '' : p.barcode || '' } },
        };
        units.forEach((aux) => {
          const src = multiByUnit.get(aux.unit);
          main.prices[aux.slot] = { ...cellFromSource(src), barcode: copy ? '' : src?.barcode || '' };
        });
        setMainRow(main);

        const parentTaxCode = (p.taxCode || '').trim();
        const rows: RowState[] = (p.variants || []).map((v: ProductVariantItem) => {
          const subs: ProductVariantSubPrice[] = Array.isArray(v.subPrices) ? v.subPrices : [];
          const variantTaxCode = (v.taxCode || '').trim();
          const row: RowState = {
            key: newRowKey(),
            id: copy ? undefined : v.id,
            specName: v.specName,
            skuCode: v.skuCode || '',
            taxCode: variantTaxCode && variantTaxCode !== parentTaxCode ? variantTaxCode : '',
            image: v.image || '',
            isDisabled: Boolean(v.isDisabled),
            stockQty: copy ? '0' : numStr(v.stockQty),
            stockQtyAtOpen: copy ? '0' : numStr(v.stockQty),
            initialStock: copy ? '0' : numStr(v.initialStock ?? v.stockQty),
            initialCost: numStr(v.initialCost ?? v.purchasePrice),
            prices: { base: { ...cellFromSource(v), barcode: copy ? '' : v.barcode || '' } },
          };
          units.forEach((aux, idx) => {
            const src = subs.find((s) => s.unit === aux.unit) || subs[idx];
            row.prices[aux.slot] = { ...cellFromSource(src), barcode: copy ? '' : src?.barcode || '' };
          });
          return row;
        });
        setVariantRows(rows);
        setEnableSpecImage(rows.some((r) => Boolean(r.image)));
        if (copy) {
          dirtyRef.current = true;
          onDirtyChange?.(true);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled && !controller.signal.aborted) setLoadError(err instanceof Error ? err.message : '读取商品失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; controller.abort(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, productId]);

  useEffect(() => {
    // v2.1.91：无 suppliers.view 时不拉供应商下拉（接口 403）；失败静默保留空建议，供应商名仍可手填
    if (!fieldCfg.supplierName || !canViewSupplierOptions || suppliers.length > 0) return;
    const controller = new AbortController();
    fetch('/api/suppliers?page=1&pageSize=100', { signal: controller.signal })
      .then((r) => (r.ok ? r.json() : { items: [] }))
      .then((d) => { if (!controller.signal.aborted) setSuppliers(d.items || []); })
      .catch(() => {});
    return () => controller.abort();
  }, [fieldCfg.supplierName, canViewSupplierOptions, suppliers.length]);

  const activeAux = useMemo(
    () => (enableMultiUnit && multiUnitAllowed ? auxUnits : []),
    [enableMultiUnit, multiUnitAllowed, auxUnits],
  );
  const validAux = useMemo(() => activeAux.filter((a) => a.unit.trim() && toNum(a.rate) > 0), [activeAux]);
  const unitChoices = useMemo(() => {
    const mainUnit = primaryUnit.trim();
    return [...(mainUnit ? [mainUnit] : []), ...validAux.map((a) => a.unit.trim())];
  }, [primaryUnit, validAux]);
  const rows: RowState[] = hasMultiSpec ? variantRows : [mainRow];
  const activeCustomAttrs = fieldCfg.customAttributes.filter((a) => a.enabled);
  const specHeader = specLabel.trim() || '规格';

  // 默认单位被删掉时回到主单位
  useEffect(() => {
    if (defaultSalesUnit && !unitChoices.includes(defaultSalesUnit)) setDefaultSalesUnit('');
    if (defaultPurchaseUnit && !unitChoices.includes(defaultPurchaseUnit)) setDefaultPurchaseUnit('');
  }, [unitChoices, defaultSalesUnit, defaultPurchaseUnit]);

  function updateForm<K extends keyof typeof form>(key: K, value: (typeof form)[K]) {
    setForm((prev) => ({ ...prev, [key]: value }));
    markDirty();
  }

  function updateRow(rowKey: string, patch: Partial<RowState>) {
    markDirty();
    if (rowKey === 'main') setMainRow((prev) => ({ ...prev, ...patch }));
    else setVariantRows((prev) => prev.map((r) => (r.key === rowKey ? { ...r, ...patch } : r)));
  }

  function updateCell(rowKey: string, slot: string, field: keyof PriceCell, value: string) {
    markDirty();
    const apply = (r: RowState): RowState => ({ ...r, prices: { ...r.prices, [slot]: { ...(r.prices[slot] || emptyCell()), [field]: value } } });
    if (rowKey === 'main') setMainRow((prev) => apply(prev));
    else setVariantRows((prev) => prev.map((r) => (r.key === rowKey ? apply(r) : r)));
  }

  function applyToAllRows(mutate: (r: RowState) => RowState) {
    markDirty();
    if (hasMultiSpec) setVariantRows((prev) => prev.map(mutate));
    else setMainRow((prev) => mutate(prev));
  }

  async function batchPrice(field: 'purchasePrice' | 'retailPrice' | 'wholesalePrice', label: string) {
    if (dialogBusyRef.current) return;
    dialogBusyRef.current = true;
    try {
      const input = (await appPrompt(`批量设置${label}（主单位价格，辅单位按换算率自动计算；留空取消）`));
      if (input === null || input.trim() === '' || !mountedRef.current) return;
      const value = Number(input);
      if (!Number.isFinite(value) || value < 0) {
        appAlert('请输入不小于 0 的数字');
        return;
      }
      applyToAllRows((r) => {
        const prices: Record<string, PriceCell> = { ...r.prices, base: { ...(r.prices.base || emptyCell()), [field]: String(value) } };
        validAux.forEach((aux) => {
          prices[aux.slot] = { ...(prices[aux.slot] || emptyCell()), [field]: String(round2(value * toNum(aux.rate))) };
        });
        return { ...r, prices };
      });
    } finally {
      dialogBusyRef.current = false;
    }
  }

  async function batchSku() {
    if (dialogBusyRef.current) return;
    dialogBusyRef.current = true;
    try {
      const input = (await appPrompt('批量设置编号/货号（应用到所有规格；留空取消）'));
      if (input === null || input.trim() === '' || !mountedRef.current) return;
      applyToAllRows((r) => ({ ...r, skuCode: input.trim() }));
    } finally {
      dialogBusyRef.current = false;
    }
  }

  function autoGenerateBarcodes() {
    const used = new Set<string>();
    rows.forEach((r) => Object.values(r.prices).forEach((c) => { if (c.barcode.trim()) used.add(c.barcode.trim()); }));
    const slots = ['base', ...validAux.map((a) => a.slot)];
    // v2.1.91：先把空条码要用的编码全部算好再看写状态——旧代码在状态 updater 里 `for (;;)` 生成，
    // 前缀过长时永远跳不出来（编辑页卡死），且生成失败会污染 updater。这里重试封顶 1000 次，
    // 用尽就让 `generateUniqueBarcode` 抛错，在外面弹出提示，表单不做任何改动。
    const assigned = new Map<string, string>();
    try {
      rows.forEach((r) => {
        slots.forEach((slot) => {
          const cell = r.prices[slot] || emptyCell();
          if (!cell.barcode.trim()) assigned.set(`${r.key}|${slot}`, generateUniqueBarcode(settings.barcodePrefix, used));
        });
      });
    } catch (err) {
      appAlert(err instanceof Error ? err.message : '自动生成条码失败，请手动填写');
      return;
    }
    applyToAllRows((r) => {
      const prices = { ...r.prices };
      slots.forEach((slot) => {
        const code = assigned.get(`${r.key}|${slot}`);
        if (!code) return;
        const cell = prices[slot] || emptyCell();
        if (!cell.barcode.trim()) prices[slot] = { ...cell, barcode: code };
      });
      return { ...r, prices };
    });
  }

  function addAuxUnit() {
    if (auxUnits.length >= MAX_AUX_UNITS) return;
    const aux: AuxUnit = { slot: newSlot(), unit: '', rate: '' };
    setAuxUnits((prev) => [...prev, aux]);
    setMainRow((prev) => ({ ...prev, prices: { ...prev.prices, [aux.slot]: emptyCell() } }));
    setVariantRows((prev) => prev.map((r) => ({ ...r, prices: { ...r.prices, [aux.slot]: emptyCell() } })));
    markDirty();
  }

  function removeAuxUnit(slot: string) {
    setAuxUnits((prev) => prev.filter((a) => a.slot !== slot));
    markDirty();
  }

  function updateAuxUnit(slot: string, patch: Partial<AuxUnit>) {
    setAuxUnits((prev) => prev.map((a) => (a.slot === slot ? { ...a, ...patch } : a)));
    markDirty();
  }

  function toggleMultiUnit(checked: boolean) {
    setEnableMultiUnit(checked);
    if (checked && auxUnits.length === 0) addAuxUnit();
    markDirty();
  }

  function addSpecValues() {
    const parts = specInput.split(/[,，、;；\n]+/).map((s) => s.trim()).filter(Boolean);
    if (parts.length === 0) return;
    const existing = new Set(variantRows.map((r) => r.specName));
    const added = parts.filter((p) => !existing.has(p) && (existing.add(p), true)).map((p) => emptyRow(p, auxUnits, ''));
    if (added.length) {
      setVariantRows((prev) => [...prev, ...added]);
      markDirty();
    }
    setSpecInput('');
  }

  async function removeSpec(rowKey: string) {
    if (dialogBusyRef.current) return;
    dialogBusyRef.current = true;
    try {
      const row = variantRows.find((r) => r.key === rowKey);
      if (row?.id && Number(row.stockQty) !== 0 && !(await appConfirm(`规格「${row.specName}」当前库存不为 0，确定删除吗？`))) return;
      if (!mountedRef.current) return;
      setVariantRows((prev) => prev.filter((r) => r.key !== rowKey));
      markDirty();
    } finally {
      dialogBusyRef.current = false;
    }
  }

  function moveSpec(index: number, delta: -1 | 1) {
    setVariantRows((prev) => {
      const next = [...prev];
      const target = index + delta;
      if (target < 0 || target >= next.length) return prev;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
    markDirty();
  }

  function toggleMultiSpec(checked: boolean) {
    if (!checked && original?.hasMultiSpec) return;
    setHasMultiSpec(checked);
    markDirty();
  }

  function scrollToSection(section: 'basic' | 'price' | 'stock') {
    setActiveAnchor(section);
    document.getElementById(`prod-edit-${section}-${productId || mode}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function handleScroll() {
    const container = scrollRef.current;
    if (!container) return;
    const top = container.getBoundingClientRect().top + 80;
    const order: Array<'basic' | 'price' | 'stock'> = ['basic', 'price', 'stock'];
    let current: 'basic' | 'price' | 'stock' = 'basic';
    for (const section of order) {
      const el = document.getElementById(`prod-edit-${section}-${productId || mode}`);
      if (el && el.getBoundingClientRect().top <= top) current = section;
    }
    if (current !== activeAnchor) setActiveAnchor(current);
  }

  function cellPayload(cell: PriceCell | undefined, aux: AuxUnit) {
    const c = cell || emptyCell();
    return {
      unit: aux.unit.trim(),
      rate: toNum(aux.rate),
      barcode: c.barcode.trim() || undefined,
      purchasePrice: toNum(c.purchasePrice),
      retailPrice: toNum(c.retailPrice),
      wholesalePrice: toNum(c.wholesalePrice),
    };
  }

  function validate(): string {
    if (!form.name.trim()) return '请填写商品名称';
    if (!primaryUnit.trim()) return '请填写主单位';
    const stockValues = hasMultiSpec ? variantRows.map((row) => row.stockQty) : [mainRow.stockQty];
    if (hasForbiddenNegativeStock(stockValues, settings.allowNegativeStock ?? true)) {
      return hasMultiSpec ? '规格库存不能为负数' : '商品库存不能为负数';
    }
    if (enableMultiUnit) {
      const names = new Set<string>([primaryUnit.trim()]);
      for (const [idx, aux] of activeAux.entries()) {
        if (!aux.unit.trim()) return `请填写辅单位${idx + 1}的名称，或删除该辅单位`;
        if (!(toNum(aux.rate) > 0)) return `请填写辅单位「${aux.unit}」的换算数量（大于 0）`;
        if (names.has(aux.unit.trim())) return `单位「${aux.unit}」重复`;
        names.add(aux.unit.trim());
      }
    }
    if (hasMultiSpec && variantRows.length === 0) return '启用多规格时，请至少添加一个规格值';
    const codes = new Map<string, string>();
    for (const r of rows) {
      for (const [slot, cell] of Object.entries(r.prices)) {
        if (slot !== 'base' && !validAux.some((a) => a.slot === slot)) continue;
        const code = cell.barcode.trim();
        if (!code) continue;
        if (codes.has(code)) return `条形码 ${code} 重复（${codes.get(code)}）`;
        codes.set(code, r.specName || '主单位');
      }
    }
    return '';
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    // v2.1.93/v2.1.95：保存是写操作，防重入——连点/回车连按会先后发出两次 POST，建出两个商品。
    if (savingRef.current) return;
    const problem = validate();
    if (problem) {
      setErrMsg(problem);
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setErrMsg('');
    try {
      // v2.2.38：全局关闭「多单位」设置时，仍保留商品原有的辅单位/换算率/辅单位价格/条码，
      // 旧代码此时 validAux 为空，保存一次就会把 multifUnits 与辅单位价格全部清掉。
      const unitList = multiUnitAllowed ? validAux : auxUnits.filter((a) => a.unit.trim() && toNum(a.rate) > 0);
      const base = mainRow.prices.base || emptyCell();
      const payload: Record<string, unknown> = {
        name: form.name.trim(),
        category: form.category.trim() || null,
        supplierName: form.supplierName.trim() || null,
        brand: form.brand.trim() || null,
        weight: form.weight.trim() || null,
        origin: form.origin.trim() || null,
        taxCode: form.taxCode.trim() || null,
        remark: form.remark.trim() || null,
        primaryUnit: primaryUnit.trim(),
        defaultSalesUnit: defaultSalesUnit && defaultSalesUnit !== primaryUnit.trim() ? defaultSalesUnit : null,
        defaultPurchaseUnit: defaultPurchaseUnit && defaultPurchaseUnit !== primaryUnit.trim() ? defaultPurchaseUnit : null,
        hasMultiSpec,
        images: form.images,
        customAttrs: form.customAttrs,
        customPrice: toNum(form.customPrice),
        stockAlertEnabled: form.stockAlertEnabled,
        minStock: toNum(form.minStock),
      };
      if (hasMultiSpec) {
        Object.assign(payload, {
          barcode: productBarcode,
          spec: null,
          specLabel: specHeader,
          multiUnits: unitList.length ? unitList.map((aux) => ({ unit: aux.unit.trim(), rate: toNum(aux.rate) })) : null,
          variants: variantRows.map((r, idx) => {
            const b = r.prices.base || emptyCell();
            return {
              id: r.id,
              stockQtyAtOpen: isEdit ? toStockNum(r.stockQtyAtOpen ?? r.stockQty) : undefined,
              specName: r.specName.trim(),
              skuCode: r.skuCode.trim() || null,
              taxCode: r.taxCode.trim() || form.taxCode.trim() || null,
              barcode: b.barcode.trim() || null,
              image: enableSpecImage ? r.image || null : null,
              purchasePrice: toNum(b.purchasePrice),
              retailPrice: toNum(b.retailPrice),
              wholesalePrice: toNum(b.wholesalePrice),
              subPrices: unitList.length ? unitList.map((aux) => cellPayload(r.prices[aux.slot], aux)) : null,
              initialStock: r.id ? toStockNum(r.initialStock) : toStockNum(r.stockQty),
              stockQty: toStockNum(r.stockQty),
              initialCost: toNum(r.initialCost),
              isDisabled: r.isDisabled,
              sortOrder: idx,
            };
          }),
        });
      } else {
        Object.assign(payload, {
          barcode: base.barcode.trim() || null,
          skuCode: mainRow.skuCode.trim() || null,
          spec: form.spec.trim() || null,
          specLabel: null,
          multiUnits: unitList.length ? unitList.map((aux) => cellPayload(mainRow.prices[aux.slot], aux)) : null,
          purchasePrice: toNum(base.purchasePrice),
          retailPrice: toNum(base.retailPrice),
          wholesalePrice: toNum(base.wholesalePrice),
          initialStock: isEdit ? toStockNum(mainRow.initialStock) : toStockNum(mainRow.stockQty),
          stockQty: toStockNum(mainRow.stockQty),
          stockQtyAtOpen: isEdit ? toStockNum(mainRow.stockQtyAtOpen ?? mainRow.stockQty) : undefined,
          initialCost: toNum(mainRow.initialCost),
          variants: [],
        });
      }
      const res = await fetch(isEdit ? `/api/products/${productId}` : '/api/products', {
        method: isEdit ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrMsg(data.error || '保存商品失败');
        return;
      }
      dirtyRef.current = false;
      onDirtyChange?.(false);
      const saved = (data.product || data) as { id?: string; name?: string };
      onSaved({ id: saved.id || productId || '', name: saved.name || form.name.trim() });
    } catch {
      setErrMsg('网络异常或服务器响应错误，请重试');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  async function handleCancel() {
    if (dialogBusyRef.current) return;
    dialogBusyRef.current = true;
    try {
      if (dirtyRef.current && !(await appConfirm('有未保存的修改，确定放弃吗？'))) return;
      if (!mountedRef.current) return;
      dirtyRef.current = false;
      onDirtyChange?.(false);
      onCancel();
    } finally {
      dialogBusyRef.current = false;
    }
  }

  async function saveFieldConfig() {
    if (savingCfgRef.current) return;
    savingCfgRef.current = true;
    setSavingCfg(true);
    try {
      const res = await fetch('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ productFieldConfig: draftCfg }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        appAlert(d.error || `保存商品字段配置失败（HTTP ${res.status}）`);
        return;
      }
      setFieldCfg(draftCfg);
      if (d.settings) onSettingsUpdated?.(d.settings);
      setShowFieldDrawer(false);
    } catch {
      appAlert('保存商品字段配置失败，请检查服务器连接');
    } finally {
      savingCfgRef.current = false;
      setSavingCfg(false);
    }
  }

  function handleConfirmAddAttr() {
    const trimmed = newAttrName.trim();
    if (!trimmed) {
      appAlert('请输入属性名称');
      return;
    }
    const finalOptions =
      newAttrType === 'select'
        ? [...new Set([...newAttrOptions, ...(newAttrOptionInput.trim() ? [newAttrOptionInput.trim()] : [])])]
        : [];
    const created: CustomProductAttr = { id: `attr_${Date.now()}`, name: trimmed, type: newAttrType, options: finalOptions, enabled: true };
    setDraftCfg((prev) => ({ ...prev, customAttributes: [...prev.customAttributes, created] }));
    setNewAttrName('');
    setNewAttrType('select');
    setNewAttrOptions([]);
    setNewAttrOptionInput('');
    setShowAddAttrModal(false);
  }

  if (loading) return <div className="h-full flex items-center justify-center text-sm text-slate-500 bg-white">正在读取商品...</div>;
  if (loadError) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-3 bg-white text-sm">
        <div className="text-red-600">{loadError}</div>
        <button type="button" onClick={onCancel} className="px-4 py-1.5 border border-slate-300 rounded-sm">关闭</button>
      </div>
    );
  }

  const sid = productId || mode;
  const labelCls = 'w-24 text-right text-slate-600 shrink-0';
  const inputCls = 'flex-1 min-w-0 h-8 px-2.5 border border-slate-300 rounded-sm focus:border-brand-500 focus:outline-hidden bg-white';
  const thCls = 'py-2 px-2 text-center border-r border-slate-200 font-semibold whitespace-nowrap';
  const tdInput = 'w-full h-8 px-1 text-center font-mono bg-transparent focus:outline-hidden focus:bg-brand-50';
  const unitRows: Array<{ slot: string; unit: string }> = [{ slot: 'base', unit: primaryUnit.trim() || '主单位' }, ...validAux.map((a) => ({ slot: a.slot, unit: a.unit.trim() }))];

  return (
    <form onSubmit={handleSave} onKeyDownCapture={(event) => {
      if (event.key !== 'Enter') return;
      const target = event.target;
      if (target instanceof HTMLInputElement && target.type !== 'submit' && target.type !== 'button') {
        event.preventDefault();
      }
    }} className="flex flex-col h-full bg-white relative">
      <datalist id={`unit-options-${sid}`}>
        {COMMON_UNITS.map((u) => <option key={u} value={u} />)}
      </datalist>

      {/* 顶部锚点 */}
      <div className="px-6 border-b border-slate-200 flex items-center justify-between gap-4 text-sm">
        <div className="flex items-center gap-8">
          {([['basic', '基础信息'], ['price', '商品价格'], ['stock', '商品库存']] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => scrollToSection(key)}
              className={`py-3 border-b-2 ${activeAnchor === key ? 'border-brand-500 text-brand-600 font-semibold' : 'border-transparent text-slate-600 hover:text-brand-600'}`}
            >
              {label}
            </button>
          ))}
        </div>
        {canEditFieldCfg && (
        <div className="text-xs text-slate-500">
          支持更多功能，
          <button
            type="button"
            onClick={() => {
              setDraftCfg({ ...fieldCfg, customAttributes: fieldCfg.customAttributes.map((a) => ({ ...a })) });
              setShowFieldDrawer(true);
            }}
            className="text-brand-600 hover:underline font-medium"
          >
            点击设置
          </button>
        </div>
        )}
      </div>

      <div ref={scrollRef} onScroll={handleScroll} className="flex-1 overflow-auto px-6 py-5 space-y-8 text-xs">
        {errMsg && <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-sm">{errMsg}</div>}

        {/* ── 基础信息 ── */}
        <section id={`prod-edit-basic-${sid}`} className="space-y-3 scroll-mt-4">
          <h3 className="font-semibold text-sm text-slate-800">基础信息</h3>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-x-10 gap-y-3 max-w-5xl">
            <label className="flex items-center gap-2">
              <span className={labelCls}>商品名称<span className="text-red-500">*</span></span>
              <input required value={form.name} onChange={(e) => updateForm('name', e.target.value)} className={inputCls} />
            </label>
            {fieldCfg.brand && (
              <label className="flex items-center gap-2">
                <span className={labelCls}>品牌</span>
                <input value={form.brand} onChange={(e) => updateForm('brand', e.target.value)} className={inputCls} />
              </label>
            )}
            {fieldCfg.taxCode && (
              <label className="flex items-center gap-2">
                <span className={labelCls}>税收分类编码</span>
                <input value={form.taxCode} onChange={(e) => updateForm('taxCode', e.target.value)} className={inputCls} />
              </label>
            )}
            {fieldCfg.remark && (
              <label className="flex items-center gap-2">
                <span className={labelCls}>备注</span>
                <input value={form.remark} onChange={(e) => updateForm('remark', e.target.value)} className={inputCls} />
              </label>
            )}
            {fieldCfg.category && (
              <label className="flex items-center gap-2">
                <span className={labelCls}>商品类别</span>
                <input value={form.category} onChange={(e) => updateForm('category', e.target.value)} placeholder="如 厨房用品 / 五金电器" className={inputCls} />
              </label>
            )}
            {fieldCfg.supplierName && (
              <label className="flex items-center gap-2">
                <span className={labelCls}>供应商</span>
                <input list={`supplier-options-${sid}`} value={form.supplierName} onChange={(e) => updateForm('supplierName', e.target.value)} placeholder="选择或输入默认供应商" className={inputCls} />
                <datalist id={`supplier-options-${sid}`}>
                  {suppliers.map((s) => <option key={s.id} value={s.name} />)}
                </datalist>
              </label>
            )}
            {fieldCfg.weight && (
              <label className="flex items-center gap-2">
                <span className={labelCls}>重量</span>
                <input value={form.weight} onChange={(e) => updateForm('weight', e.target.value)} placeholder="如 500g / 2.5kg" className={inputCls} />
              </label>
            )}
            {fieldCfg.origin && (
              <label className="flex items-center gap-2">
                <span className={labelCls}>产地</span>
                <input value={form.origin} onChange={(e) => updateForm('origin', e.target.value)} className={inputCls} />
              </label>
            )}
            {activeCustomAttrs.map((attr) => (
              <label key={attr.id} className="flex items-center gap-2">
                <span className={`${labelCls} truncate`} title={attr.name}>{attr.name}</span>
                {attr.type === 'select' ? (
                  <select value={form.customAttrs[attr.name] || ''} onChange={(e) => updateForm('customAttrs', { ...form.customAttrs, [attr.name]: e.target.value })} className={inputCls}>
                    <option value="">请选择{attr.name}</option>
                    {attr.options.map((opt) => <option key={opt} value={opt}>{opt}</option>)}
                  </select>
                ) : (
                  <input value={form.customAttrs[attr.name] || ''} onChange={(e) => updateForm('customAttrs', { ...form.customAttrs, [attr.name]: e.target.value })} placeholder={`请输入${attr.name}`} className={inputCls} />
                )}
              </label>
            ))}
          </div>

          {/* 主单位 + 多单位 */}
          <div className="flex items-center gap-2 max-w-5xl">
            <span className={labelCls}>主单位<span className="text-red-500">*</span></span>
            <input
              list={`unit-options-${sid}`}
              value={primaryUnit}
              onChange={(e) => { primaryUnitTouchedRef.current = true; setPrimaryUnit(e.target.value); markDirty(); }}
              placeholder="如 个 / 台 / 瓶"
              className="w-60 h-8 px-2.5 border border-slate-300 rounded-sm focus:border-brand-500 focus:outline-hidden"
            />
            {multiUnitAllowed && (
              <label className="inline-flex items-center gap-1.5 cursor-pointer ml-3">
                <input type="checkbox" checked={enableMultiUnit} onChange={(e) => toggleMultiUnit(e.target.checked)} className="w-4 h-4 accent-brand-500" />
                <span>启用多单位</span>
              </label>
            )}
          </div>

          {multiUnitAllowed && enableMultiUnit && (
            <div className="ml-[6.5rem] max-w-4xl space-y-3">
              {auxUnits.map((aux, idx) => (
                <div key={aux.slot} className="flex items-center gap-3 px-4 py-3 bg-slate-50 border border-slate-200 rounded-sm">
                  <span className="text-slate-600 whitespace-nowrap">辅单位{idx + 1}</span>
                  <input
                    list={`unit-options-${sid}`}
                    value={aux.unit}
                    onChange={(e) => updateAuxUnit(aux.slot, { unit: e.target.value })}
                    placeholder="选择或输入单位，如 箱"
                    className="w-44 h-8 px-2.5 border border-slate-300 rounded-sm bg-white focus:border-brand-500 focus:outline-hidden"
                  />
                  {aux.unit.trim() && (
                    <div className="flex items-center gap-2">
                      <span className="text-slate-600 whitespace-nowrap">1 {aux.unit.trim()} =</span>
                      <div className="flex items-center border border-slate-300 rounded-sm bg-white">
                        <input
                          type="number"
                          step="any"
                          min="0"
                          value={aux.rate}
                          onChange={(e) => updateAuxUnit(aux.slot, { rate: e.target.value })}
                          className="w-24 h-8 px-2 font-mono focus:outline-hidden rounded-l"
                        />
                        <span className="px-3 h-8 leading-8 border-l border-slate-300 bg-slate-50 text-slate-600 rounded-r">{primaryUnit.trim() || '主单位'}</span>
                      </div>
                    </div>
                  )}
                  <button type="button" onClick={() => removeAuxUnit(aux.slot)} className="ml-auto text-slate-400 hover:text-red-500" title={`删除辅单位${idx + 1}`} aria-label={`删除辅单位${idx + 1}`}>
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ))}
              {auxUnits.length < MAX_AUX_UNITS && (
                <button type="button" onClick={addAuxUnit} className="inline-flex items-center gap-1 px-4 h-8 border border-slate-300 rounded-sm bg-white hover:border-brand-500 hover:text-brand-600">
                  <Plus className="w-4 h-4" /> 添加
                </button>
              )}
              <div className="text-slate-600 pt-1">请选择开单默认单位</div>
              <div className="flex flex-wrap items-center gap-6 px-4 py-3 bg-slate-50 border border-slate-200 rounded-sm">
                <label className="flex items-center gap-2">
                  <span className="text-slate-600">销售单位</span>
                  <select value={defaultSalesUnit || unitChoices[0] || ''} onChange={(e) => { setDefaultSalesUnit(e.target.value); markDirty(); }} className="w-32 h-8 px-2 border border-slate-300 rounded-sm bg-white">
                    {unitChoices.map((u) => <option key={u} value={u}>{u}</option>)}
                  </select>
                </label>
                <label className="flex items-center gap-2">
                  <span className="text-slate-600">进货单位</span>
                  <select value={defaultPurchaseUnit || unitChoices[0] || ''} onChange={(e) => { setDefaultPurchaseUnit(e.target.value); markDirty(); }} className="w-32 h-8 px-2 border border-slate-300 rounded-sm bg-white">
                    {unitChoices.map((u) => <option key={u} value={u}>{u}</option>)}
                  </select>
                </label>
              </div>
            </div>
          )}

          {/* 规格 */}
          <div className="flex items-center gap-2 max-w-5xl">
            <span className={labelCls}>规格</span>
            {!hasMultiSpec && fieldCfg.spec && (
              <input value={form.spec} onChange={(e) => updateForm('spec', e.target.value)} placeholder="单规格商品可填，如 2P/32A、300ml" className="w-60 h-8 px-2.5 border border-slate-300 rounded-sm focus:border-brand-500 focus:outline-hidden" />
            )}
            {(settings.enableMultiSpec ?? true) && (
              <label className={`inline-flex items-center gap-1.5 ml-3 ${original?.hasMultiSpec ? 'text-slate-400' : 'cursor-pointer'}`} title={original?.hasMultiSpec ? '已启用多规格的商品不能改回单规格' : ''}>
                <input type="checkbox" checked={hasMultiSpec} disabled={Boolean(original?.hasMultiSpec)} onChange={(e) => toggleMultiSpec(e.target.checked)} className="w-4 h-4 accent-brand-500" />
                <span>启用多规格</span>
                <span title="一个商品有多个尺寸/型号/颜色时启用，每个规格单独设置价格、条码和库存"><HelpCircle className="w-3.5 h-3.5 text-slate-400" /></span>
              </label>
            )}
          </div>

          {hasMultiSpec && (
            <div className="ml-[6.5rem] max-w-4xl px-5 py-4 bg-slate-50 border border-slate-200 rounded-sm space-y-4">
              <div className="flex flex-wrap items-center gap-4">
                <span className="w-14 text-slate-600">规格</span>
                <input
                  list={`spec-label-options-${sid}`}
                  value={specLabel}
                  onChange={(e) => { setSpecLabel(e.target.value); markDirty(); }}
                  className="w-48 h-8 px-2.5 border border-slate-300 rounded-sm bg-white focus:border-brand-500 focus:outline-hidden"
                />
                <datalist id={`spec-label-options-${sid}`}>
                  {PRESET_SPEC_LABELS.map((l) => <option key={l} value={l} />)}
                </datalist>
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input type="checkbox" checked={enableSpecImage} onChange={(e) => { setEnableSpecImage(e.target.checked); markDirty(); }} className="w-4 h-4 accent-brand-500" />
                  <span>设置规格图片</span>
                </label>
                <button type="button" onClick={() => setSortMode((s) => !s)} className="ml-auto text-brand-600 hover:underline">
                  {sortMode ? '完成排序' : '自定义排序'}
                </button>
              </div>
              <div className="flex items-start gap-4">
                <span className="w-14 text-slate-600 pt-1.5">规格值</span>
                <div className="flex-1 flex flex-wrap items-center gap-1.5 min-h-[2.25rem] px-2 py-1 border border-slate-300 rounded-sm bg-white">
                  {variantRows.map((r, idx) => (
                    <span key={r.key} className={`inline-flex items-center gap-1 h-6 px-2 rounded-sm border ${r.isDisabled ? 'border-slate-200 bg-slate-100 text-slate-400' : 'border-slate-300 bg-slate-50 text-slate-700'}`}>
                      {sortMode && (
                        <button type="button" onClick={() => moveSpec(idx, -1)} disabled={idx === 0} className="text-slate-400 hover:text-brand-600 disabled:opacity-30" aria-label={`前移 ${r.specName}`}>
                          <ArrowLeft className="w-3 h-3" />
                        </button>
                      )}
                      {r.specName}
                      {sortMode ? (
                        <button type="button" onClick={() => moveSpec(idx, 1)} disabled={idx === variantRows.length - 1} className="text-slate-400 hover:text-brand-600 disabled:opacity-30" aria-label={`后移 ${r.specName}`}>
                          <ArrowRight className="w-3 h-3" />
                        </button>
                      ) : (
                        <button type="button" onClick={() => removeSpec(r.key)} className="text-slate-400 hover:text-red-500" aria-label={`删除规格 ${r.specName}`}>
                          <X className="w-3 h-3" />
                        </button>
                      )}
                    </span>
                  ))}
                  <input
                    value={specInput}
                    onChange={(e) => setSpecInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        addSpecValues();
                      }
                    }}
                    onBlur={addSpecValues}
                    placeholder={variantRows.length ? '' : '输入规格值后按回车，多个可用逗号分隔'}
                    className="flex-1 min-w-[10rem] h-6 px-1 focus:outline-hidden"
                  />
                </div>
              </div>
              {enableSpecImage && variantRows.length > 0 && (
                <div className="flex items-start gap-4">
                  <span className="w-14 text-slate-600 pt-1.5">规格图片</span>
                  <div className="flex-1 flex flex-wrap gap-4">
                    {variantRows.map((r) => (
                      <div key={r.key} className="flex flex-col items-center gap-1">
                        <AttachmentUploader urls={r.image ? [r.image] : []} onChange={(urls) => updateRow(r.key, { image: urls[0] || '' })} label="上传" maxCount={1} />
                        <span className="text-slate-500">{r.specName}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {fieldCfg.images && (
            <div className="flex items-start gap-2">
              <span className={`${labelCls} pt-2`}>商品图片</span>
              <AttachmentUploader urls={form.images} onChange={(images) => updateForm('images', images)} label="上传图片" maxCount={5} />
            </div>
          )}
        </section>

        {/* ── 商品价格 ── */}
        <section id={`prod-edit-price-${sid}`} className="space-y-3 scroll-mt-4">
          <h3 className="font-semibold text-sm text-slate-800">商品价格</h3>
          {hasMultiSpec && variantRows.length === 0 ? (
            <div className="p-4 border border-dashed border-slate-300 rounded-sm text-slate-400 text-center">请先在「规格值」中添加规格</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border border-slate-200 min-w-[52rem]">
                <thead className="bg-[#f2f5f9] text-slate-700">
                  <tr>
                    {hasMultiSpec && <th className={thCls}>{specHeader}</th>}
                    <th className={thCls}>单位</th>
                    <th className={thCls}>
                      编号/货号
                      <button type="button" onClick={batchSku} className="block mx-auto text-brand-600 font-normal hover:underline">批量</button>
                    </th>
                    <th className={thCls}>
                      条形码
                      <button type="button" onClick={autoGenerateBarcodes} className="block mx-auto text-brand-600 font-normal hover:underline">自动生成</button>
                    </th>
                    {canSeePurchase && (
                      <th className={thCls}>
                        进货价
                        <button type="button" onClick={() => batchPrice('purchasePrice', '进货价')} className="block mx-auto text-brand-600 font-normal hover:underline">批量</button>
                      </th>
                    )}
                    <th className={thCls}>
                      零售价
                      <button type="button" onClick={() => batchPrice('retailPrice', '零售价')} className="block mx-auto text-brand-600 font-normal hover:underline">批量</button>
                    </th>
                    <th className={thCls}>
                      批发价
                      <button type="button" onClick={() => batchPrice('wholesalePrice', '批发价')} className="block mx-auto text-brand-600 font-normal hover:underline">批量</button>
                    </th>
                    {!hasMultiSpec && <th className={thCls}>自定义价</th>}
                    {hasMultiSpec && <th className="py-2 px-2 text-center font-semibold">停用</th>}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) =>
                    unitRows.map((u, unitIdx) => {
                      const cell = r.prices[u.slot] || emptyCell();
                      const first = unitIdx === 0;
                      const span = unitRows.length;
                      return (
                        <tr key={`${r.key}-${u.slot}`} className={`border-t border-slate-200 ${r.isDisabled ? 'bg-slate-50 text-slate-400' : ''}`}>
                          {hasMultiSpec && first && <td rowSpan={span} className="py-2 px-2 text-center border-r border-slate-200">{r.specName}</td>}
                          <td className="py-2 px-2 text-center border-r border-slate-200 whitespace-nowrap">{u.unit}</td>
                          {first && (
                            <td rowSpan={span} className="p-1 border-r border-slate-200">
                              <input value={r.skuCode} onChange={(e) => updateRow(r.key, { skuCode: e.target.value })} aria-label={`${r.specName || form.name} 编号/货号`} className={tdInput} />
                            </td>
                          )}
                          <td className="p-1 border-r border-slate-200">
                            <div className="flex items-center gap-1"><input value={cell.barcode} onChange={(e) => updateCell(r.key, u.slot, 'barcode', e.target.value)} aria-label={`${r.specName || form.name} ${u.unit} 条形码`} className={tdInput} /><MobileScanButton compact label="扫描条码填入" onScan={(code) => updateCell(r.key, u.slot, 'barcode', code)} /></div>
                          </td>
                          {canSeePurchase && (
                            <td className="p-1 border-r border-slate-200">
                              <input type="number" step="any" min="0" value={cell.purchasePrice} onChange={(e) => updateCell(r.key, u.slot, 'purchasePrice', e.target.value)} aria-label={`${r.specName || form.name} ${u.unit} 进货价`} className={tdInput} />
                            </td>
                          )}
                          <td className="p-1 border-r border-slate-200">
                            <input type="number" step="any" min="0" value={cell.retailPrice} onChange={(e) => updateCell(r.key, u.slot, 'retailPrice', e.target.value)} aria-label={`${r.specName || form.name} ${u.unit} 零售价`} className={tdInput} />
                          </td>
                          <td className="p-1 border-r border-slate-200">
                            <input type="number" step="any" min="0" value={cell.wholesalePrice} onChange={(e) => updateCell(r.key, u.slot, 'wholesalePrice', e.target.value)} aria-label={`${r.specName || form.name} ${u.unit} 批发价`} className={tdInput} />
                          </td>
                          {!hasMultiSpec && (
                            <td className="p-1 border-r border-slate-200">
                              {first ? (
                                <input type="number" step="any" min="0" value={form.customPrice} onChange={(e) => updateForm('customPrice', e.target.value)} aria-label="自定义价" className={tdInput} />
                              ) : (
                                <span className="block text-center text-slate-300">—</span>
                              )}
                            </td>
                          )}
                          {hasMultiSpec && first && (
                            <td rowSpan={span} className="p-1 text-center">
                              <button
                                type="button"
                                role="switch"
                                aria-checked={r.isDisabled}
                                aria-label={`停用 ${r.specName}`}
                                onClick={() => updateRow(r.key, { isDisabled: !r.isDisabled })}
                                className={`relative inline-flex w-10 h-5 rounded-full transition-colors ${r.isDisabled ? 'bg-brand-500' : 'bg-slate-300'}`}
                              >
                                <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow-sm transition-all ${r.isDisabled ? 'left-[1.375rem]' : 'left-0.5'}`} />
                              </button>
                            </td>
                          )}
                        </tr>
                      );
                    }),
                  )}
                </tbody>
              </table>
            </div>
          )}
          {validAux.length > 0 && <div className="text-slate-400">辅单位价格留 0 时，开单按「主单位价 × 换算数量」计算。</div>}
        </section>

        {/* ── 商品库存 ── */}
        <section id={`prod-edit-stock-${sid}`} className="space-y-3 scroll-mt-4 pb-6">
          <h3 className="font-semibold text-sm text-slate-800">商品库存</h3>
          <div className="flex flex-wrap items-center gap-4">
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={form.stockAlertEnabled} onChange={(e) => updateForm('stockAlertEnabled', e.target.checked)} className="w-4 h-4 accent-brand-500" />
              <span>启用库存预警</span>
            </label>
            {form.stockAlertEnabled && (
              <label className="flex items-center gap-1.5">
                <span className="text-slate-600">最低预警库存</span>
                <input type="number" step="any" min="0" value={form.minStock} onChange={(e) => updateForm('minStock', e.target.value)} className="w-24 h-8 px-2 border border-slate-300 rounded-sm font-mono" />
                <span className="text-slate-500">{primaryUnit}</span>
              </label>
            )}
          </div>
          {hasMultiSpec && variantRows.length === 0 ? null : (
            <div className="overflow-x-auto">
              <table className="w-full border border-slate-200 min-w-[36rem]">
                <thead className="bg-[#f2f5f9] text-slate-700">
                  <tr>
                    {hasMultiSpec && <th className={thCls}>{specHeader}</th>}
                    <th className={thCls}>单位</th>
                    <th className={thCls}>{isEdit ? '当前库存（可直接修改）' : '初始库存'}</th>
                    {canManageCost && <th className="py-2 px-2 text-center font-semibold">{isEdit ? '成本价' : '初始成本'}</th>}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={`stock-${r.key}`} className="border-t border-slate-200">
                      {hasMultiSpec && <td className="py-2 px-2 text-center border-r border-slate-200">{r.specName}</td>}
                      <td className="py-2 px-2 text-center border-r border-slate-200">{primaryUnit}</td>
                      <td className="p-1 border-r border-slate-200">
                        <input type="number" step="any" value={r.stockQty} onChange={(e) => updateRow(r.key, { stockQty: e.target.value })} aria-label={`${r.specName || form.name} 库存`} className={tdInput} />
                      </td>
                      {canManageCost && (
                        <td className="p-1">
                          <input type="number" step="any" min="0" value={r.initialCost} onChange={(e) => updateRow(r.key, { initialCost: e.target.value })} aria-label={`${r.specName || form.name} 成本`} className={tdInput} />
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      <div className="px-5 py-3 border-t border-slate-200 flex justify-center gap-3">
        <button type="button" onClick={handleCancel} className="px-8 py-1.5 rounded-sm border border-slate-300 text-slate-600 text-sm">取 消</button>
        <button type="submit" disabled={saving} className="px-10 py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white text-sm font-medium disabled:opacity-60">
          {saving ? '保存中...' : '保 存'}
        </button>
      </div>

        {/* 右侧滑出「商品设置」抽屉（严格还原图 17） */}
        {showFieldDrawer && (
          <div className="fixed inset-0 z-50 flex justify-end bg-black/35">
            <div className="flex-1" onClick={() => setShowFieldDrawer(false)} />
            <div className="w-80 max-w-[90vw] bg-white h-full shadow-2xl flex flex-col text-xs">
              <div className="px-4 py-3.5 border-b border-slate-200 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <button type="button" onClick={() => setShowFieldDrawer(false)} className="text-slate-400 hover:text-slate-700">
                    <X className="w-4 h-4" />
                  </button>
                  <span className="font-semibold text-sm text-slate-800">商品设置</span>
                </div>
                <span className="text-[11px] text-slate-400">设置新增商品时展示哪些信息</span>
              </div>

              <div className="flex-1 overflow-y-auto p-5 space-y-3">
                {STANDARD_FIELD_TOGGLES.map((f) => (
                  <label key={f.key} className="flex items-center gap-2.5 cursor-pointer text-slate-700">
                    <input
                      type="checkbox"
                      checked={Boolean(draftCfg[f.key])}
                      onChange={(e) => setDraftCfg((prev) => ({ ...prev, [f.key]: e.target.checked }))}
                      className="w-4 h-4 accent-brand-500 rounded-sm"
                    />
                    <span>{f.label}</span>
                  </label>
                ))}

                {/* 已创建的自定义属性列表 */}
                {draftCfg.customAttributes.length > 0 && (
                  <div className="pt-2 border-t border-slate-100 space-y-2.5">
                    {draftCfg.customAttributes.map((attr) => (
                      <div key={attr.id} className="flex items-center justify-between">
                        <label className="flex items-center gap-2.5 cursor-pointer text-slate-700">
                          <input
                            type="checkbox"
                            checked={attr.enabled}
                            onChange={(e) =>
                              setDraftCfg((prev) => ({
                                ...prev,
                                customAttributes: prev.customAttributes.map((a) =>
                                  a.id === attr.id ? { ...a, enabled: e.target.checked } : a
                                ),
                              }))
                            }
                            className="w-4 h-4 accent-brand-500 rounded-sm"
                          />
                          <span>
                            {attr.name}
                            <span className="ml-1 text-[10px] text-slate-400">
                              ({attr.type === 'select' ? '选择型' : '输入型'})
                            </span>
                          </span>
                        </label>
                        <button
                          type="button"
                          onClick={() =>
                            setDraftCfg((prev) => ({
                              ...prev,
                              customAttributes: prev.customAttributes.filter((a) => a.id !== attr.id),
                            }))
                          }
                          className="text-slate-400 hover:text-red-500"
                          title="删除该自定义属性"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => {
                    setNewAttrName('');
                    setNewAttrType('select');
                    setNewAttrOptions([]);
                    setNewAttrOptionInput('');
                    setShowAddAttrModal(true);
                  }}
                  className="pt-2 text-brand-600 hover:underline font-medium flex items-center gap-1"
                >
                  <Plus className="w-4 h-4" /> 新增自定义属性
                </button>
              </div>

              <div className="px-4 py-3 border-t border-slate-200 flex justify-end gap-2">
                <button type="button" onClick={() => setShowFieldDrawer(false)} className="px-4 py-1.5 rounded-sm border border-slate-300 text-slate-600">
                  取消
                </button>
                <button type="button" disabled={savingCfg} onClick={saveFieldConfig} className="px-5 py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white font-medium">
                  {savingCfg ? '保存中...' : '确定'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 新增商品属性弹窗（严格还原图 18 & 图 19） */}
        {showAddAttrModal && (
          <div className="fixed inset-0 z-[60] bg-black/45 flex items-center justify-center p-4">
            <div className="bg-white rounded-lg shadow-2xl w-full max-w-lg overflow-hidden text-xs">
              <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
                <div className="w-4" />
                <span className="font-semibold text-sm text-slate-800">新增商品属性</span>
                <button type="button" onClick={() => setShowAddAttrModal(false)} className="text-slate-400 hover:text-slate-700">
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="p-6 space-y-4">
                <div className="flex items-center gap-3">
                  <span className="w-20 text-right text-slate-600 shrink-0">
                    属性名称：<span className="text-red-500">*</span>
                  </span>
                  <input
                    autoFocus
                    value={newAttrName}
                    onChange={(e) => setNewAttrName(e.target.value)}
                    placeholder="输入属性名称，如：材质"
                    className="flex-1 h-9 px-3 border border-slate-300 rounded-sm focus:border-brand-500 focus:outline-hidden"
                  />
                </div>

                <div className="flex items-start gap-3">
                  <span className="w-20 text-right text-slate-600 pt-0.5 shrink-0">属性类型：</span>
                  <div className="flex-1 space-y-1.5">
                    <div className="flex items-center gap-6">
                      <label className="inline-flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="radio"
                          name="newAttrType"
                          checked={newAttrType === 'select'}
                          onChange={() => setNewAttrType('select')}
                          className="accent-brand-500"
                        />
                        <span>选择型</span>
                      </label>
                      <label className="inline-flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="radio"
                          name="newAttrType"
                          checked={newAttrType === 'input'}
                          onChange={() => setNewAttrType('input')}
                          className="accent-brand-500"
                        />
                        <span>输入型</span>
                      </label>
                    </div>
                    <div className="text-[11px] text-slate-400">
                      新增商品时，选择型可下拉选择属性值；输入型可直接输入具体属性值
                    </div>
                  </div>
                </div>

                <div className="flex items-start gap-3">
                  <span className="w-20 text-right text-slate-600 pt-2 shrink-0">属性值：</span>
                  {newAttrType === 'select' ? (
                    <div className="flex-1 space-y-2">
                      <input
                        value={newAttrOptionInput}
                        onChange={(e) => setNewAttrOptionInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            const v = newAttrOptionInput.trim();
                            if (v && !newAttrOptions.includes(v)) {
                              setNewAttrOptions((prev) => [...prev, v]);
                            }
                            setNewAttrOptionInput('');
                          }
                        }}
                        placeholder="输入属性值，按回车新增"
                        className="w-full h-9 px-3 border border-slate-300 rounded-sm focus:border-brand-500 focus:outline-hidden"
                      />
                      {newAttrOptions.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {newAttrOptions.map((opt) => (
                            <span
                              key={opt}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-sm bg-brand-50 border border-brand-200 text-brand-700"
                            >
                              {opt}
                              <button
                                type="button"
                                onClick={() => setNewAttrOptions((prev) => prev.filter((x) => x !== opt))}
                              >
                                <X className="w-3 h-3" />
                              </button>
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="flex-1 pt-2 text-slate-500">
                      文本型的属性，请在新增商品时填写属性值
                    </div>
                  )}
                </div>
              </div>

              <div className="px-5 py-3 border-t border-slate-200 flex justify-end gap-2">
                <button type="button" onClick={() => setShowAddAttrModal(false)} className="px-4 py-1.5 rounded-sm border border-slate-300 text-slate-600">
                  取消
                </button>
                <button type="button" onClick={handleConfirmAddAttr} className="px-5 py-1.5 rounded-sm bg-brand-500 hover:bg-brand-600 text-white font-medium">
                  确定
                </button>
              </div>
            </div>
          </div>
        )}
    </form>
  );
}
