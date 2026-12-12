import { parseFoldseek, selectRows, validateSettings, cropAfdbPdb, modelUrl } from './afdb-core.mjs';
import { zipStream } from './zip-stream.mjs';

export const SERVICE_VERSION = '1.0.0';
const DAY = 24 * 60 * 60 * 1000;
const MAX_UPLOAD = 25 * 1024 * 1024;
const MAX_PDB = 8 * 1024 * 1024;
const MAX_ZIP = 1024 * 1024 * 1024;
const encoder = new TextEncoder();

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
}

async function sha256(data) {
  const bytes = typeof data === 'string' ? encoder.encode(data) : data;
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
}

function token() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('');
}

function equalHash(a, b) {
  if (typeof a !== 'string' || a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i += 1) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

async function limitedBytes(response, limit) {
  const advertised = Number(response.headers.get('content-length'));
  if (advertised > limit) {
    await response.body?.cancel();
    throw new ApiError(413, `檔案超過 ${Math.round(limit / 1024 / 1024)} MiB 上限。`);
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > limit) {
        await reader.cancel();
        throw new ApiError(413, `檔案超過 ${Math.round(limit / 1024 / 1024)} MiB 上限。`);
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
  return result;
}

async function readJson(request, limit = MAX_UPLOAD) {
  if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/json')) {
    throw new ApiError(415, '請使用 JSON 格式提交工作。');
  }
  const bytes = await limitedBytes(request, limit);
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new ApiError(400, '無法讀取提交的資料，請重新上傳。'); }
}

const baseKey = (id) => `jobs/${id}/`;
const jobKey = (id) => `${baseKey(id)}job.json`;
const itemKey = (id, itemId) => `${baseKey(id)}items/${itemId}.json`;
const pdbKey = (id, itemId) => `${baseKey(id)}pdb/${itemId}.pdb`;
const finalKey = (id) => `${baseKey(id)}final.json`;

async function getJson(bucket, key) {
  const object = await bucket.get(key);
  if (!object) return null;
  return object.json ? object.json() : JSON.parse(await object.text());
}

async function putJson(bucket, key, value) {
  return bucket.put(key, JSON.stringify(value), { httpMetadata: { contentType: 'application/json' } });
}

async function authorize(request, bucket, id, allowExpired = false) {
  const authorization = request.headers.get('Authorization') || '';
  const match = /^Bearer ([a-f0-9]{64})$/.exec(authorization);
  if (!match) throw new ApiError(401, '工作憑證遺失，請在原本的瀏覽器開啟或重新上傳。');
  const job = await getJson(bucket, jobKey(id));
  if (!job) throw new ApiError(404, '找不到這個工作，可能已被清除。');
  if (!equalHash(await sha256(match[1]), job.tokenHash)) throw new ApiError(403, '工作憑證不符，無法存取此工作。');
  if (!allowExpired && Date.now() >= Date.parse(job.expiresAt)) throw new ApiError(410, '工作連結已超過 24 小時有效期限，請重新上傳；仍可清除此工作。');
  return job;
}

function rowSummary(row) {
  const { targetSequence, ...rest } = row;
  return rest;
}

function filename(row) {
  const original = row.filename || `${row.accession}_${row.fragment}_v${row.version}_${row.tstart}-${row.tend}.pdb`;
  const safe = original.replace(/[^A-Za-z0-9_.-]/g, '_').replace(/^\.+/, '').slice(0, 180);
  return `${row.id}_${safe || 'fragment.pdb'}`;
}

async function jobItems(bucket, job, includeSequences = false) {
  // Metadata objects are small; fetching eight at once bounds R2 fan-out.
  const all = [];
  for (let start = 0; start < job.rows.length; start += 8) {
    const batch = await Promise.all(job.rows.slice(start, start + 8).map(async (row) => {
      const stored = await getJson(bucket, itemKey(job.id, row.id));
      const item = { ...rowSummary(row), filename: filename(row), status: 'pending', ...stored };
      if (!includeSequences) delete item.sequence;
      return item;
    }));
    all.push(...batch);
  }
  return all;
}

function stats(items, final = null) {
  const success = items.filter((item) => item.status === 'success').length;
  const failed = items.filter((item) => item.status === 'failed').length;
  return { total: items.length, pending: items.length - success - failed, success, failed,
    retained: final ? final.retainedIds.length : null, removed: final ? final.removed.length : null };
}

