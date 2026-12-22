// A multi-byte character that arrives in two chunks must not become U+FFFD: the catalog-sync live dump came back with broken Chinese in 20 rows (2026-12-22),
// so the diff reported changes that did not exist and its hash changed from run to run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runStep } from '../scripts/lib/pcDeploy.mjs';

const child = (stream) =>
  `const b=Buffer.from('下單前請先確認');let i=0;const t=()=>{if(i<b.length){process.${stream}.write(b.subarray(i,i+1));i++;setTimeout(t,5)}};t()`;

for (const stream of ['stdout', 'stderr']) {
  test(`runStep keeps a character that is split over two ${stream} chunks`, async () => {
    const r = await runStep({ label: 'utf8', cmd: process.execPath, args: ['-e', child(stream)], env: process.env, timeoutMs: 20000 });
    assert.equal(r.status, 0);
    assert.equal(r[stream], '下單前請先確認');
  });
}
