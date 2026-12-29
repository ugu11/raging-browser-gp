/** Where lobbies live. Empty means the same host that served the page; set VITE_SERVER_URL when they are split. */
const configured = ((import.meta.env.VITE_SERVER_URL as string | undefined) ?? '').trim().replace(/\/+$/, '');
export const apiBase = configured;
export const wsUrl = () => `${(configured || location.origin).replace(/^http/, 'ws')}/api/ws`;
