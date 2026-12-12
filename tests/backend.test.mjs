import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { handleApi } from '../lib/job-service.mjs';
import { crc32, zipStream } from '../lib/zip-stream.mjs';
import { deduplicate } from '../lib/afdb-core.mjs';

const encoder = new TextEncoder();
class FakeBucket {
  objects = new Map();
  async put(key, data) { this.objects.set(key, typeof data === 'string' ? encoder.encode(data) : new Uint8Array(data)); }
  async get(key) {
    const data = this.objects.get(key);
    if (!data) return null;
    return { text: async () => new TextDecoder().decode(data), json: async () => JSON.parse(new TextDecoder().decode(data)),
      arrayBuffer: async () => data.slice().buffer, body: new Response(data).body };
  }
  async delete(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key); }
  async list({ prefix }) { return { objects: [...this.objects.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })), truncated: false }; }
}

function atom(serial, name, residue, number, bfactor = 90) {
  const line = Array(80).fill(' ');
  const put = (start, value) => [...value].forEach((character, index) => { line[start + index] = character; });
  put(0, 'ATOM  '); put(6, String(serial).padStart(5)); put(12, name.padStart(4)); put(17, residue);
  put(21, 'A'); put(22, String(number).padStart(4)); put(30, (number * 3.8).toFixed(3).padStart(8));
  put(38, '   0.000'); put(46, '   0.000'); put(54, '  1.00'); put(60, bfactor.toFixed(2).padStart(6));
  put(76, name === 'N' ? ' N' : ' C'); return line.join('');
}
function pdb(residues = ['ALA', 'GLY', 'SER']) {
  return residues.flatMap((residue, index) => [atom(index * 2 + 1, 'N', residue, index + 1), atom(index * 2 + 2, 'CA', residue, index + 1)]).join('\n') + '\nTER\nEND\n';
}

