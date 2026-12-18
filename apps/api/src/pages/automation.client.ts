/** Browser script of the Submitting page (automation.ts). Only `import type` works here: nothing is bundled. */
import type { ExecutionMode } from '../../../../packages/execution/src/execution-settings.ts';

const { byId, api, act, start } = app;
const modes = [...document.querySelectorAll<HTMLInputElement>('#mode input')];
const save = byId<HTMLButtonElement>('mode-save');
const result = byId('mode-result');

async function loadMode() {
  const { data } = await api<{ data: { executionMode: ExecutionMode; submitAvailable: boolean } }>('/api/v1/autopilot');
  for (const mode of modes) {
    mode.checked = mode.value === data.executionMode;
    mode.disabled = mode.value === 'AUTONOMOUS' && !data.submitAvailable && !mode.checked;
  }
  byId('mode-note').textContent = data.submitAvailable ? 'JobPilot can submit on some sites only. Everywhere else you submit on the employer’s site.'
    : 'Submitting is turned off on this server, so for now you always submit on the employer’s site, whatever you choose here.';
}
for (const mode of modes) mode.addEventListener('change', () => { result.textContent = 'Not saved yet.'; });
save.addEventListener('click', () => void act(save, result, 'Saving…', async () => {
  // Show what is really saved again, also when saving failed.
  try { await api('/api/v1/execution-preference', 'PATCH', { mode: modes.find((mode) => mode.checked)?.value }); } finally { await loadMode(); }
  return 'Saved.';
}));

void start(loadMode);
