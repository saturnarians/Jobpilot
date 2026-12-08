/**
 * Live check against a real clamd (CI: .github/workflows/scanner-and-backups.yml).
 * The EICAR test string is assembled at run time so this file itself never looks like malware to scanners.
 */
import assert from 'node:assert/strict';
import { ClamdScanner } from '../../packages/storage/src/virus-scanner.ts';

const scanner = new ClamdScanner(process.env.JOBPILOT_CLAMAV_HOST || '127.0.0.1', Number(process.env.JOBPILOT_CLAMAV_PORT || 3310), 60_000);
assert.equal(await scanner.ping(), true, 'clamd answers PING');
const eicar = Buffer.from(['X5O!P%@AP[4\\PZX54(P^)7CC)7}$', 'EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'].join(''));
const infected = await scanner.scan(eicar);
assert.equal(infected.clean, false, 'EICAR is detected');
console.log('EICAR:', infected);
const clean = await scanner.scan(Buffer.from('%PDF-1.4\n% a harmless test CV\n'.repeat(5000)));
assert.deepEqual(clean, { clean: true }, 'an ordinary file is clean');
await assert.rejects(new ClamdScanner('127.0.0.1', 1, 2_000).scan(eicar), /unavailable/, 'no scanner: no verdict');
console.log('clamd live check passed');
