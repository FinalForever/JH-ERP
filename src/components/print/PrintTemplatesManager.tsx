'use client';

import { appAlert, appConfirm } from '@/lib/app-dialog';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Plus, Star, Trash2, Edit3, Download, Upload, CheckCircle2, X } from 'lucide-react';
import {
  DOC_TYPE_LABELS,
  PrintDocType,
  PrintTemplateRecord,
  createDefaultLayoutForDocType,
} from '@/lib/print-template';
import { PrintTemplateEditor } from './PrintTemplateEditor';

const DOC_TYPES: PrintDocType[] = [
  'SALES_ORDER',
  'QUOTE',
  'PURCHASE_ORDER',
  'RECEIPT',
  'CUSTOMER_STATEMENT',
  'PRODUCT_LABEL',
];

interface ExportableTemplateItem {
  name: string;
  docType: PrintDocType;
  paperType: string;
  widthMm: number;
  heightMm: number;
  marginTop: number;
  marginBottom: number;
  marginLeft: number;
  marginRight: number;
  repeatHeader: boolean;
  repeatFooter: boolean;
  footerHeightMm: number;
  layoutJson: { elements: unknown[] };
}

function serializeTemplateForExport(t: PrintTemplateRecord): ExportableTemplateItem {
  return {
    name: t.name,
    docType: t.docType,
    paperType: t.paperType,
    widthMm: t.widthMm,
    heightMm: t.heightMm,
    marginTop: t.marginTop,
    marginBottom: t.marginBottom,
    marginLeft: t.marginLeft,
    marginRight: t.marginRight,
    repeatHeader: t.repeatHeader,
    repeatFooter: t.repeatFooter,
    footerHeightMm: t.footerHeightMm,
    layoutJson: t.layoutJson,
  };
}

