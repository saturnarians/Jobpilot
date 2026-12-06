/** Shared page shell: HTML escaping, the per-response CSP nonce and the common layout. */
import { randomBytes } from 'node:crypto';

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
}

export function page(body: string, script: string): { html: string; nonce: string } {
  const nonce = cryptoNonce();
  return {
    nonce,
    html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>JobPilot · Instant Apply</title>
<style>
:root{color-scheme:dark;font-family:Inter,ui-sans-serif,system-ui,sans-serif;background:#100d18;color:#f7f3ff}
*{box-sizing:border-box}body{margin:0;min-height:100vh;background:radial-gradient(circle at 15% 0%,#35204f 0,transparent 42%),#100d18}
main{width:min(760px,calc(100% - 32px));margin:8vh auto;padding:clamp(22px,5vw,44px);border:1px solid #ffffff20;border-radius:24px;background:#ffffff0b;box-shadow:0 24px 90px #0008}
.eyebrow{color:#c6a8ff;text-transform:uppercase;letter-spacing:.13em;font-size:12px;font-weight:700}
h1{font-size:clamp(30px,6vw,48px);line-height:1.05;margin:12px 0}p{color:#c8c0d4;line-height:1.6}
label{display:block;margin:28px 0 8px;font-weight:650}input{width:100%;padding:16px;border-radius:12px;border:1px solid #665879;background:#171220;color:white;font-size:16px}
button{margin-top:14px;padding:14px 20px;border:0;border-radius:12px;background:#b28aff;color:#1a1026;font-weight:800;font-size:15px;cursor:pointer}
button:disabled{opacity:.6;cursor:wait}.muted{font-size:13px;color:#a79db4}#status{margin-top:22px;padding:16px;border-radius:12px;background:#ffffff0b;white-space:pre-wrap}
dl{display:grid;grid-template-columns:130px 1fr;gap:12px;margin-top:24px}dt{color:#bda7dc;font-weight:700}dd{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
a{color:#c6a8ff}#job{margin-top:20px;padding-top:12px;border-top:1px solid #ffffff20}
#prepare{margin-top:28px;padding-top:12px;border-top:1px solid #ffffff20}#prep-status:not(:empty){margin-top:18px;padding:14px;border-radius:12px;background:#ffffff0b}#requirements{list-style:none;padding:0}#requirements li{margin:14px 0;padding:14px;border:1px solid #ffffff20;border-radius:12px}#requirements button{margin:8px 8px 0 0;padding:10px 14px;font-size:14px}label.check{display:flex;gap:10px;align-items:flex-start;font-weight:500}label.check input{width:auto;margin-top:4px}#materials{list-style:none;padding:0}#materials li{margin:12px 0;padding:14px;border:1px solid #ffffff20;border-radius:12px}#materials button,#materials a.button{margin:8px 8px 0 0;padding:10px 14px;font-size:14px}#materials a.button{display:inline-block;border-radius:12px;background:#b28aff;color:#1a1026;font-weight:800;text-decoration:none}#materials a.button:focus-visible{outline:3px solid #fff;outline-offset:2px}ol.cards{list-style:none;padding:0}ol.cards li{margin:12px 0;padding:14px;border:1px solid #ffffff20;border-radius:12px}ol.cards li.high{border-color:#b28aff}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:8px 6px;border-bottom:1px solid #ffffff20}.visually-hidden{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}a#google{display:inline-block;padding:12px 18px;border-radius:12px;background:#fff;color:#1a1026;font-weight:800;text-decoration:none}a#google:focus-visible{outline:3px solid #b28aff;outline-offset:2px}.error{padding:12px 14px;border-radius:12px;background:#ff5d7a22;border:1px solid #ff5d7a66}
textarea{width:100%;padding:14px;border-radius:12px;border:1px solid #665879;background:#171220;color:white;font:inherit;font-size:15px}select{width:100%;margin-top:8px;padding:12px;border-radius:10px;border:1px solid #665879;background:#171220;color:white;font-size:15px}.requirement{margin:0;color:#f7f3ff}.state{margin:6px 0 0;font-size:14px}.state-verified_match{color:#8ee6a8}.state-confirmed_gap{color:#ffb38a}#add-fact input+input{margin-top:8px}
pre{white-space:pre-wrap;overflow-wrap:anywhere;padding:16px;border-radius:12px;background:#171220;font:inherit;line-height:1.6}
</style></head><body><main>${body}</main><script nonce="${nonce}">${script}</script></body></html>`,
  };
}

export function cryptoNonce(): string {
  // Nonce is only a CSP allowance for this one generated page response.
  return randomBytes(18).toString('hex');
}
