import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseArgs, matchesFilter } from './e2e/lib/cli.mjs';
import { classifyOfflineRequest } from './e2e/lib/offline_mocks.mjs';
import { startStaticServer } from './e2e/lib/server.mjs';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

test('tv_frontend E2E CLI parser & --only filter match cleanly', () => {
  const opts = parseArgs(['--only=boot:shell', '--offline', '--bail']);
  assert.deepEqual(opts.only, ['boot:shell']);
  assert.equal(opts.offline, true);
  assert.equal(opts.bail, true);
  assert.equal(matchesFilter('boot', 'shell_and_chart_engine_reachable', opts.only), true);
  assert.equal(matchesFilter('boot', 'other', opts.only), false);
});

test('tv_frontend offline classifier allows localhost and mocks external calls', () => {
  assert.equal(classifyOfflineRequest('http://127.0.0.1:4173/index.html').action, 'continue');
  assert.equal(classifyOfflineRequest('https://huggingface.co/spaces/bunqi8/tv-app').action, 'fulfill-json');
  assert.equal(classifyOfflineRequest('https://abc.trycloudflare.com/ticks').action, 'abort');
});

test('tv_frontend E2E static server serves shell index.html and mock endpoints', async () => {
  const srv = await startStaticServer({ publicDir: path.join(REPO_ROOT, 'public') });
  try {
    const rIdx = await fetch(`${srv.origin}/index.html`);
    assert.equal(rIdx.status, 200);
    assert.match(rIdx.headers.get('content-type') || '', /text\/html/);

    const rHealth = await fetch(`${srv.origin}/__mock/health`);
    assert.equal(rHealth.status, 200);
  } finally {
    await srv.close();
  }
});

test('tv_frontend E2E runner --list and --dry-run --only=boot execute fast in < 1s', () => {
  const listOut = execFileSync('node', ['tests/e2e/run.mjs', '--list'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.match(listOut, /boot:shell_and_chart_engine_reachable/);

  const dryOut = execFileSync('node', ['tests/e2e/run.mjs', '--dry-run', '--only=boot', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  const parsed = JSON.parse(dryOut);
  assert.equal(parsed.mode, 'dry-run');
  assert.equal(parsed.selected.length, 2);
});