async function snapshot(bucket, job) {
  const [items, final] = await Promise.all([jobItems(bucket, job), getJson(bucket, finalKey(job.id))]);
  if (final) {
    const retained = new Set(final.retainedIds);
    const removed = new Map(final.removed.map((r) => [r.id, r]));
    for (const item of items) {
      if (retained.has(item.id)) item.decision = 'retained';
      else if (removed.has(item.id)) {
        item.decision = 'removed';
        item.representativeId = removed.get(item.id).representativeId;
        item.reason = removed.get(item.id).reason;
      }
    }
  }
  return { id: job.id, filename: job.filename, createdAt: job.createdAt, expiresAt: job.expiresAt,
    settings: job.settings, total: job.rows.length, items, stats: stats(items, final),
    warnings: job.warnings, inputRows: job.inputRows, rejectedCount: job.rejected.length,
    exactDuplicateCount: job.duplicateRows.length, finalized: Boolean(final), edgeCount: final?.edgeCount ?? 0 };
}

async function createJob(request, bucket) {
  const input = await readJson(request);
  if (typeof input.text !== 'string' || !input.text.trim()) throw new ApiError(400, '請先上傳 Foldseek 結果檔。');
  if (encoder.encode(input.text).length > MAX_UPLOAD) throw new ApiError(413, '結果檔超過 25 MiB 上限。');
  let parsed, settings, selected;
  try {
    settings = validateSettings(input.settings || {});
    parsed = parseFoldseek(input.text);
    selected = selectRows(parsed.rows, settings);
  } catch (error) { throw new ApiError(400, error.message || '結果檔格式或設定不正確。'); }
  if (!selected.selected.length) throw new ApiError(400, '沒有符合目前門檻的 AFDB 模型，請調整門檻後重試。');
  if (selected.selected.length > 1000) throw new ApiError(400, '每個工作最多處理 1,000 個模型，請調整門檻或拆分結果檔。');
  const secret = token();
  const now = new Date();
  const job = { id: crypto.randomUUID(), filename: String(input.filename || 'foldseek-results.tsv').slice(0, 200),
    createdAt: now.toISOString(), expiresAt: new Date(+now + DAY).toISOString(),
    tokenHash: await sha256(secret), inputSha256: await sha256(input.text), inputRows: parsed.rows.length,
    schema: parsed.schema, settings, rows: selected.selected,
    rejected: selected.rejected || [], duplicateRows: selected.duplicateRows || [],
    warnings: [...(parsed.warnings || []), ...(selected.warnings || [])], serviceVersion: SERVICE_VERSION };
  await putJson(bucket, jobKey(job.id), job);
  return json({ id: job.id, token: secret, filename: job.filename, settings,
    total: job.rows.length, rows: job.rows.map((row) => ({ ...rowSummary(row), status: 'pending', filename: filename(row) })),
    warnings: job.warnings, inputRows: job.inputRows, rejectedCount: job.rejected.length,
    exactDuplicateCount: job.duplicateRows.length, stats: stats(job.rows.map(() => ({ status: 'pending' }))),
    createdAt: job.createdAt, expiresAt: job.expiresAt }, 201);
}

function validRemote(url) {
  const parsed = new URL(url);
  return parsed.protocol === 'https:' && parsed.hostname === 'alphafold.ebi.ac.uk' &&
    !parsed.username && !parsed.password && (!parsed.port || parsed.port === '443');
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function downloadModel(url, fetcher) {
  if (!validRemote(url)) throw new Error('模型來源不是受支援的 AFDB 官方網址。');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      let current = url;
      let response;
      for (let redirect = 0; redirect < 4; redirect += 1) {
        response = await fetcher(current, { redirect: 'manual', signal: controller.signal,
          headers: { 'Accept': 'chemical/x-pdb,text/plain,*/*' } });
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('Location');
          await response.body?.cancel();
          if (!location) throw new Error('AFDB 回傳無效的重新導向。');
          current = new URL(location, current).href;
          if (!validRemote(current)) throw new Error('AFDB 重新導向至不支援的來源，已停止下載。');
          if (redirect === 3) throw new Error('AFDB 重新導向次數過多。');
          continue;
        }
        break;
      }
      if (response.status === 429 || response.status >= 500) {
        await response.body?.cancel();
        if (attempt < 2) { clearTimeout(timer); await wait(250 * 2 ** attempt); continue; }
      }
      if (!response.ok) throw new Error(response.status === 404
        ? 'AFDB 無法提供搜尋結果指定的模型版本，未改用其他版本。'
        : `AFDB 下載失敗（HTTP ${response.status}）。`);
      const bytes = await limitedBytes(response, MAX_PDB);
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (!text.includes('ATOM  ')) throw new Error('下載內容不含 PDB 原子記錄。');
      return { bytes, text, attempts: attempt + 1, downloadedUrl: current };
    } catch (error) {
      if (error.name === 'AbortError') throw new Error('AFDB 下載超過 20 秒，請重試此筆模型。');
      throw error;
    } finally { clearTimeout(timer); }
  }
  throw new Error('AFDB 模型下載失敗。');
}

