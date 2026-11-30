import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";
import { componentTagger } from "lovable-tagger";

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => ({
  server: {
    host: "::",
    port: 8080,
    hmr: {
      overlay: false,
    },
  },
  // `npm run preview` + túnel da Cloudflare (compartilhar-portal.bat): o Vite
  // recusa hosts desconhecidos, então o domínio do túnel precisa estar liberado.
  preview: {
    port: 4173,
    strictPort: true,
    allowedHosts: [".trycloudflare.com"],
  },
  plugins: [react(), mode === "development" && componentTagger()].filter(Boolean),
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
    dedupe: ["react", "react-dom", "react/jsx-runtime", "react/jsx-dev-runtime", "@tanstack/react-query", "@tanstack/query-core"],
  },
  build: {
    rollupOptions: {
      output: {
        // xlsx e jspdf só são usados na exportação de Assinaturas — não
        // devem pesar no chunk de vendor que todo mundo baixa no 1º acesso.
        manualChunks: {
          xlsx: ["xlsx"],
          jspdf: ["jspdf", "jspdf-autotable"],
        },
      },
    },
  },
}));
