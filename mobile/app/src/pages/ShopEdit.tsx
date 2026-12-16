import { useMemo, useRef, useState } from 'react';
import { useApp, type AppSettings } from '../lib/app-context.tsx';
import { Page, Field, ConfirmSheet } from '../components/ui.tsx';
import { ImageUploader } from '../components/ImageUploader.tsx';
import { ApiError, describeError } from '../lib/api.ts';
import { shopSettingsPatch, type ShopForm } from '../lib/shop-settings.ts';

/**
 * 店铺信息（设置 → 店铺信息）：店铺名称、联系电话、店铺地址、店铺 Logo（与电脑版一致，不提供印章）。
 * 与电脑版「设置 → 基础设置 · 店铺信息」相同，调用 PATCH /api/settings。
 * 入口与本页门禁按细粒度权限 settings.edit（管理员 can() 恒为 true）；服务器返回 403 时提示「权限不足」。
 */
export function ShopEditPage() {
  const { api, settings, user, setSession, toast, back, can } = useApp();
  const initial = useMemo<ShopForm>(() => ({
    shopName: settings?.shopName || '', shopPhone: settings?.shopPhone || '', shopAddress: settings?.shopAddress || '',
    shopLogoUrl: settings?.shopLogoUrl || null,
  }), [settings]);
  const [form, setForm] = useState<ShopForm>(initial);
  const [saving, setSaving] = useState(false);
  // v2.1.97：`saving` 是异步 state，双击「保存」或回车连发会在同一 tick 内进两次，PATCH 两遍
  // （后一次用点击时捕获的旧 patch，刚改的字段可能被写回旧值，toast 也会弹两次）。
  const savingRef = useRef(false);
  const [denied, setDenied] = useState(!can('settings.edit'));
  const [leave, setLeave] = useState(false);
  const patch = shopSettingsPatch(initial, form);
  const dirty = Object.keys(patch).length > 0;
  const set = (next: Partial<ShopForm>) => setForm((prev) => ({ ...prev, ...next }));

  async function save() {
    if (savingRef.current) return;
    if (!form.shopName.trim()) { toast('请输入店铺名称'); return; }
    if (!dirty) { back('/settings'); return; }
    savingRef.current = true;
    setSaving(true);
    try {
      const data = await api.patch<{ settings?: AppSettings }>('/api/settings', patch);
      if (data?.settings) setSession(user, data.settings);
      toast('店铺信息已保存');
      back('/settings');
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) { setDenied(true); toast('权限不足：仅有修改设置权限的人员可修改店铺信息'); }
      else toast(describeError(err, '保存失败'));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  return (
    <Page title="店铺信息" plain backFallback="/settings" onBack={() => (dirty && !denied ? setLeave(true) : back('/settings'))}
      right={!denied ? <button type="button" className="header-text-btn" disabled={saving} onClick={save}>{saving ? '保存中' : '保存'}</button> : undefined}>
      {denied ? <div className="error-box">权限不足：店铺信息仅有修改设置权限的人员可修改，请联系管理员。</div> : null}
      <div className="form">
        <Field label="店铺名称" required><input value={form.shopName} maxLength={60} disabled={denied} placeholder="打印单据抬头" onChange={(e) => set({ shopName: e.target.value })} /></Field>
        <Field label="联系电话"><input value={form.shopPhone} maxLength={40} disabled={denied} inputMode="tel" placeholder="请输入" onChange={(e) => set({ shopPhone: e.target.value })} /></Field>
        <Field label="店铺地址"><input value={form.shopAddress} maxLength={120} disabled={denied} placeholder="请输入" onChange={(e) => set({ shopAddress: e.target.value })} /></Field>
      </div>
      <div className="form">
        <div className="field stack">
          <span className="label">店铺 Logo</span>
          {denied ? <ReadonlyImage url={form.shopLogoUrl} /> : <ImageUploader urls={form.shopLogoUrl ? [form.shopLogoUrl] : []} max={1} keepPng onChange={(urls) => set({ shopLogoUrl: urls[0] || null })} />}
          <span className="hint" style={{ marginBottom: 12 }}>显示在电脑版顶栏，可在打印模板中使用</span>
        </div>
      </div>
      <p className="sub center" style={{ marginTop: 12 }}>主账号、打印模板与业务参数请在电脑版「设置」中修改</p>
      {leave ? <ConfirmSheet title="放弃修改" message="店铺信息尚未保存，确定放弃吗？" confirmText="放弃" danger onClose={() => setLeave(false)} onConfirm={() => { setLeave(false); back('/settings'); }} /> : null}
    </Page>
  );
}

function ReadonlyImage({ url }: { url: string | null }) {
  if (!url) return <span className="muted" style={{ padding: '8px 0 6px' }}>未上传</span>;
  return <div className="image-grid"><div className="image-cell"><img src={url} alt="" /></div></div>;
}
