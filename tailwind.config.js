/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        ink: {
          900: '#080b11',
          850: '#0b0f16',
          800: '#0e131c',
          750: '#131925',
          700: '#1a2230',
          650: '#212b3a',
          600: '#2a3546',
          500: '#334055',
          400: '#41506a',
        },
        // The accent shades come from CSS variables, so every text, border,
        // ring and button follows the theme or the account accent.
        tide: {
          100: 'rgb(var(--tide-100, 201 246 236) / <alpha-value>)',
          200: 'rgb(var(--tide-200, 159 240 221) / <alpha-value>)',
          300: 'rgb(var(--tide-300, 110 232 204) / <alpha-value>)',
          400: 'rgb(var(--tide-400, 62 224 187) / <alpha-value>)',
          500: 'rgb(var(--tide-500, 53 193 161) / <alpha-value>)',
          600: 'rgb(var(--tide-600, 43 157 131) / <alpha-value>)',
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
