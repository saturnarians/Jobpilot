/** Browser script of the AI key page (account.ts). Only `import type` works here: nothing is bundled. */
import type { OwnAiView } from '../../../../packages/own-ai/src/own-ai-service.ts';

const { byId, el, api, act, start } = app;
const [provider, model, key, note] = [byId<HTMLSelectElement>('own-ai-provider'), byId<HTMLInputElement>('own-ai-model'), byId<HTMLInputElement>('own-ai-key'), byId('own-ai-note')];
const [save, remove] = [byId<HTMLButtonElement>('own-ai-save'), byId<HTMLButtonElement>('own-ai-remove')];
let providers: OwnAiView['providers'] = [];

function pick() {
  const chosen = providers.find((item) => item.id === provider.value);
  const link = byId<HTMLAnchorElement>('own-ai-keylink');
  model.placeholder = chosen?.exampleModel ? `e.g. ${chosen.exampleModel}` : '';
  link.hidden = !chosen?.keyUrl;
  if (chosen?.keyUrl) link.href = chosen.keyUrl;
}

function stateOf({ key: saved, dailyCalls }: OwnAiView): string {
  if (!saved) return 'Not set: JobPilot uses its own AI model for you, within your daily share.';
  if (saved.status === 'REJECTED') return `${saved.providerLabel} refused your key ending ${saved.keyEnding}${saved.rejectedAt ? ` on ${new Date(saved.rejectedAt).toLocaleString()}` : ''}. JobPilot is using its own AI for you until you save a working key.`;
  return `Using ${saved.providerLabel} (${saved.model}) with the key ending ${saved.keyEnding}. ${saved.callsToday} of ${dailyCalls} calls used today.`;
}

function show(info: OwnAiView) {
  const offered = info.available || Boolean(info.key);
  byId('own-ai').hidden = !offered;
  byId('own-ai-off').hidden = offered;
  byId('own-ai-cap').textContent = String(info.dailyCalls);
  const chosen = info.key?.provider ?? provider.value;
  providers = info.providers;
  provider.replaceChildren(...providers.map((item) => el('option', item.label, { value: item.id })));
  if (providers.some((item) => item.id === chosen)) provider.value = chosen;
  if (info.key && !model.value) model.value = info.key.model;
  pick();
  byId('own-ai-state').textContent = stateOf(info);
  remove.hidden = !info.key;
  save.hidden = !info.available;
  save.textContent = info.key ? 'Test and replace' : 'Test and save';
}

provider.addEventListener('change', pick);
save.addEventListener('click', () => void act(save, note, 'Testing your key with one short request…', async () => {
  const { data } = await api<{ data: OwnAiView }>('/api/v1/own-ai', 'PUT',
    { provider: provider.value, model: model.value, apiKey: key.value, acceptDataUse: byId<HTMLInputElement>('own-ai-accept').checked });
  key.value = '';
  show(data);
  return 'Saved. JobPilot now uses your key for your AI work.';
}));
remove.addEventListener('click', () => {
  if (!confirm('Remove your AI key? JobPilot goes back to its own AI model, within your daily share.')) return;
  void act(remove, note, 'Removing…', async () => { show((await api<{ data: OwnAiView }>('/api/v1/own-ai', 'DELETE')).data); return 'Your AI key was removed.'; });
});
void start(async () => show((await api<{ data: OwnAiView }>('/api/v1/own-ai')).data));
