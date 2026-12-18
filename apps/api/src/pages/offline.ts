/** What the service worker shows when the device has no network (http/pwa.ts). Holds no personal data: it is stored in the browser. */
import { page } from './layout.ts';

export function renderOfflinePage(): { html: string; nonce: string } {
  return page(`<h1>You are offline</h1><p>JobPilot needs an internet connection. Nothing you saved is lost.</p>
<p><button id="retry" type="button">Try again</button></p>`, `document.getElementById('retry').addEventListener('click',()=>location.reload());`, 'Offline');
}
