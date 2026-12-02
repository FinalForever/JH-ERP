export async function register(): Promise<void> {
  if (process.env.NEXT_PHASE === 'phase-production-build') return;
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    // v2.0：Prisma 7 生成的客户端是 ES 模块，改用动态 import（Next.js 文档推荐写法），Node 专用模块仍不会进入 Edge 包
    const { registerNodeInstrumentation } = await import('./instrumentation-node');
    await registerNodeInstrumentation();
  }
}
