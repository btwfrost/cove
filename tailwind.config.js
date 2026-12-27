/** @type {import('tailwindcss').Config} */

// Panel surfaces follow the active theme through --cove-panel-* variables, so
// one palette drives bg-ink-*, opacity modifiers, borders and hovers for every
// theme. --cove-panel-alpha is 1 on the flat Discord Dark theme and below 1
// where the glass themes should show their background through.
const panel = (shade, fallback) =>
  `rgb(var(--cove-panel-${shade}, ${fallback}) / calc(var(--cove-panel-alpha, 1) * <alpha-value>))`;

export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        // Discord's dark surfaces by default: rail, sidebars, chat, inputs.
        ink: {
          950: panel('950', '17 18 20'),
          900: panel('900', '30 31 34'),
          850: panel('850', '43 45 49'),
          800: panel('800', '49 51 56'),
          750: panel('750', '56 58 64'),
          700: panel('700', '64 66 73'),
          650: panel('650', '78 80 88'),
          600: panel('600', '109 111 120'),
          500: panel('500', '128 132 142'),
          400: panel('400', '148 155 164'),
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
        'update-in': {
          from: { opacity: '0', transform: 'translateY(-100%)' },
          to: { opacity: '1', transform: 'translateY(0)' },
        },
        'call-drift': {
          '0%': { transform: 'translate3d(0, 0, 0) scale(1)' },
          '50%': { transform: 'translate3d(14px, -8px, 0) scale(1.08)' },
          '100%': { transform: 'translate3d(-8px, 10px, 0) scale(0.96)' },
        },
        'eq-bar': {
          '0%, 100%': { transform: 'scaleY(0.28)' },
          '50%': { transform: 'scaleY(1)' },
        },
      },
      animation: {
        'fade-up': 'fade-up 0.18s ease-out both',
        'pop-in': 'pop-in 0.16s ease-out both',
        'pulse-ring': 'pulse-ring 1.1s ease-out infinite',
        'update-in': 'update-in 0.22s ease-out both',
        'call-drift': 'call-drift 9s ease-in-out infinite',
        'eq-bar': 'eq-bar 0.9s ease-in-out infinite',
      },
    },
  },
  plugins: [],
};
