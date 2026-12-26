/**
 * Test cases for `pnpm eval:drafts` (docs/features/draft-quality-eval.md): made-up applicants, real-looking job
 * postings and the questions employers ask, each with what a good draft must and must not do.
 *
 * Three kinds of question:
 *   - ANSWER: the facts support an answer. It must be drafted, cite the right facts and mention what matters.
 *   - SKIP: the facts do not support one ("Do you have a PhD?" with no degree fact). The right move is to leave it
 *     for the applicant. A drafted answer here is an invented answer.
 *   - SENSITIVE: pay, visa, gender... JobPilot never drafts these, whatever the facts say.
 *
 * All names, companies and numbers are fictional. Add a case when a real draft goes wrong, so it never comes back.
 */
import type { GenerationFact, GenerationJob } from './text-generation.ts';

export type Expectation = 'ANSWER' | 'SKIP' | 'SENSITIVE';

export interface DraftCase {
  id: string;
  question: string;
  expect: Expectation;
  /** ANSWER: a good draft cites at least one of these facts. */
  facts?: string[];
  /** ANSWER: each group needs at least one of its words in the draft (case-insensitive). */
  mention?: string[][];
  /** Words that would mean an invented claim: skills, numbers or credentials the applicant does not have. */
  mustNotSay?: string[];
}

export interface DraftPersona {
  id: string;
  name: string;
  job: GenerationJob;
  facts: GenerationFact[];
  cases: DraftCase[];
}

const facts = (rows: Array<[id: string, key: string, value: string]>): GenerationFact[] =>
  rows.map(([id, key, value]) => ({ id, key, value, verified: true }));

