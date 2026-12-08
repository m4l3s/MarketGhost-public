/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        ink: "#0C0F14",
        panel: "#12171F",
        panel2: "#181E28",
        line: "#2A3342",
        mint: "#7DFFC3",
        bull: "#2BB673",
        bear: "#C45C5C",
        warn: "#D4A054",
        mute: "#A7B1C0",
        paper: "#E8EDF4",
      },
      fontFamily: {
        sans: ['"IBM Plex Sans"', "ui-sans-serif", "system-ui", "sans-serif"],
        mono: ['"IBM Plex Mono"', "ui-monospace", "monospace"],
      },
      fontSize: {
        "2xs": ["11px", "15px"],
      },
    },
  },
  plugins: [],
};
