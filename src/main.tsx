import '@fontsource/saira-condensed/latin-500.css';
import '@fontsource/saira-condensed/latin-600.css';
import '@fontsource/saira-condensed/latin-700.css';
import './style.css';
import { render } from 'preact';
import { App } from './ui/app.ts';
import { Root } from './ui/views.tsx';

const mount = document.getElementById('app')!;
let queued = false;
const draw = () => {
  if (queued) return;
  queued = true;
  queueMicrotask(() => { queued = false; render(<Root app={app} />, mount); });
};
let app: App;
try {
  app = new App(document.getElementById('view') as HTMLCanvasElement, draw);
  draw();
  void app.start();
} catch (e) {
  console.error(e);
  mount.innerHTML = '<main class="fatal"><h1>This browser cannot run the game</h1><p>It needs WebGL 2. Update the browser, or turn on hardware acceleration in its settings.</p></main>';
}
if (import.meta.env.DEV || new URLSearchParams(location.search).has('debug')) Object.assign(window, { app: app! });
