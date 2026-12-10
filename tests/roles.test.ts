import test from 'node:test';
import assert from 'node:assert/strict';
import { roleGroups, stem, titleSearchTerms, titleSimilarity } from '../packages/matching/src/roles.ts';
import { buildScoringProfile, rulesScore } from '../packages/scoring/src/scoring.ts';

test('stems join word forms and leave short words alone', () => {
  assert.equal(stem('finance'), stem('Financial'));
  assert.equal(stem('developer'), stem('development'));
  assert.equal(stem('engineering'), stem('engineer'));
  assert.equal(stem('designers'), stem('design'));
  assert.equal(stem('data'), 'data');
  assert.equal(stem('ios'), 'ios');
});

test('role groups recognise other names for the same job, as whole words', () => {
  assert.deepEqual([...roleGroups('Senior Node.js Developer')], ['backend']);
  assert.ok(roleGroups('Site Reliability Engineer').has('infrastructure'));
  assert.ok(roleGroups('Financial Analyst').has('finance'));
  assert.equal(roleGroups('Database Administrator').size, 0, '"data" must not match inside "database"');
  assert.equal(roleGroups('Account Executive').size, 0);
});

test('search terms: stems and group titles, no short substrings, bounded', () => {
  const finance = titleSearchTerms('finance');
  assert.ok(finance.includes('financ') && finance.includes('accountant'));
  const backend = titleSearchTerms('backend');
  assert.ok(backend.includes('node.js developer') && backend.includes('software engineer'));
  assert.ok(titleSearchTerms('product manager').every((term) => term.length >= 4), 'no "pm"-style substrings');
  assert.ok(titleSearchTerms('qa').every((term) => term.length >= 4));
  assert.ok(titleSearchTerms('backend').length <= 24);
  assert.deepEqual(titleSearchTerms('  '), []);
});

test('title similarity: exact words, word forms, and same kind of job', () => {
  assert.equal(titleSimilarity('Backend Engineer', 'Backend Engineer'), 1);
  assert.equal(titleSimilarity('Node.js Developer', 'Senior Backend Engineer', new Set(['senior'])), 0.8);
  assert.equal(titleSimilarity('Accountant', 'Sales Manager'), 0);
});

test('rules score: same skills under another title name now clears the default bar; unrelated jobs still do not', () => {
  const cv = { basics: { label: 'Node.js Developer' }, skills: [{ name: 'TypeScript', keywords: ['Node.js', 'PostgreSQL', 'Redis'] }] };
  const before = buildScoringProfile(cv as never);
  const job = { id: 'a', title: 'Senior Backend Engineer', company: 'Acme', description: 'We use TypeScript, Node.js, PostgreSQL and Redis.' };
  assert.ok(rulesScore(before, job).score >= 70, `scored ${rulesScore(before, job).score}`);
  assert.ok(rulesScore(before, { id: 'b', title: 'Account Executive', company: 'Acme', description: 'Sell software.' }).score < 25);
});

test('a career switcher: the search names the new job, so it counts for the title part', () => {
  const cv = { basics: { label: 'Accountant' }, skills: [{ name: 'SQL', keywords: ['Excel', 'Python'] }] };
  const job = { id: 'a', title: 'Data Analyst', company: 'Acme', description: 'SQL, Python and Excel every day.' };
  const withoutSearch = rulesScore(buildScoringProfile(cv as never), job).score;
  const withSearch = rulesScore(buildScoringProfile(cv as never, [], ['data analyst']), job).score;
  assert.ok(withSearch >= withoutSearch + 40, `${withoutSearch} → ${withSearch}`);
  assert.notEqual(buildScoringProfile(cv as never, [], ['data analyst']).hash, buildScoringProfile(cv as never).hash, 'a new search re-scores');
  assert.equal(buildScoringProfile(cv as never, [], []).hash, buildScoringProfile(cv as never).hash, 'no searches: stored scores stay valid');
});