async function processItem(bucket, job, itemId, fetcher) {
  const row = job.rows.find((candidate) => candidate.id === itemId);
  if (!row) throw new ApiError(404, '此模型不屬於目前工作。');
  const existing = await getJson(bucket, itemKey(job.id, itemId));
  if (existing?.status === 'success') return json({ item: { ...rowSummary(row), ...existing } });
  if (await getJson(bucket, finalKey(job.id))) {
    if (existing?.status === 'failed') await bucket.delete(finalKey(job.id));
    else throw new ApiError(409, '此工作已完成，請重新建立工作後再處理。');
  }
  const sourceUrl = modelUrl(row);
  let result;
  try {
    const downloaded = await downloadModel(sourceUrl, fetcher);
    const cropped = cropAfdbPdb(downloaded.text, row);
    const resultBytes = encoder.encode(cropped.pdb);
    await bucket.put(pdbKey(job.id, itemId), resultBytes, { httpMetadata: { contentType: 'chemical/x-pdb' } });
    result = { ...rowSummary(row), filename: filename(row), id: itemId, status: 'success',
      sourceUrl, downloadedUrl: downloaded.downloadedUrl, sourceSha256: await sha256(downloaded.bytes),
      resultSha256: await sha256(resultBytes), resultBytes: resultBytes.length,
      sequence: cropped.sequence, caCount: cropped.caCount, atomCount: cropped.atomCount,
      meanPlddt: cropped.meanPlddt, sequenceVerified: true, attempts: downloaded.attempts,
      processedAt: new Date().toISOString() };
  } catch (error) {
    result = { ...rowSummary(row), filename: filename(row), id: itemId, status: 'failed', sourceUrl,
      error: String(error.message || '模型下載或裁切失敗。').slice(0, 500), processedAt: new Date().toISOString() };
  }
  await putJson(bucket, itemKey(job.id, itemId), result);
  return json({ item: result });
}

function taxonomyKey(item) {
  const taxid = String(item.taxid || '').trim();
  if (/^[1-9]\d*$/.test(taxid)) return `taxid:${taxid}`;
  const species = String(item.species || '').trim();
  return species && !/^(?:unknown|unclassified|unidentified|na|n\/a|none|-)$/i.test(species)
    ? `species:${species}` : `unknown:${item.id}`;
}

async function finalize(request, bucket, job) {
  const input = await readJson(request, 4 * 1024 * 1024);
  if (!Array.isArray(input.retainedIds) || !Array.isArray(input.removed)) throw new ApiError(400, '去冗餘結果格式不正確。');
  const items = await jobItems(bucket, job, true);
  if (items.some((item) => item.status === 'pending')) throw new ApiError(409, '仍有模型尚未完成處理。');
  const success = new Map(items.filter((item) => item.status === 'success').map((item) => [item.id, item]));
  const retained = new Set(input.retainedIds);
  if (retained.size !== input.retainedIds.length || input.retainedIds.some((id) => !success.has(id))) throw new ApiError(400, '保留清單含重複或無效模型。');
  const removedIds = new Set();
  const removed = [];
  for (const item of input.removed) {
    if (!item || !success.has(item.id) || retained.has(item.id) || removedIds.has(item.id) || !retained.has(item.representativeId)) {
      throw new ApiError(400, '刪除清單或代表對應不正確。');
    }
    const original = success.get(item.id);
    const representative = success.get(item.representativeId);
    if (original.query !== representative.query || taxonomyKey(original) !== taxonomyKey(representative)) {
      throw new ApiError(400, '去冗餘不可跨查詢或物種群組。');
    }
    if (job.settings.dedupMode === 'none' || (job.settings.dedupMode === 'exact' && original.sequence !== representative.sequence)) {
      throw new ApiError(400, '去冗餘結果與所選模式不符。');
    }
    removedIds.add(item.id);
    removed.push({ id: item.id, representativeId: item.representativeId, reason: String(item.reason || '同物種近似重複').slice(0, 250) });
  }
  if (retained.size + removedIds.size !== success.size) throw new ApiError(400, '去冗餘結果未涵蓋全部成功模型。');
  const totalBytes = input.retainedIds.reduce((sum, id) => sum + success.get(id).resultBytes, 0);
  if (totalBytes > MAX_ZIP) throw new ApiError(413, '本次 PDB 總量超過 1 GiB，請降低模型數量後重新處理。');
  const edgeCount = Number(input.edgeCount ?? input.edges?.length ?? 0);
  if (!Number.isSafeInteger(edgeCount) || edgeCount < 0 || edgeCount > success.size * Math.max(0, success.size - 1) / 2) {
    throw new ApiError(400, '近似配對數不正確。');
  }
  const final = { retainedIds: input.retainedIds, removed, edgeCount, totalBytes,
    finalizedAt: new Date().toISOString(), algorithmVersion: SERVICE_VERSION,
    deduplicationExecution: 'browser-web-worker', representativePolicy: ['website_qcov', 'website_probability', 'cropped_CA_count', 'cropped_mean_pLDDT', 'accession', 'input_order'] };
  await putJson(bucket, finalKey(job.id), final);
  return json({ finalized: true, stats: stats(items, final), edgeCount, totalBytes });
}

