'use client';

import { appAlert, appPrompt } from '@/lib/app-dialog';
import { uploadFilesToServer } from '@/lib/upload-client';
import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, ImagePlus, Plus, Sparkles, X } from 'lucide-react';
import Image from 'next/image';
import { getImageVariantUrl } from '@/lib/image-variant-url';
import { sumDecimal4 } from '@/lib/money';
import { ProductVariantItem, ProductVariantSubPrice, Role } from '@/lib/types';

export interface VariantDraft {
  id?: string;
  specName: string;
  taxCode: string;
  barcode: string;
  image: string;
  purchasePrice: string;
  retailPrice: string;
  wholesalePrice: string;
  subBarcode: string;
  subPurchasePrice: string;
  subRetailPrice: string;
  subWholesalePrice: string;
  stockQty: string;
  initialCost: string;
  isDisabled: boolean;
}

export function variantItemToDraft(v: ProductVariantItem, subUnitName?: string): VariantDraft {
  const sub = Array.isArray(v.subPrices)
    ? (v.subPrices.find((s) => !subUnitName || s.unit === subUnitName) || v.subPrices[0])
    : undefined;
  return {
    id: v.id,
    specName: v.specName,
    taxCode: v.taxCode || '',
    barcode: v.barcode || '',
    image: v.image || '',
    purchasePrice: String(v.purchasePrice ?? 0),
    retailPrice: String(v.retailPrice ?? 0),
    wholesalePrice: String(v.wholesalePrice ?? 0),
    subBarcode: sub?.barcode || '',
    subPurchasePrice: String(sub?.purchasePrice ?? 0),
    subRetailPrice: String(sub?.retailPrice ?? 0),
    subWholesalePrice: String(sub?.wholesalePrice ?? 0),
    stockQty: String(v.stockQty ?? 0),
    initialCost: String(v.initialCost ?? v.purchasePrice ?? 0),
    isDisabled: Boolean(v.isDisabled),
  };
}

export function variantDraftToPayload(
  v: VariantDraft,
  idx: number,
  enableMultiUnit: boolean,
  subUnitName: string,
  subUnitRate: number
): ProductVariantItem {
  const subPrices: ProductVariantSubPrice[] | null =
    enableMultiUnit && subUnitName.trim() && subUnitRate > 0
      ? [
          {
            unit: subUnitName.trim(),
            rate: subUnitRate,
            barcode: v.subBarcode.trim() || undefined,
            purchasePrice: Number(v.subPurchasePrice) || 0,
            retailPrice: Number(v.subRetailPrice) || 0,
            wholesalePrice: Number(v.subWholesalePrice) || 0,
          },
        ]
      : null;

  return {
    id: v.id,
    specName: v.specName.trim(),
    taxCode: v.taxCode.trim() || null,
    barcode: v.barcode.trim() || null,
    image: v.image.trim() || null,
    purchasePrice: Number(v.purchasePrice) || 0,
    retailPrice: Number(v.retailPrice) || 0,
    wholesalePrice: Number(v.wholesalePrice) || 0,
    subPrices,
    initialStock: Number(v.stockQty) || 0,
    initialCost: Number(v.initialCost) || 0,
    stockQty: Number(v.stockQty) || 0,
    isDisabled: v.isDisabled,
    sortOrder: idx,
  };
}

const PRESET_SPEC_LABELS = ['尺寸', '型号', '容量', '颜色', '规格'];

interface Props {
  role: Role;
  /** v2.1.91：进货价按 sensitive.purchasePrice、成本按 sensitive.costPrice（父组件判定；缺省时退回管理员） */
  canManagePurchasePrice?: boolean;
  canManageCostPrice?: boolean;
  isNew: boolean;
  specLabel: string;
  onSpecLabelChange: (val: string) => void;
  defaultTaxCode: string;
  primaryUnit: string;
  enableMultiUnit: boolean;
  subUnitName: string;
  subUnitRate: number;
  variants: VariantDraft[];
  onChange: (next: VariantDraft[]) => void;
  stockAlertEnabled: boolean;
  minStock: string;
  onStockAlertChange: (enabled: boolean) => void;
  onMinStockChange: (val: string) => void;
}

