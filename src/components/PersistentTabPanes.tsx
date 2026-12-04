import React, { type ReactNode } from 'react';

export interface PersistentTabDescriptor {
  key: string;
}

interface PersistentTabPanesProps<T extends PersistentTabDescriptor> {
  tabs: T[];
  activeKey: string;
  renderPane: (tab: T) => ReactNode;
}

/** Keeps each opened tab mounted so its local, unsaved React state survives tab switches. */
export function PersistentTabPanes<T extends PersistentTabDescriptor>({
  tabs,
  activeKey,
  renderPane,
}: PersistentTabPanesProps<T>) {
  return (
    // v2.1.16：手机上由 erp-tab-panes 整体滚动（globals.css），视图顶部工具栏与分页随内容滚动，不再固定占用视口
    <div className="erp-tab-panes flex-1 min-h-0 overflow-hidden bg-white">
      {tabs.map((tab) => {
        const active = tab.key === activeKey;
        return (
          <div
            key={tab.key}
            hidden={!active}
            aria-hidden={!active}
            className="erp-tab-pane w-full h-full"
            data-tab-pane={tab.key}
          >
            {renderPane(tab)}
          </div>
        );
      })}
    </div>
  );
}
