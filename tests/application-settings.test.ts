import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canSubmitAutomatically,
  DEFAULT_APPLICATION_SETTINGS,
  parseBooleanSetting,
  resolveApplicationSettings,
  type AutomaticSubmissionGate,
} from '../packages/automation/src/application-settings.ts';

const safeGate: AutomaticSubmissionGate = {
  requireApplicationConfirmation: false,
  adapterState: 'SUPPORTED',
  adapterSupportsSubmit: true,
  sourceAuthorizationVerified: true,
  userAuthorizedAutomaticSubmission: true,
  requiredFieldsVerified: true,
  challengePresent: false,
  platformRequiresConfirmation: false,
};

test('confirmation is enabled by default', () => {
  assert.deepEqual(DEFAULT_APPLICATION_SETTINGS, { requireApplicationConfirmation: true });
  assert.deepEqual(resolveApplicationSettings().settings, { requireApplicationConfirmation: true });
});
test('local setting and environment override resolve predictably', () => {
  assert.equal(resolveApplicationSettings({ localFile: { requireApplicationConfirmation: false } }).settings.requireApplicationConfirmation, false);
  assert.equal(resolveApplicationSettings({ localFile: { requireApplicationConfirmation: false }, environmentValue: 'true' }).settings.requireApplicationConfirmation, true);
  assert.equal(resolveApplicationSettings({ environmentValue: 'off' }).source, 'environment');
});
test('boolean parser rejects ambiguous values', () => {
  assert.equal(parseBooleanSetting('1'), true);
  assert.equal(parseBooleanSetting('off'), false);
  assert.throws(() => parseBooleanSetting('sometimes'), /true or false/);
});
test('automatic submission only passes when every safety gate passes', () => {
  assert.equal(canSubmitAutomatically(safeGate), true);
  const denied: Array<Partial<AutomaticSubmissionGate>> = [
    { requireApplicationConfirmation: true },
    { adapterState: 'USER_GUIDED_ONLY' },
    { adapterSupportsSubmit: false },
    { sourceAuthorizationVerified: false },
    { userAuthorizedAutomaticSubmission: false },
    { requiredFieldsVerified: false },
    { challengePresent: true },
    { platformRequiresConfirmation: true },
  ];
  for (const override of denied) assert.equal(canSubmitAutomatically({ ...safeGate, ...override }), false, JSON.stringify(override));
});
test('current manual-web adapter cannot submit automatically even when preference is opted in', async () => {
  const { applicationAdapters } = await import('../packages/automation/src/adapter-registry.ts');
  const manual = applicationAdapters[0];
  assert.equal(canSubmitAutomatically({
    ...safeGate,
    adapterState: manual.state,
    adapterSupportsSubmit: manual.supportsSubmit,
  }), false);
});