const header = 'query\ttarget\tprob\tqstart\tqend\tqlen\ttstart\ttend\ttlen\ttseq\ttaxid\ttaxname';
const row = (id, prob = 1, taxid = '9606') => `query_A\tAF-${id}-F1-model_v6\t${prob}\t1\t3\t3\t1\t2\t3\tAGS\t${taxid}\tHomo sapiens`;
const inputText = [header, row('P11111'), row('P22222', .99), row('P33333', .98)].join('\n');
const settings = { minLength: 1, minProbability: 0, minQcov: 0, dedupMode: 'exact' };
async function request(env, path, { method = 'GET', token, body, fetcher } = {}) {
  const headers = new Headers(); if (token) headers.set('Authorization', `Bearer ${token}`);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  return handleApi(new Request(`https://foldcut.test${path}`, { method, headers,
    body: body === undefined ? undefined : JSON.stringify(body) }), env, {}, { fetcher });
}
async function newJob(env, text = inputText, overrides = {}) {
  const response = await request(env, '/api/jobs', { method: 'POST', body: { text, filename: 'upload.m8', settings, ...overrides } });
  assert.equal(response.status, 201, await response.clone().text()); return response.json();
}
const fetcher = async (url) => new Response(String(url).includes('P33333') ? pdb(['ALA', 'ALA', 'ALA']) : pdb());
function pythonZip(bytes, script) {
  const run = spawnSync(process.env.PYTHON_BIN || 'python3', ['-c', 'import io,json,sys,zipfile\nz=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))\nassert z.testzip() is None\n' + script], { input: bytes, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
}

test('storage readiness, malformed upload and upload-size errors are explicit', async () => {
  let response = await request({}, '/api/health');
  assert.deepEqual(await response.json(), { ok: true, storage: false, version: '1.0.0' });
  response = await request({}, '/api/jobs', { method: 'POST', body: {} }); assert.equal(response.status, 503);
  const env = { BUCKET: new FakeBucket() };
  response = await request(env, '/api/jobs', { method: 'POST', body: { text: inputText, settings: { minProbability: null } } });
  assert.equal(response.status, 400);
  response = await request(env, '/api/jobs', { method: 'POST', body: { text: 'query\ttarget\n' } }); assert.equal(response.status, 400);
  response = await request(env, '/api/jobs', { method: 'POST', body: { text: 'x'.repeat(25 * 1024 * 1024) } }); assert.equal(response.status, 413);
});

test('download, verified crop, dedup, resumable state, retry after finalize and ZIP work end to end', async () => {
  const env = { BUCKET: new FakeBucket() }, job = await newJob(env), path = `/api/jobs/${job.id}`;
  assert.equal(job.total, 3); assert.match(job.token, /^[a-f0-9]{64}$/);
  assert.equal((await request(env, path)).status, 401);
  assert.equal((await request(env, path, { token: 'a'.repeat(64) })).status, 403);
  const records = []; let fetchCount = 0;
  const countedFetch = async (url) => { fetchCount += 1; return fetcher(url); };
  for (const entry of job.rows) {
    const response = await request(env, `${path}/items/${entry.id}`, { method: 'POST', token: job.token, fetcher: countedFetch });
    assert.equal(response.status, 200); records.push((await response.json()).item);
  }
  assert.deepEqual(records.map((r) => r.status), ['success', 'success', 'failed']);
  assert.match(records[2].error, /序列.*不一致/);
  assert.equal(records[0].caCount, 2); assert.equal(records[0].atomCount, 4);
  assert.match(records[0].sourceSha256, /^[a-f0-9]{64}$/); assert.match(records[0].resultSha256, /^[a-f0-9]{64}$/);
  await request(env, `${path}/items/${job.rows[0].id}`, { method: 'POST', token: job.token, fetcher: countedFetch });
  assert.equal(fetchCount, 3, 'successful work is idempotent');
  const result = await (await request(env, `${path}/results`, { token: job.token })).json();
  assert.equal(result.items.length, 2);
  const decisions = deduplicate(result.items, job.settings);
  let response = await request(env, `${path}/finalize`, { method: 'POST', token: job.token,
    body: { retainedIds: decisions.retainedIds, removed: decisions.removed, edgeCount: decisions.count.edges } });
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual((await response.json()).stats, { total: 3, pending: 0, success: 2, failed: 1, retained: 1, removed: 1 });
  const state = await (await request(env, path, { token: job.token })).json();
  assert.equal(state.finalized, true); assert.deepEqual(state.items.slice(0, 2).map((r) => r.decision), ['retained', 'removed']);
  assert.equal(state.items[1].representativeId, state.items[0].id); assert.equal(state.items[0].sequence, undefined);
  response = await request(env, `${path}/download.zip`, { token: job.token });
  assert.equal(response.headers.get('Content-Type'), 'application/zip');
  pythonZip(new Uint8Array(await response.arrayBuffer()), `
files=z.namelist()
assert len([f for f in files if f.startswith('pdb/')])==1
assert {'manifest.tsv','removed.tsv','skipped.tsv','parameters.json','README.txt'} <= set(files)
params=json.loads(z.read('parameters.json'))
assert params['stats']['retained']==1 and params['stats']['failed']==1
assert 'P33333' in z.read('skipped.tsv').decode()
assert 'P22222' in z.read('removed.tsv').decode()
assert z.read([f for f in files if f.startswith('pdb/')][0]).count(b'ATOM  ')==4
`);
  response = await request(env, `${path}/items/${job.rows[2].id}`, { method: 'POST', token: job.token, fetcher: async () => new Response(pdb()) });
  assert.equal((await response.json()).item.status, 'success');
  assert.equal((await (await request(env, path, { token: job.token })).json()).finalized, false);
  const retried = await (await request(env, `${path}/results`, { token: job.token })).json();
  const redone = deduplicate(retried.items, job.settings);
  response = await request(env, `${path}/finalize`, { method: 'POST', token: job.token,
    body: { retainedIds: redone.retainedIds, removed: redone.removed, edgeCount: redone.count.edges } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).stats.failed, 0);
  assert.equal((await request(env, path, { method: 'DELETE', token: job.token })).status, 200);
  assert.equal(env.BUCKET.objects.size, 0); assert.equal((await request(env, path, { token: job.token })).status, 404);
});

test('finalization rejects unfinished, cross-taxon, duplicate or incomplete decisions', async () => {
  const env = { BUCKET: new FakeBucket() }, job = await newJob(env, [header, row('P11111'), row('P22222', .99, '10090')].join('\n'));
  const path = `/api/jobs/${job.id}`;
  assert.equal((await request(env, `${path}/finalize`, { method: 'POST', token: job.token, body: { retainedIds: [], removed: [] } })).status, 409);
  for (const entry of job.rows) await request(env, `${path}/items/${entry.id}`, { method: 'POST', token: job.token, fetcher });
  for (const body of [
    { retainedIds: [job.rows[0].id], removed: [{ id: job.rows[1].id, representativeId: job.rows[0].id }] },
    { retainedIds: [job.rows[0].id, job.rows[0].id], removed: [] },
    { retainedIds: [job.rows[0].id], removed: [] },
  ]) assert.equal((await request(env, `${path}/finalize`, { method: 'POST', token: job.token, body })).status, 400);
});

test('redirects, oversize downloads and unavailable versions produce visible per-item failures', async () => {
  const env = { BUCKET: new FakeBucket() }, job = await newJob(env, [header, row('P11111')].join('\n'));
  const path = `/api/jobs/${job.id}/items/${job.rows[0].id}`;
  let response = await request(env, path, { method: 'POST', token: job.token,
    fetcher: async () => new Response(null, { status: 302, headers: { Location: 'https://other.test/model.pdb' } }) });
  assert.equal(response.status, 200); assert.match((await response.json()).item.error, /不支援的來源/);
  response = await request(env, path, { method: 'POST', token: job.token,
    fetcher: async () => new Response('ATOM  ', { headers: { 'Content-Length': String(8 * 1024 * 1024 + 1) } }) });
  assert.match((await response.json()).item.error, /8 MiB/);
  response = await request(env, path, { method: 'POST', token: job.token, fetcher: async () => new Response('missing', { status: 404 }) });
  assert.match((await response.json()).item.error, /未改用其他版本/);
});

test('expired jobs deny reads but allow explicit cleanup', async () => {
  const env = { BUCKET: new FakeBucket() }, job = await newJob(env, [header, row('P11111')].join('\n'));
  const key = `jobs/${job.id}/job.json`, stored = await (await env.BUCKET.get(key)).json();
  stored.expiresAt = '2000-01-01T00:00:00.000Z'; await env.BUCKET.put(key, JSON.stringify(stored));
  assert.equal((await request(env, `/api/jobs/${job.id}`, { token: job.token })).status, 410);
  assert.equal((await request(env, `/api/jobs/${job.id}`, { method: 'DELETE', token: job.token })).status, 200);
  assert.equal(env.BUCKET.objects.size, 0);
});

test('streamed ZIP supports compression, STORE fallback, UTF-8 names and valid CRC', async () => {
  assert.equal(crc32(encoder.encode('123456789')), 0xcbf43926);
  const calls = [], repetitive = 'ATOM\n'.repeat(10000);
  const compressed = new Uint8Array(await new Response(zipStream([
    { name: '範例.txt', data: async () => { calls.push('first'); return '中文'; } },
    { name: 'structure.pdb', data: async () => { calls.push('second'); return repetitive; } },
  ])).arrayBuffer());
  assert.deepEqual(calls, ['first', 'second']); assert.ok(compressed.length < repetitive.length / 2);
  pythonZip(compressed, 'assert z.read("範例.txt").decode()=="中文"\nassert z.getinfo("structure.pdb").compress_type==8\nassert len(z.read("structure.pdb"))==50000');
  const stored = new Uint8Array(await new Response(zipStream([{ name: 'fallback.txt', data: repetitive }], new Date(), { compress: false })).arrayBuffer());
  assert.ok(stored.length > repetitive.length);
  pythonZip(stored, 'assert z.getinfo("fallback.txt").compress_type==0\nassert len(z.read("fallback.txt"))==50000');
});
