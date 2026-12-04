import type { NextConfig } from 'next';

// CSP nonce is generated per request in src/proxy.ts（Next.js 16 起 middleware 改名为 proxy）; do not configure a static CSP here.
// Next.js reads the forwarded nonce-bearing request CSP while rendering dynamic HTML.

const nextConfig: NextConfig = {
  output: 'standalone',
  poweredByHeader: false,
  images: {
    unoptimized: true,
  },
  experimental: {
    // v2.1.17：设置 → IP 归属地库上传 .mmdb（最大 200MB）。有 proxy 时请求体默认只放行 10MB，超出会被截断
    proxyClientMaxBodySize: '210mb',
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(self), microphone=(), geolocation=()' },
          { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
        ],
      },
    ];
  },
};

export default nextConfig;