export function ProductMultiSpecEditor({
  role,
  canManagePurchasePrice,
  canManageCostPrice,
  isNew,
  specLabel,
  onSpecLabelChange,
  defaultTaxCode,
  primaryUnit,
  enableMultiUnit,
  subUnitName,
  subUnitRate,
  variants,
  onChange,
  stockAlertEnabled,
  minStock,
  onStockAlertChange,
  onMinStockChange,
}: Props) {
  const [specInput, setSpecInput] = useState('');
  const [enableSpecImage, setEnableSpecImage] = useState(() => variants.some((v) => Boolean(v.image)));
  const [priceUnitMode, setPriceUnitMode] = useState<'main' | 'sub'>('main');
  const canEditPurchasePrice = canManagePurchasePrice ?? role === 'ADMIN';
  const canEditCostPrice = canManageCostPrice ?? role === 'ADMIN';
  const [uploadingIdx, setUploadingIdx] = useState<number | null>(null);
  // v2.1.98：同步闩拦重复上传，variantsRef 始终基于最新规格数组回写图片
  const uploadingRef = useRef(false);
  const batchFillingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const variantsRef = useRef(variants);
  variantsRef.current = variants;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const hasSubUnit = enableMultiUnit && Boolean(subUnitName.trim()) && subUnitRate > 0;
  const activeUnitMode = hasSubUnit ? priceUnitMode : 'main';
  const activeUnitLabel = activeUnitMode === 'sub' ? subUnitName.trim() : primaryUnit;
  const colHeaderLabel = specLabel.trim() || '规格';

  function addSpecValues() {
    const raw = specInput.trim();
    if (!raw) return;
    const parts = raw
      .split(/[,，、;；\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) return;

    const existingSet = new Set(variants.map((v) => v.specName));
    const added: VariantDraft[] = [];
    for (const p of parts) {
      if (existingSet.has(p)) continue;
      existingSet.add(p);
      added.push({
        specName: p,
        taxCode: defaultTaxCode || '',
        barcode: '',
        image: '',
        purchasePrice: '0',
        retailPrice: '0',
        wholesalePrice: '0',
        subBarcode: '',
        subPurchasePrice: '0',
        subRetailPrice: '0',
        subWholesalePrice: '0',
        stockQty: '0',
        initialCost: '0',
        isDisabled: false,
      });
    }
    if (added.length > 0) {
      onChange([...variants, ...added]);
    }
    setSpecInput('');
  }

  function removeVariant(idx: number) {
    onChange(variants.filter((_, i) => i !== idx));
  }

  function moveVariant(idx: number, dir: -1 | 1) {
    const target = idx + dir;
    if (target < 0 || target >= variants.length) return;
    const next = [...variants];
    const [item] = next.splice(idx, 1);
    next.splice(target, 0, item);
    onChange(next);
  }

  function updateField(idx: number, key: keyof VariantDraft, val: string | boolean) {
    onChange(variants.map((v, i) => (i === idx ? { ...v, [key]: val } : v)));
  }

  async function batchFill(field: keyof VariantDraft, label: string, initialVal = '') {
    if (batchFillingRef.current) return;
    batchFillingRef.current = true;
    try {
      const input = (await appPrompt(`批量设置所有规格的「${label}」：`, initialVal));
      if (input === null || !mountedRef.current) return;
      onChangeRef.current(variantsRef.current.map((v) => ({ ...v, [field]: input.trim() })));
    } finally {
      batchFillingRef.current = false;
    }
  }

  function autoGenerateBarcodes() {
    const base = Date.now().toString().slice(-9);
    let seq = 1;
    const next = variants.map((v) => {
      if (activeUnitMode === 'sub') {
        if (v.subBarcode.trim()) return v;
        const code = `20${base}${String(seq++).padStart(2, '0')}`;
        return { ...v, subBarcode: code };
      } else {
        if (v.barcode.trim()) return v;
        const code = `20${base}${String(seq++).padStart(2, '0')}`;
        return { ...v, barcode: code };
      }
    });
    onChange(next);
  }

  async function handleUploadSpecImage(idx: number, file: File) {
    if (uploadingRef.current) return;
    const targetVariant = variantsRef.current[idx];
    if (!targetVariant) return;
    const targetId = targetVariant.id;
    const targetSpecName = targetVariant.specName;
    uploadingRef.current = true;
    setUploadingIdx(idx);
    try {
      // v1.51.2：原来请求的是不存在的 /api/upload（少了 s）
      const result = await uploadFilesToServer([file]);
      if (!mountedRef.current) return;
      if (result.ok) {
        const current = variantsRef.current;
        const resolvedIdx = targetId
          ? current.findIndex((v) => v.id === targetId)
          : current.indexOf(targetVariant) >= 0
            ? current.indexOf(targetVariant)
            : targetSpecName
              ? current.findIndex((v) => !v.id && v.specName === targetSpecName)
              : -1;
        if (resolvedIdx >= 0) {
          onChangeRef.current(current.map((v, i) => (i === resolvedIdx ? { ...v, image: result.urls[0] } : v)));
        }
      } else {
        appAlert(`规格图片上传失败：${result.error}`);
      }
    } catch (err) {
      if (mountedRef.current) {
        appAlert(err instanceof Error && err.message ? `规格图片上传失败：${err.message}` : '规格图片上传失败，请检查服务器连接');
      }
    } finally {
      uploadingRef.current = false;
      if (mountedRef.current) setUploadingIdx(null);
    }
  }

  const totalStock = sumDecimal4(variants.map((v) => v.stockQty));

  return (
    <div className="space-y-6">
      {/* 规格属性与规格值设置区（对标图93/94） */}
      <div className="p-4 rounded-lg border border-slate-200 bg-slate-50/70 space-y-3 text-xs">
        <div className="flex flex-wrap items-center gap-4">
          <label className="flex items-center gap-2">
            <span className="text-slate-600 font-medium">规格名称</span>
            <input
              list="erp-spec-label-presets"
              value={specLabel}
              onChange={(e) => onSpecLabelChange(e.target.value)}
              placeholder="如 尺寸 / 型号 / 容量"
              className="w-36 h-8 px-2.5 border border-slate-300 rounded-sm bg-white focus:border-brand-500 focus:outline-hidden"
            />
            <datalist id="erp-spec-label-presets">
              {PRESET_SPEC_LABELS.map((lb) => (
                <option key={lb} value={lb} />
              ))}
            </datalist>
          </label>

          <label className="inline-flex items-center gap-1.5 cursor-pointer text-slate-700">
            <input
              type="checkbox"
              checked={enableSpecImage}
              onChange={(e) => setEnableSpecImage(e.target.checked)}
              className="accent-brand-500"
            />
            <span>设置规格图片</span>
          </label>
        </div>

        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <span className="text-slate-600 font-medium shrink-0">规格值</span>
            <input
              value={specInput}
              onChange={(e) => setSpecInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addSpecValues();
                }
              }}
              placeholder="输入规格值后按回车添加（支持逗号批量添加，如：35CM,40CM,47CM）"
              className="flex-1 h-8 px-2.5 border border-slate-300 rounded-sm bg-white focus:border-brand-500 focus:outline-hidden"
            />
            <button
              type="button"
              onClick={addSpecValues}
              className="h-8 px-3 rounded-sm bg-brand-500 hover:bg-brand-600 text-white font-medium inline-flex items-center gap-1"
            >
              <Plus className="w-3.5 h-3.5" /> 添加规格
            </button>
          </div>

          {variants.length > 0 ? (
            <div className="flex flex-wrap gap-2 p-2.5 rounded-sm border border-slate-200 bg-white">
              {variants.map((v, idx) => (
                <div
                  key={`${v.specName}_${idx}`}
                  className="inline-flex items-center gap-1.5 px-2 py-1 rounded-sm border border-slate-200 bg-slate-50 text-slate-700"
                >
                  {enableSpecImage && (
                    <label className="relative cursor-pointer inline-flex items-center justify-center w-6 h-6 rounded-sm border border-dashed border-slate-300 bg-white overflow-hidden hover:border-brand-500" title="点击上传规格图片">
                      {v.image ? (
                        <Image src={getImageVariantUrl(v.image, 72)} alt={v.specName} width={24} height={24} unoptimized className="w-full h-full object-cover" />
                      ) : (
                        <ImagePlus className="w-3.5 h-3.5 text-slate-400" />
                      )}
                      <input
                        type="file"
                        accept="image/*"
                        disabled={uploadingIdx !== null}
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          e.target.value = '';
                          if (f) handleUploadSpecImage(idx, f);
                        }}
                        className="hidden"
                      />
                    </label>
                  )}
                  <span className={v.isDisabled ? 'line-through text-slate-400' : 'font-medium'}>{v.specName}</span>
                  <button
                    type="button"
                    disabled={idx === 0}
                    onClick={() => moveVariant(idx, -1)}
                    title="左移"
                    className="text-slate-400 hover:text-brand-600 disabled:opacity-25"
                  >
                    <ArrowLeft className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    disabled={idx === variants.length - 1}
                    onClick={() => moveVariant(idx, 1)}
                    title="右移"
                    className="text-slate-400 hover:text-brand-600 disabled:opacity-25"
                  >
                    <ArrowRight className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => removeVariant(idx)}
                    title="删除此规格"
                    className="text-slate-400 hover:text-red-500"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <div className="p-3 rounded-sm border border-dashed border-amber-300 bg-amber-50/70 text-amber-700">
              请至少添加一个规格值（例如输入 <span className="font-mono font-semibold">35CM,40CM,47CM</span> 后点击「添加规格」）。
            </div>
          )}
        </div>
      </div>

      {/* 商品价格（多规格明细表，支持主/辅单位切换 + 批量填充 + 自动生成条码 + 停用开关） */}
      <section id="prod-sec-price" className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-3">
            <h3 className="font-semibold text-sm text-slate-800">商品价格</h3>
            {hasSubUnit && (
              <div className="inline-flex items-center gap-1 text-xs">
                <span className="text-slate-500">价格单位：</span>
                <button
                  type="button"
                  onClick={() => setPriceUnitMode('main')}
                  className={`px-2.5 py-1 rounded-sm border ${
                    activeUnitMode === 'main'
                      ? 'bg-brand-500 text-white border-brand-500 font-medium'
                      : 'bg-white text-slate-600 border-slate-300 hover:border-brand-500'
                  }`}
                >
                  {primaryUnit}
                </button>
                <button
                  type="button"
                  onClick={() => setPriceUnitMode('sub')}
                  className={`px-2.5 py-1 rounded-sm border ${
                    activeUnitMode === 'sub'
                      ? 'bg-brand-500 text-white border-brand-500 font-medium'
                      : 'bg-white text-slate-600 border-slate-300 hover:border-brand-500'
                  }`}
                >
                  {subUnitName.trim()}(1{subUnitName.trim()}={subUnitRate}{primaryUnit})
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="overflow-x-auto border border-slate-200 rounded-sm">
          <table className="w-full border-collapse text-xs">
            <thead className="bg-[#f2f5f9] text-slate-600">
              <tr className="divide-x divide-slate-200">
                <th className="py-2 px-2.5 text-center w-24">{colHeaderLabel}</th>
                <th className="py-2 px-2 text-center w-16">单位</th>
                <th className="py-2 px-2 text-center min-w-[165px]">
                  <div>税收分类编码</div>
                  <button
                    type="button"
                    onClick={() => batchFill('taxCode', '税收分类编码', defaultTaxCode)}
                    className="text-[11px] text-brand-600 hover:underline font-normal"
                  >
                    批量
                  </button>
                </th>
                <th className="py-2 px-2 text-center min-w-[145px]">
                  <div>条形码</div>
                  <button
                    type="button"
                    onClick={autoGenerateBarcodes}
                    className="text-[11px] text-brand-600 hover:underline font-normal inline-flex items-center gap-0.5"
                  >
                    <Sparkles className="w-3 h-3" /> 自动生成
                  </button>
                </th>
                {canEditPurchasePrice && (
                  <th className="py-2 px-2 text-center w-24">
                    <div>进货价</div>
                    <button
                      type="button"
                      onClick={() =>
                        batchFill(
                          activeUnitMode === 'sub' ? 'subPurchasePrice' : 'purchasePrice',
                          `进货价(${activeUnitLabel})`
                        )
                      }
                      className="text-[11px] text-brand-600 hover:underline font-normal"
                    >
                      批量
                    </button>
                  </th>
                )}
                <th className="py-2 px-2 text-center w-24">
                  <div>零售价</div>
                  <button
                    type="button"
                    onClick={() =>
                      batchFill(
                        activeUnitMode === 'sub' ? 'subRetailPrice' : 'retailPrice',
                        `零售价(${activeUnitLabel})`
                      )
                    }
                    className="text-[11px] text-brand-600 hover:underline font-normal"
                  >
                    批量
                  </button>
                </th>
                <th className="py-2 px-2 text-center w-24">
                  <div>批发价</div>
                  <button
                    type="button"
                    onClick={() =>
                      batchFill(
                        activeUnitMode === 'sub' ? 'subWholesalePrice' : 'wholesalePrice',
                        `批发价(${activeUnitLabel})`
                      )
                    }
                    className="text-[11px] text-brand-600 hover:underline font-normal"
                  >
                    批量
                  </button>
                </th>
                <th className="py-2 px-2 text-center w-16">停用</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {variants.length === 0 ? (
                <tr>
                  <td colSpan={canEditPurchasePrice ? 8 : 7} className="py-6 text-center text-slate-400">
                    请先在上方添加规格值
                  </td>
                </tr>
              ) : (
                variants.map((v, idx) => (
                  <tr key={`${v.specName}_${idx}`} className={`divide-x divide-slate-200 ${v.isDisabled ? 'bg-slate-50 opacity-60' : ''}`}>
                    <td className="py-1.5 px-2 text-center font-medium text-slate-800">{v.specName}</td>
                    <td className="py-1.5 px-2 text-center text-slate-600">{activeUnitLabel}</td>
                    <td className="p-1">
                      <input
                        value={v.taxCode}
                        onChange={(e) => updateField(idx, 'taxCode', e.target.value)}
                        placeholder="19位税收分类编码"
                        className="w-full h-7 px-2 text-center font-mono focus:outline-hidden focus:bg-brand-50"
                      />
                    </td>
                    <td className="p-1">
                      <input
                        value={activeUnitMode === 'sub' ? v.subBarcode : v.barcode}
                        onChange={(e) =>
                          updateField(idx, activeUnitMode === 'sub' ? 'subBarcode' : 'barcode', e.target.value)
                        }
                        placeholder="扫码或点上方自动生成"
                        className="w-full h-7 px-2 text-center font-mono focus:outline-hidden focus:bg-brand-50"
                      />
                    </td>
                    {canEditPurchasePrice && (
                      <td className="p-1">
                        <input
                          type="number"
                          step="any"
                          value={activeUnitMode === 'sub' ? v.subPurchasePrice : v.purchasePrice}
                          onChange={(e) =>
                            updateField(
                              idx,
                              activeUnitMode === 'sub' ? 'subPurchasePrice' : 'purchasePrice',
                              e.target.value
                            )
                          }
                          className="w-full h-7 text-center font-mono focus:outline-hidden focus:bg-brand-50"
                        />
                      </td>
                    )}
                    <td className="p-1">
                      <input
                        type="number"
                        step="any"
                        value={activeUnitMode === 'sub' ? v.subRetailPrice : v.retailPrice}
                        onChange={(e) =>
                          updateField(
                            idx,
                            activeUnitMode === 'sub' ? 'subRetailPrice' : 'retailPrice',
                            e.target.value
                          )
                        }
                        className="w-full h-7 text-center font-mono focus:outline-hidden focus:bg-brand-50"
                      />
                    </td>
                    <td className="p-1">
                      <input
                        type="number"
                        step="any"
                        value={activeUnitMode === 'sub' ? v.subWholesalePrice : v.wholesalePrice}
                        onChange={(e) =>
                          updateField(
                            idx,
                            activeUnitMode === 'sub' ? 'subWholesalePrice' : 'wholesalePrice',
                            e.target.value
                          )
                        }
                        className="w-full h-7 text-center font-mono focus:outline-hidden focus:bg-brand-50"
                      />
                    </td>
                    <td className="p-1 text-center">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={v.isDisabled}
                        onClick={() => updateField(idx, 'isDisabled', !v.isDisabled)}
                        className={`inline-flex h-5 w-9 items-center rounded-full transition-colors ${
                          v.isDisabled ? 'bg-red-500' : 'bg-slate-300'
                        }`}
                        title={v.isDisabled ? '已停用（点击恢复启用）' : '启用中（点击停用）'}
                      >
                        <span
                          className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                            v.isDisabled ? 'translate-x-4' : 'translate-x-1'
                          }`}
                        />
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* 商品库存（分规格库存与初始成本） */}
      <section id="prod-sec-stock" className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold text-sm text-slate-800">
            商品库存
            <span className="ml-2 text-xs font-normal text-slate-500">
              （各规格合计：{totalStock} {primaryUnit}）
            </span>
          </h3>
          <div className="flex items-center gap-4 text-xs">
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={stockAlertEnabled}
                onChange={(e) => onStockAlertChange(e.target.checked)}
                className="accent-brand-500"
              />
              <span>启用库存预警</span>
            </label>
            {stockAlertEnabled && (
              <label className="flex items-center gap-1.5">
                <span className="text-slate-600">最低预警库存</span>
                <input
                  type="number"
                  value={minStock}
                  onChange={(e) => onMinStockChange(e.target.value)}
                  className="w-20 h-7 px-2 border border-slate-300 rounded-sm font-mono"
                />
              </label>
            )}
          </div>
        </div>

        <div className="overflow-x-auto border border-slate-200 rounded-sm">
          <table className="w-full border-collapse text-xs">
            <thead className="bg-[#f2f5f9] text-slate-600">
              <tr className="divide-x divide-slate-200">
                <th className="py-2 px-3 text-center w-28">{colHeaderLabel}</th>
                <th className="py-2 px-3 text-center w-20">单位</th>
                <th className="py-2 px-3 text-center">
                  {isNew ? '初始库存' : '当前库存（可直接修改）'}
                </th>
                {canEditCostPrice && (
                  <th className="py-2 px-3 text-center">
                    <div>初始/当前成本</div>
                    <button
                      type="button"
                      onClick={() => batchFill('initialCost', '初始成本')}
                      className="text-[11px] text-brand-600 hover:underline font-normal"
                    >
                      批量
                    </button>
                  </th>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {variants.length === 0 ? (
                <tr>
                  <td colSpan={canEditCostPrice ? 4 : 3} className="py-6 text-center text-slate-400">
                    请先在上方添加规格值
                  </td>
                </tr>
              ) : (
                variants.map((v, idx) => (
                  <tr key={`${v.specName}_stk_${idx}`} className="divide-x divide-slate-200">
                    <td className="py-1.5 px-3 text-center font-medium text-slate-800">{v.specName}</td>
                    <td className="py-1.5 px-3 text-center text-slate-600">{primaryUnit}</td>
                    <td className="p-1">
                      <input
                        type="number"
                        step="any"
                        value={v.stockQty}
                        onChange={(e) => updateField(idx, 'stockQty', e.target.value)}
                        className="w-full h-7 text-center font-mono focus:outline-hidden focus:bg-brand-50"
                      />
                    </td>
                    {canEditCostPrice && (
                      <td className="p-1">
                        <input
                          type="number"
                          step="any"
                          value={v.initialCost}
                          onChange={(e) => updateField(idx, 'initialCost', e.target.value)}
                          className="w-full h-7 text-center font-mono focus:outline-hidden focus:bg-brand-50"
                        />
                      </td>
                    )}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
