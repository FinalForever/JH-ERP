// v1.52：Next.js 16 起移除 `next lint`，改用 ESLint 扁平配置
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';

const config = [
  ...nextVitals,
  ...nextTs,
  {
    // eslint-plugin-react-hooks v7 新增的 React Compiler 规则：项目未启用 React Compiler，存量代码有约 100 处
    // 「effect 里 setState / 手动 memo / 渲染期读 ref」写法，属于优化建议而非缺陷，暂不作为错误；
    // 经典的 rules-of-hooks 与 exhaustive-deps 仍按原标准检查。
    rules: {
      'react-hooks/set-state-in-effect': 'off',
      'react-hooks/preserve-manual-memoization': 'off',
      'react-hooks/refs': 'off',
      'react-hooks/purity': 'off',
      'react-hooks/immutability': 'off',
    },
  },
  {
    ignores: ['.next/**', 'src/generated/**', 'node_modules/**', 'desktop/**', 'public/sw.js', 'next-env.d.ts'],
  },
];

export default config;
