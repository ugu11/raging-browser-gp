/** Mods travel over a WebSocket in pieces: first this, then the file, then the server answers with an UploadAnswer. */
export interface UploadRequest { t: 'upload'; path: string; size: number; headers: Record<string, string> }
export interface UploadAnswer { status: number; text: string }
export const UPLOAD_CHUNK = 64 * 1024;