function tsv(rows, columns) {
  function cell(value) {
    let text = value === undefined || value === null ? '' : String(value);
    if (/^[=+@]/.test(text)) text = `'${text}`;
    return /[\t\r\n"]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  }
  return [columns.join('\t'), ...rows.map((row) => columns.map((column) => cell(row[column])).join('\t'))].join('\n') + '\n';
}

async function downloadZip(bucket, job) {
  const final = await getJson(bucket, finalKey(job.id));
  if (!final) throw new ApiError(409, '請先完成去冗餘，再下載結果。');
  const items = await jobItems(bucket, job, true);
  const byId = new Map(items.map((item) => [item.id, item]));
  const retained = final.retainedIds.map((id) => byId.get(id));
  if (retained.some((item) => !item || item.status !== 'success')) throw new ApiError(409, '工作資料不完整，請重新處理。');
  const removed = final.removed.map((record) => ({ ...rowSummary(byId.get(record.id)), ...record,
    representativeAccession: byId.get(record.representativeId).accession,
    representativeFilename: byId.get(record.representativeId).filename }));
  const skipped = [
    ...job.rejected.map((row) => ({ ...rowSummary(row), status: 'filtered' })),
    ...job.duplicateRows.map((row) => ({ ...rowSummary(row), status: 'duplicate-input' })),
    ...items.filter((item) => item.status === 'failed').map((item) => ({ ...item, reason: item.error })),
  ];
  const manifestColumns = ['id', 'query', 'accession', 'fragment', 'version', 'species', 'taxid', 'filename',
    'qcov', 'probability', 'tstart', 'tend', 'tlen', 'caCount', 'atomCount', 'meanPlddt', 'sequenceVerified',
    'sourceUrl', 'sourceSha256', 'resultSha256', 'resultBytes'];
  const entries = retained.map((item) => ({ name: `pdb/${item.filename}`, data: async () => {
    const object = await bucket.get(pdbKey(job.id, item.id));
    if (!object) throw new Error('Missing archived PDB');
    return new Uint8Array(await object.arrayBuffer());
  } }));
  entries.push({ name: 'manifest.tsv', data: tsv(retained, manifestColumns) });
  entries.push({ name: 'removed.tsv', data: tsv(removed, ['id', 'query', 'accession', 'species', 'taxid', 'representativeId', 'representativeAccession', 'representativeFilename', 'reason']) });
  entries.push({ name: 'skipped.tsv', data: tsv(skipped, ['id', 'query', 'accession', 'target', 'status', 'reason', 'representativeId']) });
  entries.push({ name: 'parameters.json', data: JSON.stringify({ service: 'FoldCut', version: SERVICE_VERSION,
    jobId: job.id, inputFilename: job.filename, inputSha256: job.inputSha256, schema: job.schema,
    settings: job.settings, createdAt: job.createdAt, expiresAt: job.expiresAt,
    finalizedAt: final.finalizedAt, stats: stats(items, final), inputRows: job.inputRows,
    filteredRows: job.rejected.length, duplicateInputRows: job.duplicateRows.length,
    nearDuplicateEdges: final.edgeCount, warnings: job.warnings, representativePolicy: final.representativePolicy,
    deduplicationExecution: final.deduplicationExecution }, null, 2) + '\n' });
  entries.push({ name: 'README.txt', data: `FoldCut AFDB structure preparation\n\n` +
    `此 ZIP 由 Foldseek AFDB 結果產生。版本 ${SERVICE_VERSION}，工作 ${job.id}。\n` +
    `PDB ${retained.length} 個；去冗餘移除 ${removed.length} 個；未納入／失敗 ${skipped.length} 筆。\n\n` +
    `裁切依結果檔的 1-based inclusive 目標 Cα 順序索引 tstart–tend，保留範圍內全部原始 ATOM 記錄、座標與殘基編號。\n` +
    `下載使用結果指定之 AFDB fragment/model version，完整 Cα 序列逐字核對；不一致時跳過，不自動切換至其他版本。\n` +
    `連續對齊區間是操作性裁切範圍，不是自動驗證的生物學結構域邊界。\n\n` +
    `近似去冗餘使用 difflib SequenceMatcher(autojunk=False) 相容的 matching-block heuristic，並非標準序列比對的百分比 identity。\n` +
    `去冗餘分別在同一 query 與物種群組內進行；代表依網站 qcov、probability、片段 CA 長度、平均 pLDDT、accession 及輸入順序決定。\n` +
    `使用網站分數，沒有裁後 Foldseek 重比對、文獻補充、InterPro/Pfam 判讀或研究專案的 19 參考邊界審核。\n` +
    `近似連通分量允許傳遞關係；每個移除項目不一定直接與其代表符合成對門檻。\n\n` +
    `manifest.tsv 為保留結構來源、模型版本、裁切區間與 SHA256；removed.tsv 為刪除對應；skipped.tsv 為篩選／下載／核對失敗原因；parameters.json 保存本次設定。\n` +
    `網頁工作連結有效至 ${job.expiresAt}。24 小時為存取期限；請使用網頁的清除功能刪除暫存，不代表檔案會在到期時自動刪除。\n` +
    `ZIP 逐檔壓縮並串流輸出；不支援壓縮的執行環境採標準 STORE 封裝。PDB 檔案內容可直接供後續分析。\n` });
  return new Response(zipStream(entries, new Date(job.createdAt)), { headers: {
    'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="FoldCut_${job.id.slice(0, 8)}.zip"`,
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  } });
}

async function clearJob(bucket, id) {
  let cursor;
  do {
    const result = await bucket.list({ prefix: baseKey(id), cursor, limit: 1000 });
    const keys = result.objects.map((object) => object.key);
    if (keys.length) await bucket.delete(keys);
    cursor = result.truncated ? result.cursor : undefined;
  } while (cursor);
}

export async function handleApi(request, env, _ctx = {}, options = {}) {
  const url = new URL(request.url);
  if (url.pathname === '/api/health' && request.method === 'GET') {
    return json({ ok: true, storage: Boolean(env?.BUCKET), version: SERVICE_VERSION });
  }
  if (!env?.BUCKET) return json({ error: '暫存服務尚未就緒，請稍後重試。' }, 503);
  try {
    const bucket = env.BUCKET;
    if (url.pathname === '/api/jobs' && request.method === 'POST') return await createJob(request, bucket);
    const route = /^\/api\/jobs\/([a-f0-9-]{36})(?:\/(results|finalize|download\.zip|items\/([^/]+)))?$/.exec(url.pathname);
    if (!route) throw new ApiError(404, '找不到這個操作。');
    const [, id, action, encodedItem] = route;
    const job = await authorize(request, bucket, id, request.method === 'DELETE' && !action);
    if (!action && request.method === 'GET') return json(await snapshot(bucket, job));
    if (!action && request.method === 'DELETE') { await clearJob(bucket, id); return json({ deleted: true }); }
    if (action === 'results' && request.method === 'GET') {
      const items = await jobItems(bucket, job, true);
      return json({ items: items.filter((item) => item.status === 'success'), stats: stats(items) });
    }
    if (encodedItem && request.method === 'POST') {
      return await processItem(bucket, job, decodeURIComponent(encodedItem), options.fetcher || globalThis.fetch);
    }
    if (action === 'finalize' && request.method === 'POST') return await finalize(request, bucket, job);
    if (action === 'download.zip' && request.method === 'GET') return await downloadZip(bucket, job);
    throw new ApiError(405, '這個操作不支援目前的請求方式。');
  } catch (error) {
    if (!(error instanceof ApiError)) console.error('FoldCut API failure:', error.name, error.message);
    return json({ error: error instanceof ApiError ? error.message : '處理服務暫時發生錯誤，請稍後重試。' }, error instanceof ApiError ? error.status : 500);
  }
}
