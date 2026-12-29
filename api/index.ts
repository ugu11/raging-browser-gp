// The game server as a Vercel function. vercel.json sends everything under /api here, WebSockets included.
import { createApp } from '../server/app.ts';

export default createApp();
