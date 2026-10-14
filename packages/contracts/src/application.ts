export const applicationStatuses = [
  'DRAFT',
  'READY',
  'QUEUED',
  'RUNNING',
  'NEEDS_REVIEW',
  'BLOCKED',
  'SUBMITTED',
  'FAILED',
  'CANCELLED',
  'SUBMISSION_UNKNOWN',
] as const;

export type ApplicationStatus = (typeof applicationStatuses)[number];

export interface JobApplication {
  id: string;
  userId: string;
  jobTitle: string;
  companyName: string;
  status: ApplicationStatus;
  createdAt: string;
  updatedAt: string;
}

export interface CreateApplicationInput {
  userId: string;
  jobTitle: string;
  companyName: string;
}

export const allowedTransitions: Readonly<Record<ApplicationStatus, readonly ApplicationStatus[]>> = {
  DRAFT: ['READY', 'CANCELLED'],
  READY: ['QUEUED', 'CANCELLED'],
  QUEUED: ['RUNNING', 'CANCELLED'],
  RUNNING: ['NEEDS_REVIEW', 'BLOCKED', 'SUBMITTED', 'FAILED', 'CANCELLED', 'SUBMISSION_UNKNOWN'],
  NEEDS_REVIEW: ['READY', 'BLOCKED', 'CANCELLED'],
  BLOCKED: ['READY', 'CANCELLED'],
  SUBMITTED: [],
  FAILED: ['READY', 'CANCELLED'],
  CANCELLED: [],
  SUBMISSION_UNKNOWN: ['NEEDS_REVIEW', 'SUBMITTED', 'FAILED'],
};

export function canTransition(from: ApplicationStatus, to: ApplicationStatus): boolean {
  return allowedTransitions[from].includes(to);
}

export function isApplicationStatus(value: unknown): value is ApplicationStatus {
  return typeof value === 'string' && applicationStatuses.includes(value as ApplicationStatus);
}
