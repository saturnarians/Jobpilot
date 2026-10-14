/** Shared application-mode contract for CLI and future user settings UI. */
export interface ApplicationSettings {
  /** True by default: require explicit candidate confirmation before final submission. */
  requireApplicationConfirmation: boolean;
}

export const DEFAULT_APPLICATION_SETTINGS: Readonly<ApplicationSettings> = Object.freeze({
  requireApplicationConfirmation: true,
});

export type SettingSource = 'default' | 'local-file' | 'environment';
export interface ResolvedApplicationSettings {
  settings: ApplicationSettings;
  source: SettingSource;
}

export function parseBooleanSetting(value: unknown, settingName = 'setting'): boolean {
  if (value === true || value === 'true' || value === '1' || value === 'on') return true;
  if (value === false || value === 'false' || value === '0' || value === 'off') return false;
  throw new Error(`${settingName} must be true or false.`);
}

export function resolveApplicationSettings(input: {
  localFile?: Partial<ApplicationSettings> | null;
  environmentValue?: string;
} = {}): ResolvedApplicationSettings {
  if (input.environmentValue !== undefined) {
    return {
      settings: { requireApplicationConfirmation: parseBooleanSetting(input.environmentValue, 'JOBPILOT_REQUIRE_APPLICATION_CONFIRMATION') },
      source: 'environment',
    };
  }
  if (input.localFile?.requireApplicationConfirmation !== undefined) {
    return {
      settings: { requireApplicationConfirmation: parseBooleanSetting(input.localFile.requireApplicationConfirmation, 'requireApplicationConfirmation') },
      source: 'local-file',
    };
  }
  return { settings: { ...DEFAULT_APPLICATION_SETTINGS }, source: 'default' };
}

export interface AutomaticSubmissionGate {
  requireApplicationConfirmation: boolean;
  adapterState: 'SUPPORTED' | 'DEGRADED' | 'USER_GUIDED_ONLY' | 'DISABLED';
  adapterSupportsSubmit: boolean;
  sourceAuthorizationVerified: boolean;
  userAuthorizedAutomaticSubmission: boolean;
  requiredFieldsVerified: boolean;
  challengePresent: boolean;
  platformRequiresConfirmation: boolean;
}

/** The preference alone never grants permission to submit. Every safety gate must pass. */
export function canSubmitAutomatically(gate: AutomaticSubmissionGate): boolean {
  return gate.requireApplicationConfirmation === false
    && gate.adapterState === 'SUPPORTED'
    && gate.adapterSupportsSubmit
    && gate.sourceAuthorizationVerified
    && gate.userAuthorizedAutomaticSubmission
    && gate.requiredFieldsVerified
    && !gate.challengePresent
    && !gate.platformRequiresConfirmation;
}
