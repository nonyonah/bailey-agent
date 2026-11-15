// Private worker subprocess. Never dump credential-bearing SDK exceptions.
import {readFileSync} from 'node:fs';
import {sendTest} from './send-test-core.mjs';
try {
  const result=await sendTest(JSON.parse(readFileSync(0,'utf8')));
  console.log(JSON.stringify(result));
} catch {
  console.error('Sponsored test submission unavailable; operator reconciliation required.');
  process.exitCode=1;
}
