/**
 * Session replay with PostHog (docs/operations/session-replay.md). Off unless JOBPILOT_POSTHOG_KEY is set, and then
 * only for people who say yes on the banner. What a recording can contain is limited in the browser, before
 * anything is sent:
 *   - every piece of text on the page and everything typed is masked (replaced with *), so CVs, answers, emails
 *     and job details never leave the browser; what PostHog sees is layout, clicks, scrolling and page addresses;
 *   - no autocapture, no page-view or other analytics events: only the recording itself is sent;
 *   - no cookies (localStorage, after consent), no person profiles, never identified by email or account id;
 *   - the admin pages are never recorded, nor anything an admin does inside a user's account;
 *   - consent is checked again as each batch is sent, so data buffered before "No thanks" is dropped, not flushed.
 * The PostHog script is served from this server (posthog-js from npm, the build that loads no further scripts),
 * so the page's Content-Security-Policy only has to allow sending data to the PostHog host, not running its code.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { ServerResponse } from 'node:http';

export interface ReplayConfig { key: string; host: string; script: { body: Buffer; href: string; hash: string } | null }

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);

export function readReplayConfig(env: Record<string, string | undefined> = process.env, loadScript = true): ReplayConfig | null {
  const key = env.JOBPILOT_POSTHOG_KEY?.trim();
  if (!key) return null;
  if (!/^phc_[A-Za-z0-9_-]{20,80}$/.test(key)) throw new Error('JOBPILOT_POSTHOG_KEY must be a PostHog project API key (starts with phc_).');
  const raw = env.JOBPILOT_POSTHOG_HOST?.trim() || 'https://eu.i.posthog.com';
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('JOBPILOT_POSTHOG_HOST must be a URL such as https://eu.i.posthog.com.'); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOCAL.has(url.hostname))) throw new Error('JOBPILOT_POSTHOG_HOST must use https.');
  if (url.pathname !== '/' || url.search || url.hash || url.username) throw new Error('JOBPILOT_POSTHOG_HOST must be just the host, such as https://eu.i.posthog.com.');
  let script: ReplayConfig['script'] = null;
  if (loadScript) {
    const path = createRequire(import.meta.url).resolve('posthog-js/dist/array.full.no-external.js');
    const body = readFileSync(path);
    const hash = createHash('sha256').update(body).digest('hex').slice(0, 16);
    script = { body, hash, href: `/assets/replay.js?v=${hash}` };
  }
  return { key, host: url.origin, script };
}

export const replay = readReplayConfig();

export function sendReplayScript(response: ServerResponse, config: ReplayConfig | null = replay): void {
  if (!config?.script) { response.statusCode = 404; response.end(); return; }
  response.setHeader('content-type', 'text/javascript; charset=utf-8');
  response.setHeader('x-content-type-options', 'nosniff');
  response.setHeader('cache-control', 'public, max-age=31536000, immutable');
  response.end(config.script.body);
}

/** Extra Content-Security-Policy source for connect-src, or '' when replay is off. */
export const replayConnectSource = (config: ReplayConfig | null = replay) => (config ? ` ${config.host}` : '');

/** Banner and footer control; empty when replay is off. */
export function replayMarkup(config: ReplayConfig | null = replay): { banner: string; footer: string } {
  if (!config) return { banner: '', footer: '' };
  return {
    banner: `<div id="replay-consent" class="consent" role="region" aria-labelledby="replay-consent-title" hidden>
<p id="replay-consent-title"><strong>Help us improve JobPilot?</strong></p>
<p>Allow anonymous screen recordings of how you use these pages. All text and everything you type is hidden before anything is sent, so your CV and answers are never recorded. You can turn this off at any time from the page footer. <a href="/privacy#screen-recordings">Details</a></p>
<p class="consent-actions"><button type="button" id="replay-allow">Allow recordings</button> <button type="button" id="replay-deny" class="secondary">No thanks</button></p></div>`,
    footer: ' · <button type="button" id="replay-settings" class="link" hidden>Screen recordings</button>',
  };
}

/**
 * The loader, run on every page (inside the page's CSP nonce). It loads PostHog only after a yes. The script must
 * stay free of backslashes: it is a template literal.
 */
export function replayLoader(nonce: string, config: ReplayConfig | null = replay): string {
  if (!config?.script) return '';
  const settings = JSON.stringify({ key: config.key, host: config.host, src: config.script.href, nonce }).replace(/</g, '\\u003c');
  return `(function(){const c=${settings};const KEY='jobpilot_replay';
const read=()=>{try{return localStorage.getItem(KEY);}catch(e){return null;}};
const write=(value)=>{try{localStorage.setItem(KEY,value);}catch(e){}};
const banner=document.getElementById('replay-consent');const settingsButton=document.getElementById('replay-settings');
if(!banner||location.pathname.indexOf('/admin')===0||sessionStorage.getItem('jobpilot_support'))return;
let started=false;
function start(){if(started)return;started=true;const script=document.createElement('script');script.src=c.src;script.nonce=c.nonce;script.async=true;
script.onload=()=>{const ph=window.posthog;if(!ph)return;ph.init(c.key,{api_host:c.host,persistence:'localStorage',autocapture:false,capture_pageview:false,capture_pageleave:false,
capture_dead_clicks:false,capture_exceptions:false,capture_heatmaps:false,rageclick:false,disable_surveys:true,disable_web_experiments:true,disable_external_dependency_loading:true,
person_profiles:'identified_only',enable_recording_console_log:false,capture_performance:false,
session_recording:{maskAllInputs:true,maskTextSelector:'*',recordHeaders:false,recordBody:false,recordCrossOriginIframes:false,blockSelector:'[data-replay-block]'},
before_send:(event)=>event&&read()==='yes'&&(event.event==='$snapshot'||event.event.indexOf('$session_')===0)?event:null});};
document.head.append(script);}
function stop(){if(window.posthog&&window.posthog.__loaded){window.posthog.stopSessionRecording();window.posthog.opt_out_capturing();window.posthog.reset();}started=false;}
function show(){banner.hidden=false;}
document.getElementById('replay-allow').addEventListener('click',()=>{write('yes');banner.hidden=true;settingsButton.hidden=false;if(window.posthog&&window.posthog.__loaded){window.posthog.opt_in_capturing();window.posthog.startSessionRecording();}else start();});
document.getElementById('replay-deny').addEventListener('click',()=>{write('no');banner.hidden=true;settingsButton.hidden=false;stop();});
settingsButton.addEventListener('click',show);
const choice=read();if(choice==='yes'){settingsButton.hidden=false;start();}else if(choice==='no'){settingsButton.hidden=false;}else show();})();`;
}
