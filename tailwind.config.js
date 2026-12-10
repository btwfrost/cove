/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        ink: {
          900: '#0a0d14',
          850: '#0d1119',
          800: '#10151f',
          750: '#131924',
          700: '#171f2c',
          650: '#1c2532',
          600: '#222c3c',
          500: '#2b3648',
          400: '#3a475c',
        },
        tide: {
          300: '#7ff0d4',
          400: '#3ee0bb',
          500: '#12c9a0',
          600: '#0aa181',
        },
      },
      fontFamily: {
        sans: ['Inter', 'ui-sans-serif', 'system-ui', 'sans-serif'],
        display: ['"Space Grotesk"', 'Inter', 'system-ui', 'sans-serif'],
      },
      boxShadow: {
        panel: '0 24px 70px -24px rgb(0 0 0 / 0.85)',
        glow: '0 0 0 1px rgb(62 224 187 / 0.35), 0 12px 40px -12px rgb(18 201 160 / 0.45)',
      },
      keyframes: {
        'fade-up': {
          from: { opacity: '0', transform: 'translateY(6px)' },
          to: { opacity: '1', transform: 'translateY(0)' },
        },
        'pop-in': {
          from: { opacity: '0', transform: 'scale(0.96) translateY(8px)' },
          to: { opacity: '1', transform: 'scale(1) translateY(0)' },
        },
        'pulse-ring': {
          '0%': { boxShadow: '0 0 0 0 rgb(62 224 187 / 0.55)' },
          '70%': { boxShadow: '0 0 0 7px rgb(62 224 187 / 0)' },
          '100%': { boxShadow: '0 0 0 0 rgb(62 224 187 / 0)' },
        },
      },
      animation: {
        'fade-up': 'fade-up 0.18s ease-out both',
        'pop-in': 'pop-in 0.16s ease-out both',
        'pulse-ring': 'pulse-ring 1.1s ease-out infinite',
      },
    },
  },
  plugins: [],
};
