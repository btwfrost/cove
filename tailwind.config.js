/** @type {import('tailwindcss').Config} */

// Panel surfaces follow the active theme through --cove-panel-* variables, so
// one palette drives bg-ink-*, opacity modifiers, borders and hovers for every
// theme. --cove-panel-alpha is 1 on the default Vanguard theme and below 1
// where the other themes should show their background through.
const panel = (shade, fallback) =>
  `rgb(var(--cove-panel-${shade}, ${fallback}) / calc(var(--cove-panel-alpha, 1) * <alpha-value>))`;

export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        // Carbon panels by default: rail, sidebars, chat, inputs.
        ink: {
          950: panel('950', '5 8 13'),
          900: panel('900', '9 13 20'),
          850: panel('850', '13 19 28'),
          800: panel('800', '18 25 36'),
          750: panel('750', '24 33 47'),
          700: panel('700', '33 45 63'),
          650: panel('650', '46 61 83'),
          600: panel('600', '76 94 118'),
          500: panel('500', '116 133 156'),
          400: panel('400', '148 165 188'),
        },
        // Signal amber replaces blurple. Theme and Account settings can still
        // change these variables.
        tide: {
          100: 'rgb(var(--tide-100, 255 241 204) / <alpha-value>)',
          200: 'rgb(var(--tide-200, 255 224 160) / <alpha-value>)',
          300: 'rgb(var(--tide-300, 255 209 102) / <alpha-value>)',
          400: 'rgb(var(--tide-400, 255 176 32) / <alpha-value>)',
          500: 'rgb(var(--tide-500, 229 147 10) / <alpha-value>)',
          600: 'rgb(var(--tide-600, 184 111 5) / <alpha-value>)',
        },
      },
      fontFamily: {
        // Chakra Petch gives headings and controls a tactical HUD voice.
        sans: ['Inter', '"Noto Sans"', '"Segoe UI variable"', '"Segoe UI"', 'ui-sans-serif', 'system-ui', 'sans-serif'],
        display: ['"Chakra Petch"', 'Bahnschrift', '"Segoe UI variable"', '"Segoe UI"', 'ui-sans-serif', 'sans-serif'],
      },
      boxShadow: {
        panel: '0 16px 40px -18px rgb(0 0 0 / 0.78)',
        glow: '0 0 0 1px rgb(255 176 32 / 0.38), 0 12px 40px -12px rgb(255 160 40 / 0.5)',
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
          '0%': { boxShadow: '0 0 0 0 rgb(255 176 32 / 0.6)' },
          '70%': { boxShadow: '0 0 0 7px rgb(255 176 32 / 0)' },
          '100%': { boxShadow: '0 0 0 0 rgb(255 176 32 / 0)' },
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
