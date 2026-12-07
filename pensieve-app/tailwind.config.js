/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: 'class',
  content: [
    './index.html',
    './src/**/*.{js,jsx,ts,tsx}',
    './node_modules/preline/preline.js', // 👈 Preline
  ],
  theme: { extend: {} },
  plugins: [require('preline/plugin')],   // 👈 Preline
};
