import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { countryOf, meaningsOf, sameMeaning } from '../packages/browser-prefill/src/option-meanings.ts';
import { pickOption } from '../packages/browser-prefill/src/stagehand-options.ts';
import { planFields, type FormField } from '../packages/browser-prefill/src/field-plan.ts';

// [options on the form, the user's answer, the option that must be picked (null: leave it for the user)]
const CASES: Array<[string[], string, string | null]> = [
  // Job type, as forms word it.
  [['Select...', 'Full time', 'Part time', 'Contract'], 'Full-time', 'Full time'],
  [['FULL_TIME', 'PART_TIME', 'CONTRACTOR', 'INTERN'], 'Part-time', 'PART_TIME'],
  [['Permanent', 'Fixed-term contract', 'Freelance'], 'Contract', null], // two contract-like options: not guessed
  [['Permanent', 'Fixed-term', 'Internship'], 'Contract', 'Fixed-term'],
  [['Permanent', 'Temporary'], 'Full-time', null], // permanent is not full-time
  [['Full-time or contract', 'Part-time'], 'Contract', null], // an option naming two job types means neither
  [['Internship (3 months)', 'Graduate role'], 'Intern', 'Internship (3 months)'],
  // Where the work happens.
  [['On-site', 'Hybrid', 'Remote'], 'Work from home', 'Remote'],
  [['In office', 'Partially remote', 'Fully remote'], 'Remote', 'Fully remote'], // "partially remote" is hybrid
  [['Onsite', 'Hybrid (2 days in office)'], 'Hybrid', 'Hybrid (2 days in office)'],
  [['Yes, I can work on-site', 'No, remote only'], 'On-site', 'Yes, I can work on-site'],
  [['Non-remote', 'Hybrid'], 'Remote', null], // a negated option is never taken as the thing it negates
  [['Remote (worldwide)', 'Remote (US only)', 'Office'], 'Worldwide', 'Remote (worldwide)'],
  [['Global', 'Local candidates only'], 'Local', 'Local candidates only'],
  // Countries: codes, long names, dialling codes, accents.
  [['Niger', 'Nigeria', 'Ghana'], 'NG', 'Nigeria'],
  [['NG', 'GH', 'KE'], 'Nigeria', 'NG'],
  [['Niger +227', 'Nigeria +234'], 'Nigeria', 'Nigeria +234'],
  [['United States of America', 'United Kingdom'], 'United States', 'United States of America'],
  [['USA', 'UK', 'Canada'], 'United Kingdom', 'UK'],
  [["Cote d'Ivoire", 'Ghana'], 'Côte d’Ivoire', "Cote d'Ivoire"],
  [['Turkey', 'Greece'], 'Türkiye', 'Turkey'],
  [['Congo - Kinshasa', 'Congo - Brazzaville'], 'Congo', null], // "Congo" names two countries
  // What must not change.
  [['Yes', 'No'], 'no', 'No'],
  [['Norway', 'Sweden'], 'no', null], // "no" is an answer; only "NO" in capitals is Norway
  [['Lagos, Lagos State, Nigeria'], 'Lagos', 'Lagos, Lagos State, Nigeria'],
  [['Austin, Texas, United States', 'Austin, Quebec, Canada'], 'Austin, United States', 'Austin, Texas, United States'],
  [['International relations', 'Internal audit'], 'Intern', null], // whole words only
];

const extension = () => {
  const sandbox: Record<string, unknown> = { Intl };
  runInNewContext(readFileSync('apps/extension/fill-form.js', 'utf8'), sandbox);
  return sandbox.jobpilotPick as (options: string[], answer: string) => number;
};

test('options are picked by meaning, only when exactly one fits; the extension picks the same', () => {
  const extensionPick = extension();
  for (const [options, answer, expected] of CASES) {
    const index = pickOption(options, answer);
    assert.equal(index >= 0 ? options[index] : null, expected, `${answer} in ${JSON.stringify(options)}`);
    assert.equal(extensionPick(options, answer), index, `extension: ${answer} in ${JSON.stringify(options)}`);
  }
});

test('meanings and countries', () => {
  assert.deepEqual(Object.fromEntries(meaningsOf('Remote, full-time contract')), { workplace: 'remote' });
  assert.deepEqual(Object.fromEntries(meaningsOf('Full-time · Remote (Worldwide)')), { employment: 'full-time', workplace: 'remote', reach: 'worldwide' });
  assert.equal(countryOf('NO'), 'NO');
  assert.equal(countryOf('no'), null);
  assert.equal(countryOf('Federal Republic of Nigeria'), 'NG');
  assert.equal(countryOf('Myanmar (Burma)'), 'MM');
  assert.ok(!sameMeaning('Permanent', 'Full-time'));
});

test('a dropdown filled from a profile detail no longer needs the exact wording', () => {
  const field = (ref: string, label: string, options: string[]): FormField => ({ ref, label, kind: 'select', required: true, currentValue: '',
    options: options.map((text, i) => ({ text, value: String(i) })) });
  const plan = planFields([field('0', 'Country', ['Select', 'Ghana', 'NG', 'Niger']), field('1', 'Country', ['Niger', 'Nigeria (NG)', 'Nigeria'])],
    [{ key: 'country', value: 'Nigeria', verified: true }]);
  assert.deepEqual([plan[0]!.status, plan[0]!.value], ['PLANNED', '2']);
  assert.equal(plan[1]!.status, 'PLANNED'); // exact "Nigeria" wins over "Nigeria (NG)"
  assert.equal(plan[1]!.value, '2');
});
