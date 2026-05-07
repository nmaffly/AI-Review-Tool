import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const devPort = Number(process.env.VITE_DEV_PORT) || 5173;

export default defineConfig({
  plugins: [react()],
  server: {
    host: "localhost",
    port: devPort,
    strictPort: true,
    hmr: {
      host: "localhost",
      protocol: "ws",
      clientPort: devPort,
    },
    proxy: {
      "/api": "http://localhost:3001",
    },
  },
});
