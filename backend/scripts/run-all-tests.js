// Runs every test stage in order, each as its own named npm script (see "test:*" in package.json), and exits
// non-zero if any stage fails. Replaces one long `a && b && c ...` script: on some Windows setups cmd.exe
// stalled on chains of about ten or more commands, and one line gave no per-stage timing or counts.
//
//   DATABASE_URL=<scratch db> npm test                 stops at the first failing stage (like `&&` did)
//   DATABASE_URL=<scratch db> npm test -- --keep-going  runs every stage, then fails if any failed
//   npm test -- --only test:queue,test:roles            just those stages
//   TEST_STAGE_TIMEOUT_S=900                            per-stage limit (a stuck stage is killed and counted as failed)
//
// Each stage prints live; the runner tallies [PASS]/[FAIL] lines and node --test's "pass/fail" counts.
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const STAGES = [
  'test:unit', 'test:selftest', 'test:oms01', 'test:oms03:db', 'test:audit-actor', 'test:jobs', 'test:workorders',
  'test:crewfeatures:only', 'test:topology', 'test:haridwar-import', 'test:cim-import', 'test:network-layers', 'test:network-source', 'test:haridwar-cim', 'test:haridwar-real', 'test:haridwar-identity', 'test:complaint-cim', 'test:cim-api', 'test:cim-engine', 'test:cim-upload',
  'test:pool', 'test:intake-hardening:only', 'test:intake', 'test:queue', 'test:roles', 'test:loadfixes:only', 'test:startup',
  'test:verdicts', 'test:lease', 'test:restarts', 'test:lists', 'test:daily-reports', 'test:equipment-master', 'test:opcua-failover',
];

const args = process.argv.slice(2);
const keepGoing = args.includes('--keep-going');
const only = (args.find((a, i) => args[i - 1] === '--only') || '').split(',').filter(Boolean);
const timeoutMs = Number(process.env.TEST_STAGE_TIMEOUT_S || 900) * 1000;

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const missing = STAGES.filter((s) => !pkg.scripts[s]);
if (missing.length) { console.error(`run-all-tests: package.json has no script for: ${missing.join(', ')}`); process.exit(2); }
if (!process.env.DATABASE_URL) console.warn('run-all-tests: DATABASE_URL is not set; the database stages will refuse to run.');
const stages = only.length ? STAGES.filter((s) => only.includes(s)) : STAGES;

const killTree = (child) => {
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill('SIGKILL');
};
const ts = () => new Date().toTimeString().slice(0, 8);

function runStage(name) {
  return new Promise((resolve) => {
    const started = Date.now();
    let pass = 0, fail = 0, nodePass = null, nodeFail = null, timedOut = false;
    console.log(`\n[${ts()}] ===== ${name} =====`);
    const child = spawn('npm', ['run', '--silent', name], { cwd: fileURLToPath(new URL('..', import.meta.url)), shell: true, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    const timer = setTimeout(() => { timedOut = true; console.error(`[${ts()}] ${name}: no end after ${timeoutMs / 1000}s, killing it`); killTree(child); }, timeoutMs);
    const eat = (chunk, out) => {
      const text = chunk.toString();
      out.write(text);
      pass += (text.match(/\[PASS\]/g) || []).length;
      fail += (text.match(/\[FAIL\]/g) || []).length;
      const p = /ℹ pass (\d+)/.exec(text), f = /ℹ fail (\d+)/.exec(text);
      if (p) nodePass = (nodePass || 0) + Number(p[1]);
      if (f) nodeFail = (nodeFail || 0) + Number(f[1]);
    };
    child.stdout.on('data', (c) => eat(c, process.stdout));
    child.stderr.on('data', (c) => eat(c, process.stderr));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ name, code: timedOut ? 124 : code, secs: Math.round((Date.now() - started) / 1000), pass, fail, nodePass, nodeFail });
    });
  });
}

const t0 = Date.now();
const results = [];
for (const s of stages) {
  const r = await runStage(s);
  results.push(r);
  console.log(`[${ts()}] ${s}: ${r.code === 0 ? 'ok' : `FAILED (exit ${r.code})`} in ${r.secs}s`);
  if (r.code !== 0 && !keepGoing) break;
}

const totalS = Math.round((Date.now() - t0) / 1000);
const sum = (k) => results.reduce((n, r) => n + (r[k] || 0), 0);
console.log('\n================ summary ================');
for (const r of results) {
  console.log(`${r.code === 0 ? 'ok  ' : 'FAIL'} ${r.name.padEnd(28)} ${String(r.secs).padStart(4)}s  [PASS] ${r.pass}  [FAIL] ${r.fail}${r.nodePass != null ? `  node:test pass ${r.nodePass} fail ${r.nodeFail ?? 0}` : ''}`);
}
const notRun = stages.length - results.length;
console.log(`stages run ${results.length}/${stages.length}${notRun ? ` (${notRun} not run after a failure)` : ''}; total ${Math.floor(totalS / 60)}m${String(totalS % 60).padStart(2, '0')}s`);
console.log(`[PASS] ${sum('pass')}  [FAIL] ${sum('fail')}  node:test pass ${sum('nodePass')} fail ${sum('nodeFail')}`);
const failed = results.filter((r) => r.code !== 0);
console.log(failed.length ? `RESULT: FAILED (${failed.map((r) => r.name).join(', ')})` : notRun ? 'RESULT: INCOMPLETE' : 'RESULT: PASSED');
process.exit(failed.length || notRun ? 1 : 0);