function downloadSingleTemplateJson(t: PrintTemplateRecord) {
  const safeName = (t.name || '打印模板').replace(/[\\/:*?"<>|]/g, '_');
  const payload = {
    format: 'JH-ERP-PRINT-TEMPLATE',
    version: 1,
    exportedAt: new Date().toISOString(),
    templates: [serializeTemplateForExport(t)],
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

export function PrintTemplatesManager({ shopLogoUrl, shopStampUrl, canManagePrintTemplates = false }: { shopLogoUrl?: string | null; shopStampUrl?: string | null; canManagePrintTemplates?: boolean }) {
  const [templates, setTemplates] = useState<PrintTemplateRecord[]>([]);
  const [editing, setEditing] = useState<PrintTemplateRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  // v2.1.93：导入是批量写操作，防重入（连点两次会重复提交同一批模板）
  const importingRef = useRef(false);
  // v2.1.96：设为默认/删除模板的同步闩（见 setDefault / deleteTpl）
  const templateBusyRef = useRef(false);
  const [notice, setNotice] = useState('');
  const [importTargetDocType, setImportTargetDocType] = useState<PrintDocType | null>(null);
  // 若导入文件内含多个模板，弹窗让用户自主勾选需要导入的单个/指定模板，不强制全量导入
  const [pendingPickList, setPendingPickList] = useState<ExportableTemplateItem[] | null>(null);
  const [selectedPickIdx, setSelectedPickIdx] = useState<number[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => {
    loadSeqRef.current += 1;
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
  }, []);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    try {
      const res = await fetch('/api/print-templates', { cache: 'no-store', signal: controller.signal });
      const d = await res.json().catch(() => ({}));
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      if (!res.ok) {
        appAlert(d.error || `加载打印模板失败（HTTP ${res.status}）`);
        return;
      }
      setTemplates(d.items || []);
      // v2.1.58：服务端会跳过无法识别的旧格式模板，这里提示管理员。
      if (Number(d.invalidCount) > 0) {
        setNotice(`有 ${Number(d.invalidCount)} 个打印模板格式无效，已在列表中隐藏；请重新创建对应模板。`);
      }
    } catch {
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      appAlert('加载打印模板失败，请检查服务器连接');
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current); }, []);
  function flash(msg: string) {
    setNotice(msg);
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => { setNotice(''); noticeTimerRef.current = null; }, 3500);
  }

  function openNewTemplate(docType: PrintDocType) {
    const isA4 = docType === 'CUSTOMER_STATEMENT';
    const isLabel = docType === 'PRODUCT_LABEL';
    setEditing({
      id: '',
      name: `${DOC_TYPE_LABELS[docType]}自定义模板`,
      docType,
      isDefault: false,
      paperType: isA4 ? 'A4' : isLabel ? 'CUSTOM' : 'HALF',
      widthMm: isA4 ? 210 : isLabel ? 80 : 241,
      heightMm: isA4 ? 297 : isLabel ? 50 : 140,
      marginTop: isA4 ? 10 : isLabel ? 3 : 5,
      marginBottom: isA4 ? 10 : isLabel ? 3 : 6,
      marginLeft: isA4 ? 10 : isLabel ? 3 : 5,
      marginRight: isA4 ? 10 : isLabel ? 3 : 5,
      repeatHeader: true,
      repeatFooter: !isLabel,
      footerHeightMm: isA4 ? 10 : isLabel ? 0 : 8,
      layoutJson: createDefaultLayoutForDocType(docType),
    });
  }

  async function setDefault(id: string) {
    // v2.1.96：设为默认与删除都补同步闩（旧代码 setDefault 无任何判定，deleteTpl 先 await appConfirm 才动）
    if (templateBusyRef.current) return;
    templateBusyRef.current = true;
    try {
      const res = await fetch(`/api/print-templates/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isDefault: true }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        appAlert(d.error || '设为默认模板失败');
        return;
      }
      await load();
    } catch {
      appAlert('设为默认模板失败，请检查服务器连接');
    } finally {
      templateBusyRef.current = false;
    }
  }

  async function deleteTpl(id: string) {
    if (templateBusyRef.current) return;
    templateBusyRef.current = true;
    try {
      if (!(await appConfirm('确认删除该打印模板吗？'))) return;
      const res = await fetch(`/api/print-templates/${id}`, { method: 'DELETE' });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        appAlert(d.error || '删除失败');
        return;
      }
      await load();
    } catch {
      appAlert('删除打印模板失败，请检查服务器连接');
    } finally {
      templateBusyRef.current = false;
    }
  }

  function handleExportOne(t: PrintTemplateRecord) {
    downloadSingleTemplateJson(t);
    flash(`已导出单个模板「${t.name}」`);
  }

  function triggerImport(targetDocType: PrintDocType | null) {
    setImportTargetDocType(targetDocType);
    fileInputRef.current?.click();
  }

  async function submitImportTemplates(list: ExportableTemplateItem[]) {
    if (list.length === 0 || importingRef.current) return;
    importingRef.current = true;
    setImporting(true);
    try {
      const normalized = importTargetDocType
        ? list.map((item) => ({ ...item, docType: importTargetDocType }))
        : list;
      const res = await fetch('/api/print-templates/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ format: 'JH-ERP-PRINT-TEMPLATE', version: 1, templates: normalized }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        appAlert(d.error || '导入打印模板失败');
        return;
      }
      setPendingPickList(null);
      setSelectedPickIdx([]);
      flash(`成功导入 ${d.importedCount} 个打印模板！`);
      await load();
    } catch {
      // v2.1.93：旧代码没有 catch，网络中断时导入失败没有任何提示，界面像「什么都没发生」
      appAlert('导入打印模板失败，请检查服务器连接');
    } finally {
      importingRef.current = false;
      setImporting(false);
    }
  }

  async function handleImportFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    let parsed: unknown;
    try {
      const text = await file.text();
      parsed = JSON.parse(text);
    } catch {
      appAlert('文件不是有效的 JSON 格式，请选择从本系统导出的打印模板 .json 文件');
      return;
    }

    let list: ExportableTemplateItem[] = [];
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      if (Array.isArray(obj.templates)) {
        list = obj.templates as ExportableTemplateItem[];
      } else if (Array.isArray(parsed)) {
        list = parsed as ExportableTemplateItem[];
      } else if (obj.layoutJson) {
        list = [obj as unknown as ExportableTemplateItem];
      }
    }

    if (list.length === 0) {
      appAlert('未识别到有效的打印模板内容，请选择正确的 .json 模板文件');
      return;
    }

    // 单个模板直接导入；若文件含多个模板则弹窗让用户自选需要导入哪一个
    if (list.length === 1) {
      await submitImportTemplates(list);
    } else {
      setPendingPickList(list);
      setSelectedPickIdx([0]);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-bold text-slate-800">可视化打印模板管理</h3>
          <p className="text-[11px] text-slate-400 mt-0.5">
            点击任意模板可进入 1:1 毫米级画布编辑；每个模板均支持单独导出为 .json 分享，也可按单据类型单独导入。
          </p>
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept=".json,application/json"
          onChange={handleImportFile}
          className="hidden"
        />
      </div>

      {notice && (
        <div className="p-2.5 bg-emerald-50 border border-emerald-200 text-emerald-700 rounded-sm text-xs flex items-center gap-1.5 font-medium">
          <CheckCircle2 className="w-4 h-4 shrink-0" /> {notice}
        </div>
      )}

      {loading ? (
        <div className="py-6 text-center text-slate-400">正在加载打印模板...</div>
      ) : (
        <div className="border border-slate-200 rounded-sm overflow-hidden">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="bg-[#f2f5f9] text-slate-600 border-b border-slate-200">
              <tr>
                <th className="py-2.5 px-3 w-32">单据类型</th>
                <th className="py-2.5 px-3">打印模板（点击名称编辑，点击「导出」可单独导出该模板）</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {DOC_TYPES.map((dt) => {
                const list = templates.filter((t) => t.docType === dt);
                return (
                  <tr key={dt}>
                    <td className="py-3 px-3 font-medium text-slate-700 bg-slate-50/50 align-top">
                      {DOC_TYPE_LABELS[dt]}
                    </td>
                    <td className="py-3 px-3">
                      <div className="flex flex-wrap items-center gap-2">
                        {list.map((t) => (
                          <div
                            key={t.id}
                            className={`group flex items-center gap-1.5 px-3 py-1.5 rounded-sm border text-xs transition ${
                              t.isDefault
                                ? 'border-brand-400 bg-brand-50 text-brand-700 font-medium'
                                : 'border-slate-200 bg-white hover:border-brand-400 text-slate-700'
                            }`}
                          >
                            {canManagePrintTemplates ? (
                              <button
                                type="button"
                                onClick={() => setEditing(t)}
                                className="flex items-center gap-1 hover:underline"
                              >
                                <Edit3 className="w-3 h-3" />
                                <span>{t.name}</span>
                                {t.isDefault && <span className="text-[10px]">(默认)</span>}
                              </button>
                            ) : (
                              <span className="flex items-center gap-1">
                                <span>{t.name}</span>
                                {t.isDefault && <span className="text-[10px]">(默认)</span>}
                              </span>
                            )}
                            <span className="w-px h-3 bg-slate-200 mx-0.5" />
                            <button
                              type="button"
                              title="单独导出此模板 (.json)"
                              onClick={() => handleExportOne(t)}
                              className="inline-flex items-center gap-0.5 text-[11px] text-slate-500 hover:text-brand-600"
                            >
                              <Download className="w-3 h-3" /> 导出
                            </button>
                            {canManagePrintTemplates && !t.isDefault && (
                              <>
                                <button
                                  type="button"
                                  title="设为默认"
                                  onClick={() => setDefault(t.id)}
                                  className="text-slate-400 hover:text-amber-500 ml-0.5"
                                >
                                  <Star className="w-3 h-3" />
                                </button>
                                <button
                                  type="button"
                                  title="删除模板"
                                  onClick={() => deleteTpl(t.id)}
                                  className="text-slate-400 hover:text-red-500"
                                >
                                  <Trash2 className="w-3 h-3" />
                                </button>
                              </>
                            )}
                          </div>
                        ))}
                        {canManagePrintTemplates && <button
                          type="button"
                          onClick={() => openNewTemplate(dt)}
                          className="px-3 py-1.5 rounded-sm border border-dashed border-slate-300 hover:border-brand-500 text-slate-500 hover:text-brand-600 flex items-center gap-1"
                        >
                          <Plus className="w-3.5 h-3.5" /> 新建
                        </button>}
                        {canManagePrintTemplates && <button
                          type="button"
                          disabled={importing}
                          onClick={() => triggerImport(dt)}
                          className="px-2.5 py-1.5 rounded-sm border border-dashed border-brand-300 hover:border-brand-500 text-brand-600 hover:bg-brand-50/60 flex items-center gap-1 disabled:opacity-50"
                        >
                          <Upload className="w-3 h-3" /> 导入
                        </button>}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* 多模板文件选择导入弹窗（让用户自主勾选单个或指定模板，不强行全部导入） */}
      {pendingPickList && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-lg shadow-2xl w-full max-w-md overflow-hidden text-xs">
            <div className="px-4 py-3 bg-[#0d2247] text-white flex items-center justify-between">
              <span className="font-semibold text-sm">选择要导入的打印模板</span>
              <button type="button" onClick={() => setPendingPickList(null)}>
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 space-y-3">
              <p className="text-slate-600">
                该文件包含 {pendingPickList.length} 个模板，请勾选你要导入的模板（默认仅勾选第 1 个）：
              </p>
              <div className="max-h-60 overflow-auto divide-y border rounded-sm">
                {pendingPickList.map((item, idx) => {
                  const checked = selectedPickIdx.includes(idx);
                  return (
                    <label
                      key={idx}
                      className="flex items-center justify-between gap-2 px-3 py-2 cursor-pointer hover:bg-slate-50"
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            setSelectedPickIdx((prev) =>
                              e.target.checked ? [...prev, idx] : prev.filter((i) => i !== idx)
                            );
                          }}
                          className="accent-brand-500"
                        />
                        <span className="font-medium text-slate-800 truncate">{item.name}</span>
                      </span>
                      <span className="text-[11px] text-slate-400 shrink-0">
                        {DOC_TYPE_LABELS[item.docType] || item.docType} · {item.widthMm}×{item.heightMm}mm
                      </span>
                    </label>
                  );
                })}
              </div>
              <div className="flex justify-end gap-2 pt-2 border-t">
                <button
                  type="button"
                  onClick={() => setPendingPickList(null)}
                  className="px-4 py-1.5 border rounded-sm text-slate-600"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={importing || selectedPickIdx.length === 0}
                  onClick={() => {
                    const picked = [...selectedPickIdx]
                      .sort((a, b) => a - b)
                      .map((i) => pendingPickList[i])
                      .filter(Boolean);
                    submitImportTemplates(picked);
                  }}
                  className="px-4 py-1.5 bg-brand-500 hover:bg-brand-600 text-white rounded-sm font-medium disabled:opacity-50"
                >
                  {importing ? '导入中...' : `导入选中的 ${selectedPickIdx.length} 个模板`}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {canManagePrintTemplates && editing && (
        <PrintTemplateEditor
          initialTemplate={editing}
          shopLogoUrl={shopLogoUrl}
          shopStampUrl={shopStampUrl}
          onClose={() => setEditing(null)}
          onSaved={() => {
            load();
          }}
        />
      )}
    </div>
  );
}
