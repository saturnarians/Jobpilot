export const outcomeProviders = ['GMAIL', 'OUTLOOK', 'MANUAL'] as const;
export type OutcomeProvider = (typeof outcomeProviders)[number];

export const applicationOutcomeTypes = [
  'INTERVIEW_INVITATION',
  'RECRUITER_SCREEN',
  'ASSESSMENT',
  'REJECTION',
  'OFFER',
  'WITHDRAWAL',
  'AMBIGUOUS',
] as const;
export type ApplicationOutcomeType = (typeof applicationOutcomeTypes)[number];

export const outcomeEventStatuses = ['RECORDED', 'SUGGESTED', 'CORRECTED', 'DISMISSED', 'DELETED'] as const;
export type OutcomeEventStatus = (typeof outcomeEventStatuses)[number];

export interface ApplicationOutcomeEvent {
  id: string;
  userId: string;
  tenantId: string;
  applicationId: string;
  provider: OutcomeProvider;
  providerMessageId: string | null;
  classifierVersion: string;
  outcomeType: ApplicationOutcomeType;
  confidence: number;
  status: OutcomeEventStatus;
  evidenceReceivedAt: string | null;
  detectedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface DetectOutcomeInput {
  userId: string;
  tenantId: string;
  applicationId: string;
  provider: Exclude<OutcomeProvider, 'MANUAL'>;
  providerMessageId: string;
  classifierVersion: string;
  outcomeType: ApplicationOutcomeType;
  confidence: number;
  evidenceReceivedAt?: string | null;
  detectedAt?: string;
}

export interface CorrectOutcomeInput {
  outcomeType: Exclude<ApplicationOutcomeType, 'AMBIGUOUS'>;
  applicationId?: string;
  reason: string;
}

export const HIGH_CONFIDENCE_OUTCOME_THRESHOLD = 0.9;

export function isApplicationOutcomeType(value: unknown): value is ApplicationOutcomeType {
  return typeof value === 'string' && applicationOutcomeTypes.includes(value as ApplicationOutcomeType);
}

export function isOutcomeProvider(value: unknown): value is OutcomeProvider {
  return typeof value === 'string' && outcomeProviders.includes(value as OutcomeProvider);
}
