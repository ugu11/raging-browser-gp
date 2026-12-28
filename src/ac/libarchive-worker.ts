// The worker finds libarchive.wasm next to itself, so both are served from /libarchive (see vite.config.ts).
export const create = () => new Worker(`${import.meta.env.BASE_URL}libarchive/worker-bundle.js`, { type: 'module' });
