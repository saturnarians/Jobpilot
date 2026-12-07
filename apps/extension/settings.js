// Non-secret preferences that should survive a browser restart. Tokens never come here: they live only in
// chrome.storage.session (see popup.js and scripts/check-project.mjs).
const KEYS = ['aiDrafts'];

export async function readSettings() {
  const stored = await chrome.storage.local.get(KEYS);
  return { aiDrafts: stored.aiDrafts === true };
}

export async function saveSetting(key, value) {
  if (!KEYS.includes(key) || typeof value !== 'boolean') throw new Error('Unknown setting.');
  await chrome.storage.local.set({ [key]: value });
}
