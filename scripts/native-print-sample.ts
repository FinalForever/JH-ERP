/**
 * v2.1.21：生成 Windows 原生（GDI）打印的示例任务版面 desktop/native/sample-layout.json
 * （内置二等分销售单模板 + 示例数据，跨 2 页以覆盖分页 / 本页小计 / 合计 / 第N页共M页）。
 * CI（.github/workflows/desktop.yml）用它在 windows-latest 上编译 JhGdiPrint.cs 并打印到 Microsoft Print to PDF。
 * 用法：node node_modules/tsx/dist/cli.mjs scripts/native-print-sample.ts
 */
import { writeFileSync } from 'node:fs';
import { nativeSampleLayout } from '../src/lib/print-native-sample';

writeFileSync('desktop/native/sample-layout.json', `${JSON.stringify(nativeSampleLayout(), null, 1)}\n`, 'utf8');
console.log('wrote desktop/native/sample-layout.json');
