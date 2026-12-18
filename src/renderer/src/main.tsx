import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-sans/500.css';
import '@fontsource/ibm-plex-sans/600.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@xterm/xterm/css/xterm.css';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';

// A plain link click would navigate the app window away. Send every link to a new window instead,
// which the main process opens in the browser (web and mail links only).
document.addEventListener('click', (e) => {
  const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
  if (!a || e.defaultPrevented || a.getAttribute('href')!.startsWith('#')) return;
  e.preventDefault();
  window.open(a.href, '_blank', 'noopener');
});

createRoot(document.getElementById('root')!).render(<App />);
