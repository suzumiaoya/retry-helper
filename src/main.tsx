import React from 'react';
import ReactDOM from 'react-dom/client';
import '@fontsource-variable/inter';
import './styles/liquid-glass.css';
import { App } from './App';
import { isTauriRuntime } from './services/storage';

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Root container #root not found in index.html');
}

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

if (
  import.meta.env.PROD &&
  !isTauriRuntime() &&
  typeof window !== 'undefined' &&
  'serviceWorker' in navigator
) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('./sw.js').catch(() => {
      // Ignore registration failures in restricted WebViews or local file:// previews
    });
  });
}
