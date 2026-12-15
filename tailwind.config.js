/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        // Discord's dark surfaces: rail, sidebars, chat, inputs and borders.
        ink: {
          950: '#111214',
          900: '#1e1f22',
          850: '#2b2d31',
          800: '#313338',
          750: '#383a40',
          700: '#404249',
          650: '#4e5058',
          600: '#6d6f78',
          500: '#80848e',
          400: '#949ba4',
        },
        // Blurple replaces the old mint accent. Theme and Account settings can
        // still change these variables.
        tide: {
          100: 'rgb(var(--tide-100, 224 227 255) / <alpha-value>)',
          200: 'rgb(var(--tide-200, 201 205 251) / <alpha-value>)',
          300: 'rgb(var(--tide-300, 165 176 255) / <alpha-value>)',
          400: 'rgb(var(--tide-400, 88 101 242) / <alpha-value>)',
          500: 'rgb(var(--tide-500, 71 82 196) / <alpha-value>)',
          600: 'rgb(var(--tide-600, 60 69 165) / <alpha-value>)',
        },
      },
      fontFamily: {
        // Discord uses one family for both body text and headings.
        sans: ['"gg sans"', '"Noto Sans"', 'Inter', 'ui-sans-serif', 'system-ui', 'sans-serif'],
        display: ['"gg sans"', '"Noto Sans"', 'Inter', 'ui-sans-serif', 'system-ui', 'sans-serif'],
      },
      boxShadow: {
        panel: '0 8px 16px rgb(0 0 0 / 0.24)',
        glow: '0 0 0 1px rgb(88 101 242 / 0.35), 0 12px 40px -12px rgb(88 101 242 / 0.45)',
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
          '0%': { boxShadow: '0 0 0 0 rgb(88 101 242 / 0.55)' },
          '70%': { boxShadow: '0 0 0 7px rgb(88 101 242 / 0)' },
          '100%': { boxShadow: '0 0 0 0 rgb(88 101 242 / 0)' },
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
