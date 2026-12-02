import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import React, { useState } from 'react';
import { PersistentTabPanes } from '../src/components/PersistentTabPanes';

const testRenderer = createRequire(import.meta.url)('react-test-renderer') as {
  act: (callback: () => void) => void;
  create: (node: React.ReactElement) => {
    root: { findByProps: (props: Record<string, unknown>) => { props: Record<string, any> } };
    update: (node: React.ReactElement) => void;
    unmount: () => void;
  };
};

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

type Tab = { key: string };
const initialTabs: Tab[] = [{ key: 'sales-new' }, { key: 'purchases' }];

function StatefulForm({ tabKey, onSubmit }: { tabKey: string; onSubmit: (key: string, value: string) => void }) {
  const [value, setValue] = useState('');
  return React.createElement('section', null,
    React.createElement('input', {
      'data-testid': `${tabKey}-input`,
      value,
      onChange: (event: { target: { value: string } }) => setValue(event.target.value),
    }),
    React.createElement('button', {
      'data-testid': `${tabKey}-save`,
      onClick: () => onSubmit(tabKey, value),
    }, '保存'),
  );
}

function renderTabs(activeKey: string, tabs: Tab[], onSubmit: (key: string, value: string) => void) {
  return React.createElement(PersistentTabPanes<Tab>, {
    tabs,
    activeKey,
    renderPane: (tab) => React.createElement(StatefulForm, { tabKey: tab.key, onSubmit }),
  });
}

test('tab switching preserves each form state and never submits implicitly', () => {
  let saveCalls = 0;
  let savedValue = '';
  const submit = (_key: string, value: string) => { saveCalls += 1; savedValue = value; };
  let tree: ReturnType<typeof testRenderer.create>;
  testRenderer.act(() => { tree = testRenderer.create(renderTabs('sales-new', initialTabs, submit)); });

  testRenderer.act(() => tree!.root.findByProps({ 'data-testid': 'sales-new-input' }).props.onChange({ target: { value: 'unfinished sale' } }));
  testRenderer.act(() => tree!.update(renderTabs('purchases', initialTabs, submit)));
  assert.equal(tree!.root.findByProps({ 'data-testid': 'sales-new-input' }).props.value, 'unfinished sale');
  assert.equal(tree!.root.findByProps({ 'data-tab-pane': 'sales-new' }).props.hidden, true);
  assert.equal(saveCalls, 0);

  testRenderer.act(() => tree!.root.findByProps({ 'data-testid': 'purchases-input' }).props.onChange({ target: { value: 'unfinished purchase' } }));
  testRenderer.act(() => tree!.update(renderTabs('sales-new', initialTabs, submit)));
  assert.equal(tree!.root.findByProps({ 'data-testid': 'sales-new-input' }).props.value, 'unfinished sale');
  assert.equal(tree!.root.findByProps({ 'data-testid': 'purchases-input' }).props.value, 'unfinished purchase');
  assert.equal(saveCalls, 0);

  testRenderer.act(() => tree!.root.findByProps({ 'data-testid': 'sales-new-save' }).props.onClick());
  assert.equal(saveCalls, 1);
  assert.equal(savedValue, 'unfinished sale');
  testRenderer.act(() => tree!.unmount());
});

test('closing a tab unmounts it, and reopening creates fresh form state', () => {
  let tree: ReturnType<typeof testRenderer.create>;
  testRenderer.act(() => { tree = testRenderer.create(renderTabs('sales-new', initialTabs, () => undefined)); });
  testRenderer.act(() => tree!.root.findByProps({ 'data-testid': 'sales-new-input' }).props.onChange({ target: { value: 'draft to discard on close' } }));

  testRenderer.act(() => tree!.update(renderTabs('purchases', [{ key: 'purchases' }], () => undefined)));
  assert.throws(() => tree!.root.findByProps({ 'data-testid': 'sales-new-input' }));

  testRenderer.act(() => tree!.update(renderTabs('sales-new', initialTabs, () => undefined)));
  assert.equal(tree!.root.findByProps({ 'data-testid': 'sales-new-input' }).props.value, '');
  testRenderer.act(() => tree!.unmount());
});