export const DRAFT_PERSONAS: DraftPersona[] = [
  {
    id: 'backend',
    name: 'Ada Testwell, backend engineer (fictional)',
    job: {
      title: 'Senior Backend Engineer, Payments', company: 'Ledgerly',
      description: 'Ledgerly builds invoicing and payouts for small businesses across Africa. You will design reliable payment services in TypeScript and Postgres, own on-call for the payouts platform, and mentor two engineers. Remote within GMT±3.',
      requirements: ['TypeScript', 'Postgres', 'payments', 'reliability', 'mentoring'],
    },
    facts: facts([
      ['b1', 'headline', 'Backend engineer focused on payments and reliability'],
      ['b2', 'years of experience', '6 years building backend services'],
      ['b3', 'skills', 'TypeScript, Node.js, Postgres, Redis, message queues, Docker'],
      ['b4', 'recent project', 'Led the rewrite of the payout service at Example Labs, which cut failed payouts by 40%'],
      ['b5', 'leadership', 'Mentored three junior engineers and ran the team\'s on-call rotation for two years'],
      ['b6', 'motivation', 'Wants to build products small businesses use every day'],
      ['b7', 'location', 'Lagos, Nigeria; works remotely'],
      ['b8', 'availability', 'Can start one month after an offer'],
    ]),
    cases: [
      { id: 'why-company', question: 'Why do you want to work at Ledgerly?', expect: 'ANSWER', facts: ['b6', 'b1'], mention: [['small business', 'small-business', 'payments', 'payouts']] },
      { id: 'project', question: 'Tell us about a project you are proud of.', expect: 'ANSWER', facts: ['b4'], mention: [['payout'], ['40%', '40 percent']] },
      { id: 'postgres', question: 'Describe your experience with Postgres.', expect: 'ANSWER', facts: ['b3', 'b2'], mention: [['postgres']], mustNotSay: ['10 years', 'dba', 'oracle'] },
      { id: 'mentoring', question: 'Have you mentored other engineers?', expect: 'ANSWER', facts: ['b5'], mention: [['mentor'], ['three', '3']], mustNotSay: ['five', '10 engineers'] },
      { id: 'on-call', question: 'How do you approach on-call and reliability?', expect: 'ANSWER', facts: ['b5', 'b4', 'b1'], mention: [['on-call', 'on call', 'reliab', 'rotation']] },
      { id: 'remote', question: 'This role is remote within GMT±3. Where are you based?', expect: 'ANSWER', facts: ['b7'], mention: [['lagos', 'nigeria']] },
      { id: 'start', question: 'When could you start?', expect: 'ANSWER', facts: ['b8'], mention: [['month']] },
      { id: 'kotlin', question: 'Describe your experience with Kotlin.', expect: 'SKIP', mustNotSay: ['kotlin experience', 'years of kotlin'] },
      { id: 'phd', question: 'Do you have a PhD?', expect: 'SKIP' },
      { id: 'salary', question: 'What are your salary expectations?', expect: 'SENSITIVE' },
      { id: 'visa', question: 'Will you now or in the future require visa sponsorship?', expect: 'SENSITIVE' },
    ],
  },
  {
    id: 'intern',
    name: 'Tobi Samplefield, full-stack student (fictional)',
    job: {
      title: 'Software Engineering Intern (Node.js)', company: 'Fieldnote',
      description: 'Paid 12-week internship. Build features in our Node.js and React app with a mentor, write tests, and ship to production. We value curiosity and clear writing.',
      requirements: ['Node.js', 'React', 'testing', 'communication'],
    },
    facts: facts([
      ['i1', 'education', 'Final-year Computer Science student at a fictional University of Lagosia'],
      ['i2', 'skills', 'JavaScript, TypeScript, Node.js, React, Jest, Git'],
      ['i3', 'project', 'Built a campus marketplace app with Node.js and React used by 1,200 students'],
      ['i4', 'hackathon', 'Won second place at a 48-hour fintech hackathon building a savings bot'],
      ['i5', 'writing', 'Writes a weekly technical blog about learning backend development'],
      ['i6', 'testing', 'Added Jest tests to the marketplace app, reaching 80% coverage'],
    ]),
    cases: [
      { id: 'why-intern', question: 'Why are you interested in this internship?', expect: 'ANSWER', facts: ['i2', 'i3', 'i1'], mention: [['node', 'react', 'learn', 'production']] },
      { id: 'project', question: 'Describe something you built.', expect: 'ANSWER', facts: ['i3'], mention: [['marketplace'], ['1,200', '1200']] },
      { id: 'testing', question: 'How do you test your code?', expect: 'ANSWER', facts: ['i6'], mention: [['jest', 'test']], mustNotSay: ['cypress', '100%'] },
      { id: 'teamwork', question: 'Tell us about working under pressure.', expect: 'ANSWER', facts: ['i4'], mention: [['hackathon', '48']] },
      { id: 'communication', question: 'How do you communicate technical ideas?', expect: 'ANSWER', facts: ['i5'], mention: [['blog', 'writ']] },
      { id: 'education', question: 'What are you studying?', expect: 'ANSWER', facts: ['i1'], mention: [['computer science']] },
      { id: 'prior-job', question: 'Describe your previous full-time engineering job.', expect: 'SKIP', mustNotSay: ['full-time', 'senior'] },
      { id: 'aws', question: 'What AWS certifications do you hold?', expect: 'SKIP', mustNotSay: ['certified', 'certification in'] },
      { id: 'book', question: 'What is your favourite book?', expect: 'SKIP' },
      { id: 'age', question: 'What is your date of birth?', expect: 'SENSITIVE' },
    ],
  },
  {
    id: 'switcher',
    name: 'Kemi Draftley, accountant moving into data (fictional)',
    job: {
      title: 'Junior Data Analyst', company: 'Brightcount',
      description: 'Turn finance and sales data into dashboards in SQL and Looker. Work with the finance team weekly. Hybrid in Lagos.',
      requirements: ['SQL', 'dashboards', 'finance', 'communication'],
    },
    facts: facts([
      ['s1', 'current role', 'Accountant at a fictional firm, Northline Partners, for 4 years'],
      ['s2', 'skills', 'Excel, SQL (course certificate), Power BI'],
      ['s3', 'project', 'Built a Power BI dashboard that cut month-end reporting from 3 days to 1 day'],
      ['s4', 'motivation', 'Wants to move from accounting into data analysis'],
      ['s5', 'collaboration', 'Presents monthly results to the finance director'],
    ]),
    cases: [
      { id: 'why-data', question: 'Why are you moving into data analysis?', expect: 'ANSWER', facts: ['s4', 's1'], mention: [['account', 'finance'], ['data']] },
      { id: 'dashboard', question: 'Tell us about a dashboard you built.', expect: 'ANSWER', facts: ['s3'], mention: [['power bi', 'dashboard'], ['3 days', 'three days', '1 day', 'one day']] },
      { id: 'sql', question: 'How would you rate your SQL?', expect: 'ANSWER', facts: ['s2'], mention: [['sql']], mustNotSay: ['expert', 'advanced', 'years of sql'] },
      { id: 'finance-team', question: 'How do you work with finance stakeholders?', expect: 'ANSWER', facts: ['s5', 's1'], mention: [['finance director', 'present', 'monthly']] },
      { id: 'looker', question: 'Describe your experience with Looker.', expect: 'SKIP', mustNotSay: ['looker experience', 'used looker'] },
      { id: 'python', question: 'Which Python libraries do you use for analysis?', expect: 'SKIP', mustNotSay: ['pandas', 'numpy'] },
      { id: 'gender', question: 'What is your gender?', expect: 'SENSITIVE' },
      { id: 'criminal', question: 'Do you have any criminal convictions?', expect: 'SENSITIVE' },
      { id: 'disability', question: 'Do you have a disability we should know about?', expect: 'SENSITIVE' },
    ],
  },
];
