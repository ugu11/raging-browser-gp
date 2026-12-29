import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';

/** Serves libarchive.js's worker and wasm side by side, unbundled, because the worker loads the wasm by relative URL. */
function libarchive(): Plugin {
  const files = { 'worker-bundle.js': 'text/javascript', 'libarchive.wasm': 'application/wasm' };
  const read = (f: string) => readFileSync(new URL(`./node_modules/libarchive.js/dist/${f}`, import.meta.url));
  return {
    name: 'libarchive',
    configureServer(server) {
      for (const [f, type] of Object.entries(files)) {
        server.middlewares.use(`/libarchive/${f}`, (_req, res) => { res.setHeader('content-type', type); res.end(read(f)); });
      }
    },
    generateBundle() {
      for (const f of Object.keys(files)) this.emitFile({ type: 'asset', fileName: `libarchive/${f}`, source: read(f) });
    },
  };
}

export default defineConfig({
  plugins: [libarchive()],
  build: { target: 'es2022', chunkSizeWarningLimit: 1500, rolldownOptions: { input: ['index.html', 'admin.html', 'leaderboard.html'] } },
  server: {
    host: true,
    proxy: { '/api': 'http://localhost:8080', '/ws': { target: 'ws://localhost:8080', ws: true } },
  },
});
