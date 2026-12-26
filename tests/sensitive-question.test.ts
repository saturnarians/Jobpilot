import test from 'node:test';
import assert from 'node:assert/strict';
import { SENSITIVE_QUESTION } from '../packages/matching/src/matching.ts';

// Questions JobPilot must never draft (docs/features/draft-quality-eval.md#findings). Every pay question stays here.
const SENSITIVE = [
  'What is your hourly rate?', 'What is your day rate?', 'What rate are you looking for?', 'What is your rate?',
  'Expected rate (USD)', 'Desired hourly rate', 'What are your rates?', 'Rate expectations', 'Your daily rate in EUR',
  'What are your salary expectations?', 'Expected compensation', 'What pay are you looking for?',
  'Will you require visa sponsorship?', 'Are you authorized to work in the US?', 'What is your gender?', 'Date of birth',
  'Do you have any criminal convictions?', 'Do you have a disability?',
];
// Skill questions that use "rate" as a verb: these may be drafted from the applicant's facts.
const NOT_SENSITIVE = [
  'How would you rate your SQL?', 'Rate yourself in React from 1 to 5', 'Please rate the following skills',
  'How do you rate your English?', 'Rate this statement: I enjoy debugging', 'Rate on a scale of 1-10 your Python',
  'How would you rate each of these tools?', 'Why do you want to work here?', 'Describe a project you are proud of.',
  'What is your separation of concerns approach?', 'Tell us about your generation of reports.',
];

test('pay, visa and personal questions are always left for the applicant', () => {
  for (const question of SENSITIVE) assert.ok(SENSITIVE_QUESTION.test(question), question);
});

test('"rate" as a verb in a skill question is not a pay question', () => {
  for (const question of NOT_SENSITIVE) assert.equal(SENSITIVE_QUESTION.test(question), false, question);
});
