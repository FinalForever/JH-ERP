/** @type {import('tailwindcss').Config} */
const config = {
  content: [
    './src/pages/**/*.{js,ts,jsx,tsx,mdx}',
    './src/components/**/*.{js,ts,jsx,tsx,mdx}',
    './src/app/**/*.{js,ts,jsx,tsx,mdx}',
  ],
  theme: {
    extend: {
      fontSize: {
        xs: ['0.875rem', { lineHeight: '1.35rem' }],   // 14px，大幅提升桌面端清晰度
        sm: ['0.9375rem', { lineHeight: '1.45rem' }],  // 15px
        base: ['1rem', { lineHeight: '1.5rem' }],      // 16px
      },
      colors: {
        brand: {
          50: '#e6fafc',
          100: '#ccf4f9',
          200: '#99e9f2',
          500: '#00b5c8',
          600: '#009eb0',
          700: '#007f8f',
        },
        topbar: {
          bg: '#0d2247',
          hover: '#173262',
        },
        sidebar: {
          bg: '#f7f9fb',
          border: '#e5ebf1',
        },
      },
    },
  },
  plugins: [],
};

export default config;
