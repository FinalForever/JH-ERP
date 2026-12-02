import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import React from 'react';
import { serializeSystemSettingsForClient } from '../src/lib/system-settings-response';
import { ProductEditor } from '../src/components/modules/ProductEditor';
import type { SystemSettings } from '../src/lib/types';

const testRenderer = createRequire(import.meta.url)('react-test-renderer') as {
  act: (callback: () => void | Promise<void>) => Promise<void>;
  create: (node: React.ReactElement) => {
    root: {
      findByProps: (props: Record<string, unknown>) => { props: Record<string, any> };
      findByType: (type: string) => { props: Record<string, any> };
      findAllByType: (type: string) => Array<{ props: Record<string, any> }>;
    };
    update: (node: React.ReactElement) => void;
    unmount: () => void;
  };
};
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const settings = (defaultUnit: string): SystemSettings => ({
  defaultUnit,
  enableMultiUnit: false,
  defaultLowStockAlert: true,
  allowNegativeStock: true,
} as unknown as SystemSettings);

function editorProps(nextSettings: SystemSettings) {
  return {
    mode: 'new' as const,
    role: 'ADMIN' as const,
    settings: nextSettings,
    onSaved: () => {},
    onCancel: () => {},
  };
}

const editorElement = (nextSettings: SystemSettings) => React.createElement(ProductEditor, editorProps(nextSettings));

test('系统设置序列化会原样保留空字符串 defaultUnit', () => {
  const settingsForClient = serializeSystemSettingsForClient({ defaultUnit: '' });
  assert.equal(settingsForClient.defaultUnit, '');
});

test('真实商品编辑器：默认主单位留空时显示空白，保存前仍要求手填且不发建档请求', async () => {
  const originalFetch = globalThis.fetch;
  let productPosts = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === '/api/products' && init?.method === 'POST') productPosts += 1;
    return { ok: true, json: async () => ({ items: [] }) } as Response;
  }) as typeof fetch;

  let renderer: ReturnType<typeof testRenderer.create> | undefined;
  try {
    await testRenderer.act(async () => {
      renderer = testRenderer.create(editorElement(settings('')));
    });

    const primary = () => renderer!.root.findByProps({ placeholder: '如 个 / 台 / 瓶' });
    assert.equal(primary().props.value, '', '空默认值应在真实表单控件上渲染为空字符串');
    assert.notEqual(primary().props.value, '件');

    await testRenderer.act(async () => {
      renderer!.update(editorElement(settings('箱')));
    });
    assert.equal(primary().props.value, '箱', '用户尚未编辑时应跟随设置更新');

    await testRenderer.act(async () => {
      renderer!.update(editorElement(settings('')));
    });
    assert.equal(primary().props.value, '', '设置改为空后应继续显示空白，而不能回填“件”');

    const nameInput = renderer!.root.findAllByType('input').find((input) => input.props.required);
    assert.ok(nameInput, '新建商品名称输入框应存在');
    await testRenderer.act(async () => {
      nameInput!.props.onChange({ target: { value: '合成空单位商品' } });
    });
    await testRenderer.act(async () => {
      renderer!.root.findByType('form').props.onSubmit({ preventDefault() {} });
    });

    assert.equal(productPosts, 0, '主单位为空时不能向创建 API 发请求');
    const errorText = renderer!.root.findAllByType('div').some((node) => node.props.children === '请填写主单位');
    assert.equal(errorText, true, '真实表单应显示主单位必填提示');
  } finally {
    if (renderer) await testRenderer.act(async () => { renderer!.unmount(); });
    globalThis.fetch = originalFetch;
  }
});
