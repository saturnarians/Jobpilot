export function applicationFormUrl(url: string): string | null;
export function hasForm(probes: Array<{ emptyFields?: number }>): boolean;
export function sameQuestion(a: string, b: string): boolean;
export const MAX_PAGES: number;
export function hasEeoAnswers(fields: Array<{ key?: string; value?: string }>): boolean;
export interface StepFrame { frameId?: number; url?: string; guard?: string | null; requiredLeft?: string[]; next: string[]; submit: string[]; unknownSubmit?: number }
export type StepDecision =
  | { action: 'stop'; reason: string; left?: string[] }
  | { action: 'next'; label: string; frameId?: number }
  | { action: 'review'; label: string; frameId?: number; url?: string };
export function decideStep(frames: StepFrame[], page: number, draftedNow?: number): StepDecision;
