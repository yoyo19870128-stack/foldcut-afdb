/**
 * FoldCut's shared, browser-safe scientific core.
 *
 * This general AFDB workflow crops the uploaded Foldseek target alignment span.
 * It does not reproduce the CdPARP paper's literature/InterPro curation or its
 * post-crop Foldseek rankings. Near-duplicate similarity follows Python's
 * difflib.SequenceMatcher(None, a, b, autojunk=False), including input-order
 * tie breaking. Representatives use website scores, not post-crop re-alignment.
 */

export const CORE_VERSION = '1.0.0';
export const DEFAULT_SETTINGS = Object.freeze({
  minProbability: 0.95,
  minQcov: 0.70,
  minLength: 80,
  maxHits: 1000,
  dedupMode: 'near',
  similarity: 0.90,
  shorterCoverage: 0.95,
  lengthRatio: 0.70,
});

const AA3 = Object.freeze({
  ALA: 'A', ARG: 'R', ASN: 'N', ASP: 'D', CYS: 'C', GLN: 'Q', GLU: 'E',
  GLY: 'G', HIS: 'H', ILE: 'I', LEU: 'L', LYS: 'K', MET: 'M', PHE: 'F',
  PRO: 'P', SER: 'S', THR: 'T', TRP: 'W', TYR: 'Y', VAL: 'V', MSE: 'M',
  SEC: 'U', PYL: 'O', ASX: 'B', GLX: 'Z', UNK: 'X',
});
const AFDB_TARGET = /^(AF-([A-Z0-9]+)-F([1-9]\d*)-model_v([1-9]\d*))(?:\.(?:pdb|cif)(?:\.gz)?)?(?:\s|$)/i;
const MAX_ROWS = 5000;
const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function finiteNumber(value, label) {
  const text = String(value ?? '').trim();
  if (!NUMBER.test(text)) throw new Error(`${label} 必須是有效數值。`);
  const number = Number(text);
  if (!Number.isFinite(number)) throw new Error(`${label} 必須是有限數值。`);
  return number;
}

function integer(value, label, minimum = 1) {
  const number = finiteNumber(value, label);
  if (!Number.isInteger(number) || number < minimum) {
    throw new Error(`${label} 必須是大於或等於 ${minimum} 的整數。`);
  }
  return number;
}

function normalizeHeader(value) {
  return String(value).replace(/^\uFEFF/, '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

const HEADER_ALIASES = {
  query: ['query', 'queryid', 'queryname'],
  target: ['target', 'targetid', 'targetname'],
  probability: ['prob', 'probability'],
  qstart: ['qstart', 'querystart'], qend: ['qend', 'queryend'],
  qlen: ['qlen', 'querylength'],
  tstart: ['tstart', 'targetstart'], tend: ['tend', 'targetend'],
  tlen: ['tlen', 'targetlength'],
  targetSequence: ['tseq', 'targetsequence', 'fulltargetsequence', 'targetseq'],
  taxid: ['taxid', 'taxonomyid', 'taxonomynumber'],
  species: ['taxname', 'taxnames', 'species', 'speciesname', 'organism'],
};

function headerIndices(fields) {
  const names = fields.map(normalizeHeader);
  if (!names.some(name => HEADER_ALIASES.query.includes(name))) return null;
  const result = {};
  for (const [key, aliases] of Object.entries(HEADER_ALIASES)) {
    const matches = names.flatMap((name, index) => aliases.includes(name) ? [index] : []);
    if (matches.length > 1) throw new Error(`表頭中的 ${key} 欄位重複，請保留一欄。`);
    result[key] = matches.length ? matches[0] : -1;
  }
  const required = ['query', 'target', 'probability', 'qstart', 'qend', 'qlen',
    'tstart', 'tend', 'tlen', 'targetSequence'];
  const missing = required.filter(key => result[key] < 0);
  if (missing.length) {
    throw new Error(`結果檔缺少必要欄位：${missing.join('、')}。請上傳含完整目標序列與比對區間的 Foldseek 匯出檔。`);
  }
  return result;
}

function safeQuery(value) {
  return value.normalize('NFKD').replace(/[^A-Za-z0-9_-]/g, '_').replace(/_+/g, '_').slice(0, 40) || 'query';
}

/** Parse archived headerless 21-column web m8 or a fully named TSV export.
 * Invalid AFDB rows are skipped with line-specific warnings; schema errors fail.
 * All row IDs derive from physical line numbers, including when rows are skipped.
 */
export function parseFoldseek(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('請先選擇非空白的 Foldseek 結果檔。');
  if (text.length > 35 * 1024 * 1024) throw new Error('結果檔過大，請使用 35 MB 以內的文字結果檔。');
  const physicalLines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const usable = physicalLines.map((line, index) => ({line, number: index + 1}))
    .filter(({line}) => line.trim() && !line.trimStart().startsWith('#'));
  if (!usable.length) throw new Error('結果檔中沒有可讀取的資料列。');
  const first = usable[0].line.split('\t');
  let indices = headerIndices(first);
  const schema = indices ? 'header-tsv' : 'foldseek-web-21';
  if (!indices && first.length !== 21) {
    throw new Error(`未辨識結果格式（目前 ${first.length} 欄）。請上傳網站的 21 欄 .m8，或具有必要表頭的 TSV；一般 12 欄結果不足以核對來源序列。`);
  }
  const fieldCount = first.length;
  const data = indices ? usable.slice(1) : usable;
  if (data.length > MAX_ROWS) throw new Error(`最多可讀取 ${MAX_ROWS.toLocaleString('en-US')} 筆結果，請先縮小搜尋結果。`);
  indices ??= {query: 0, target: 1, qstart: 6, qend: 7, tstart: 8, tend: 9,
    probability: 10, qlen: 13, tlen: 14, targetSequence: 18, taxid: 19, species: 20};
  const warnings = [];
  const rows = [];
  for (const {line, number} of data) {
    const fields = line.split('\t');
    if (fields.length !== fieldCount) {
      warnings.push(`第 ${number} 行已略過：欄位數不一致。`);
      continue;
    }
    const get = key => indices[key] >= 0 ? fields[indices[key]].trim() : '';
    const target = get('target');
    const match = AFDB_TARGET.exec(target);
    if (!match) {
      warnings.push(`第 ${number} 行已略過：目標不是具有明確 fragment 與 model version 的 AFDB 模型。`);
      continue;
    }
    try {
      const query = get('query');
      if (!query) throw new Error('查詢結構名稱不可空白。');
      const qstart = integer(get('qstart'), 'qstart');
      const qend = integer(get('qend'), 'qend');
      const qlen = integer(get('qlen'), 'qlen');
      const tstart = integer(get('tstart'), 'tstart');
      const tend = integer(get('tend'), 'tend');
      const tlen = integer(get('tlen'), 'tlen');
      const probability = finiteNumber(get('probability'), 'probability');
      if (probability < 0 || probability > 1) throw new Error('probability 必須介於 0 與 1。');
      if (qstart > qlen || qend > qlen) throw new Error('查詢比對區間超過 qlen。');
      if (tstart > tend || tend > tlen) throw new Error('目標比對區間不符合 1 ≤ tstart ≤ tend ≤ tlen。');
      const targetSequence = get('targetSequence').toUpperCase();
      if (!/^[A-Z]+$/.test(targetSequence) || targetSequence.length !== tlen) {
        throw new Error('完整目標序列缺失、有 gap 或長度與 tlen 不符，無法可靠核對裁切座標。');
      }
      const modelId = `AF-${match[2].toUpperCase()}-F${match[3]}-model_v${match[4]}`;
      const id = `row-${number}`;
      rows.push({id, order: number, query, target, modelId,
        accession: match[2].toUpperCase(), fragment: Number(match[3]), version: Number(match[4]),
        tstart, tend, tlen, qstart, qend, qlen,
        qcov: (Math.abs(qend - qstart) + 1) / qlen, probability,
        species: get('species'), taxid: get('taxid'), targetSequence,
        filename: `${safeQuery(query)}_${modelId}_${tstart}-${tend}_${id}.pdb`,
      });
    } catch (error) {
      warnings.push(`第 ${number} 行已略過：${error.message}`);
    }
  }
  if (!rows.length) throw new Error(`沒有可處理的 AFDB 結果。${warnings[0] || '請確認表頭與目標序列。'}`);
  return {rows, warnings, schema};
}

/** Validate every configurable value; a numeric zero is never replaced by a default. */
export function validateSettings(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('篩選設定格式錯誤。');
  const output = {};
  for (const key of ['minProbability', 'minQcov', 'similarity', 'shorterCoverage', 'lengthRatio']) {
    const number = finiteNumber(input[key] === undefined ? DEFAULT_SETTINGS[key] : input[key], key);
    if (number < 0 || number > 1) throw new Error(`${key} 必須介於 0 與 1。`);
    output[key] = number;
  }
  output.minLength = integer(input.minLength === undefined ? DEFAULT_SETTINGS.minLength : input.minLength, '最短片段長度', 0);
  if (output.minLength > 100000) throw new Error('最短片段長度不可超過 100,000。');
  output.maxHits = integer(input.maxHits === undefined ? DEFAULT_SETTINGS.maxHits : input.maxHits, '最多處理筆數');
  if (output.maxHits > 1000) throw new Error('單次工作最多處理 1,000 筆，請調整篩選門檻。');
  output.dedupMode = input.dedupMode === undefined ? DEFAULT_SETTINGS.dedupMode : input.dedupMode;
  if (!['none', 'exact', 'near'].includes(output.dedupMode)) throw new Error('去冗餘模式必須是 none、exact 或 near。');
  return output;
}

/** Select thresholds, then collapse identical query/model/span requests.
 * maxHits is a limit, never an implicit top-N truncation.
 */
export function selectRows(rows, input = {}) {
  const settings = validateSettings(input);
  const selected = [], rejected = [], duplicateRows = [], warnings = [];
  const seen = new Map();
  for (const row of rows) {
    const reasons = [];
    if (row.probability < settings.minProbability) reasons.push(`probability < ${settings.minProbability}`);
    if (row.qcov < settings.minQcov) reasons.push(`查詢覆蓋率 < ${settings.minQcov}`);
    if (row.tend - row.tstart + 1 < settings.minLength) reasons.push(`片段長度 < ${settings.minLength}`);
    if (reasons.length) { rejected.push({...row, reason: reasons.join('；')}); continue; }
    const key = JSON.stringify([row.query, row.modelId, row.tstart, row.tend]);
    if (seen.has(key)) {
      duplicateRows.push({...row, representativeId: seen.get(key), reason: '相同查詢、AFDB 版本與裁切區間的重複結果'});
      continue;
    }
    seen.set(key, row.id);
    selected.push(row);
  }
  if (selected.length > settings.maxHits) {
    throw new Error(`目前有 ${selected.length.toLocaleString('en-US')} 筆符合條件，超過設定的 ${settings.maxHits.toLocaleString('en-US')} 筆上限。請提高上限（最多 1,000）或調整篩選門檻；系統不會自動截斷結果。`);
  }
  if (!selected.length) warnings.push('沒有結果通過目前的篩選門檻。');
  return {selected, rejected, duplicateRows, warnings};
}

/** Construct a fixed, public coordinate URL; user-provided URLs are never followed. */
export function modelUrl(row) {
  if (!/^[A-Z0-9]+$/.test(row.accession) || !Number.isInteger(row.fragment) || row.fragment < 1
      || !Number.isInteger(row.version) || row.version < 1) throw new Error('AFDB 模型識別碼不合法。');
  return `https://alphafold.ebi.ac.uk/files/AF-${row.accession}-F${row.fragment}-model_v${row.version}.pdb`;
}

function residueKey(line) { return `${line.slice(21, 22)}\u0000${line.slice(22, 26)}\u0000${line.slice(26, 27)}`; }
function residueLabel(line) { return `${line.slice(21, 22).trim() || '_'}:${line.slice(22, 26).trim()}${line.slice(26, 27).trim()}`; }

/** Verify the complete downloaded AFDB sequence before inclusive Cα-order cropping.
 * No missing residues, alternative locations, numbering offsets or chains are guessed.
 * Coordinates and original ATOM lines are retained; header text is newly generated.
 */
export function cropAfdbPdb(pdbText, row) {
  modelUrl(row);
  if (typeof pdbText !== 'string' || !pdbText.length) throw new Error('下載的 PDB 檔案為空白。');
  let lines = pdbText.split(/\r?\n/);
  const models = [], ends = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('MODEL ')) models.push(i);
    if (lines[i].startsWith('ENDMDL')) ends.push(i);
  }
  if (models.length > 1) throw new Error('模型包含多個 MODEL，無法自動選取。');
  if (models.length) {
    if (ends.length !== 1 || ends[0] < models[0]) throw new Error('PDB 的 MODEL／ENDMDL 格式不完整。');
    if (lines.slice(0, models[0]).concat(lines.slice(ends[0] + 1)).some(line => line.startsWith('ATOM  '))) {
      throw new Error('PDB 模型範圍外另有 ATOM 記錄。');
    }
    lines = lines.slice(models[0] + 1, ends[0]);
  } else if (ends.length) throw new Error('PDB 有 ENDMDL 但缺少 MODEL。');
  const atoms = [], ca = [], atomsSeen = new Set(), residues = new Map(), chains = new Set();
  for (const line of lines) {
    if (!line.startsWith('ATOM  ')) continue;
    if (line.length < 66) throw new Error('PDB 含截斷的 ATOM 記錄。');
    if (line[16] !== ' ') throw new Error('PDB 含替代構形（altloc），需先明確選定構形。');
    if (!/^-?\d+$/.test(line.slice(22, 26).trim())) throw new Error('PDB 的殘基編號不合法。');
    for (const [start, end] of [[30, 38], [38, 46], [46, 54], [60, 66]]) {
      finiteNumber(line.slice(start, end), 'PDB 座標或信心分數');
    }
    const key = residueKey(line), name = line.slice(12, 16).trim(), resname = line.slice(17, 20).trim().toUpperCase();
    const atomKey = `${key}\u0000${name}`;
    if (atomsSeen.has(atomKey)) throw new Error('PDB 含重複原子記錄，無法可靠建立殘基索引。');
    atomsSeen.add(atomKey);
    chains.add(line[21]);
    const previous = residues.get(key);
    if (previous && previous !== resname) throw new Error('同一殘基編號具有不同的殘基名稱。');
    residues.set(key, resname);
    atoms.push({line, key});
    if (name === 'CA') ca.push({key, line, aminoAcid: AA3[resname] || 'X', plddt: Number(line.slice(60, 66).trim())});
  }
  if (chains.size !== 1 || !ca.length) throw new Error('PDB 必須包含單一蛋白質鏈及 Cα 原子。');
  const caKeys = new Set(ca.map(record => record.key));
  if (caKeys.size !== ca.length || caKeys.size !== residues.size) throw new Error('每個 ATOM 殘基必須恰有一個 Cα 原子。');
  const sourceSequence = ca.map(record => record.aminoAcid).join('');
  if (ca.length !== row.tlen || sourceSequence !== row.targetSequence) {
    throw new Error(`下載模型的 Cα 序列與 Foldseek 目標不一致（下載 ${ca.length}、結果 ${row.tlen} 個殘基），已停止裁切以避免錯誤映射。`);
  }
  if (!Number.isInteger(row.tstart) || !Number.isInteger(row.tend)
      || row.tstart < 1 || row.tstart > row.tend || row.tend > ca.length) throw new Error('裁切區間超出下載模型的 Cα 索引範圍。');
  const selectedCa = ca.slice(row.tstart - 1, row.tend);
  const selected = new Set(selectedCa.map(record => record.key));
  const retained = atoms.filter(record => selected.has(record.key)).map(record => record.line);
  const sourceModel = `AF-${row.accession}-F${row.fragment}-model_v${row.version}`;
  const header = [`REMARK FOLDCUT ${CORE_VERSION} DERIVED AFDB ALIGNMENT-SPAN CROP`,
    `REMARK SOURCE ${sourceModel}`,
    `REMARK CA_INDEX ${row.tstart}-${row.tend} INCLUSIVE`,
    'REMARK ORIGINAL RESIDUE NUMBERING AND COORDINATES RETAINED',
    'REMARK SOURCE CA SEQUENCE VERIFIED AGAINST UPLOADED FOLDSEEK TARGET',
    'REMARK ALIGNMENT SPAN IS NOT A VALIDATED BIOLOGICAL DOMAIN BOUNDARY'];
  return {
    pdb: [...header, ...retained, 'TER', 'END', ''].join('\n'),
    sequence: selectedCa.map(record => record.aminoAcid).join(''),
    caCount: selectedCa.length, atomCount: retained.length,
    meanPlddt: selectedCa.reduce((sum, record) => sum + record.plddt, 0) / selectedCa.length,
    sourceSequence, startResidue: residueLabel(selectedCa[0].line),
    endResidue: residueLabel(selectedCa.at(-1).line), sequenceVerified: true,
  };
}

/** Matching-block statistics equivalent to Python difflib with autojunk=False.
 * No junk symbols are suppressed; longest-match ties select earliest a, then b.
 */
export function sequenceMetrics(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') throw new Error('序列必須是文字。');
  const la = a.length, lb = b.length;
  let matches = 0;
  if (a === b) matches = la;
  else if (a.includes(b) || b.includes(a)) matches = Math.min(la, lb);
  else if (la && lb) {
    const b2j = new Map();
    for (let j = 0; j < lb; j++) {
      const positions = b2j.get(b[j]);
      if (positions) positions.push(j); else b2j.set(b[j], [j]);
    }
    const queue = [[0, la, 0, lb]], blocks = [];
    while (queue.length) {
      const [alo, ahi, blo, bhi] = queue.pop();
      let besti = alo, bestj = blo, bestsize = 0, j2len = new Map();
      for (let i = alo; i < ahi; i++) {
        const next = new Map();
        for (const j of b2j.get(a[i]) || []) {
          if (j < blo) continue;
          if (j >= bhi) break;
          const size = (j2len.get(j - 1) || 0) + 1;
          next.set(j, size);
          if (size > bestsize) { besti = i - size + 1; bestj = j - size + 1; bestsize = size; }
        }
        j2len = next;
      }
      while (besti > alo && bestj > blo && a[besti - 1] === b[bestj - 1]) { besti--; bestj--; bestsize++; }
      while (besti + bestsize < ahi && bestj + bestsize < bhi && a[besti + bestsize] === b[bestj + bestsize]) bestsize++;
      if (bestsize) {
        blocks.push([besti, bestj, bestsize]);
        if (alo < besti && blo < bestj) queue.push([alo, besti, blo, bestj]);
        if (besti + bestsize < ahi && bestj + bestsize < bhi) queue.push([besti + bestsize, ahi, bestj + bestsize, bhi]);
      }
    }
    // Collapsing adjacent blocks does not change the total matched length.
    matches = blocks.reduce((sum, block) => sum + block[2], 0);
  }
  return {matches, similarity: la + lb ? 2 * matches / (la + lb) : 0,
    shorterCoverage: Math.min(la, lb) ? matches / Math.min(la, lb) : 0,
    lengthRatio: Math.max(la, lb) ? Math.min(la, lb) / Math.max(la, lb) : 0};
}

function taxonomyKey(item) {
  const taxid = String(item.taxid || '').trim();
  if (/^[1-9]\d*$/.test(taxid)) return `taxid:${taxid}`;
  const species = String(item.species || '').trim();
  if (species && !/^(?:unknown|unclassified|unidentified|na|n\/a|none|-)$/i.test(species)) return `species:${species}`;
  return `unknown:${item.id}`;
}

function score(value) { return Number.isFinite(Number(value)) ? Number(value) : -Infinity; }
function compareRepresentatives(a, b) {
  for (const key of ['qcov', 'probability', 'caCount', 'meanPlddt']) {
    const delta = score(b[key]) - score(a[key]);
    if (delta && Number.isFinite(delta)) return delta;
    if (score(a[key]) !== score(b[key])) return score(a[key]) > score(b[key]) ? -1 : 1;
  }
  const aid = String(a.accession || a.modelId || a.id), bid = String(b.accession || b.modelId || b.id);
  if (aid !== bid) return aid < bid ? -1 : 1;
  return Number(a.order || 0) - Number(b.order || 0);
}

/** Generic same-query, same-taxon cropped-sequence redundancy policy.
 * onProgress receives {completed,total,stage}; input order determines pair a/b.
 * The full graph's connected components are used, including transitive links.
 */
export function deduplicate(items, input = {}, onProgress) {
  const settings = validateSettings(input);
  const ids = new Set(), groups = new Map();
  for (const item of items) {
    if (!item.id || ids.has(item.id)) throw new Error('去冗餘輸入含空白或重複的結果 ID。');
    if (typeof item.sequence !== 'string' || !item.sequence.length) throw new Error('去冗餘輸入缺少裁切序列。');
    ids.add(item.id);
    const groupKey = JSON.stringify([item.query || '', taxonomyKey(item)]);
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    groups.get(groupKey).push(item);
  }
  if (settings.dedupMode === 'none') return {retainedIds: items.map(item => item.id), removed: [], edges: [],
    count: {input: items.length, retained: items.length, removed: 0, edges: 0}};
  const parent = new Map(items.map(item => [item.id, item.id]));
  const find = id => {
    let result = id;
    while (parent.get(result) !== result) result = parent.get(result);
    while (parent.get(id) !== id) { const next = parent.get(id); parent.set(id, result); id = next; }
    return result;
  };
  const edges = [];
  const total = [...groups.values()].reduce((sum, group) => sum + group.length * (group.length - 1) / 2, 0);
  let completed = 0;
  onProgress?.({completed, total, stage: 'deduplicate'});
  for (const group of groups.values()) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i], b = group[j];
        const metrics = settings.dedupMode === 'exact' && a.sequence !== b.sequence ? null : sequenceMetrics(a.sequence, b.sequence);
        const connected = metrics && (settings.dedupMode === 'exact' || metrics.similarity >= settings.similarity
          || (metrics.shorterCoverage >= settings.shorterCoverage && metrics.lengthRatio >= settings.lengthRatio));
        if (connected) {
          parent.set(find(b.id), find(a.id));
          edges.push({idA: a.id, idB: b.id, ...metrics});
        }
        completed++;
        if (completed % 100 === 0) onProgress?.({completed, total, stage: 'deduplicate'});
      }
    }
  }
  const components = new Map();
  for (const item of items) {
    const key = find(item.id);
    if (!components.has(key)) components.set(key, []);
    components.get(key).push(item);
  }
  const retained = new Set(), removed = [];
  for (const members of components.values()) {
    const representative = [...members].sort(compareRepresentatives)[0];
    retained.add(representative.id);
    for (const member of members) if (member.id !== representative.id) {
      removed.push({id: member.id, representativeId: representative.id,
        reason: settings.dedupMode === 'exact' ? '同查詢與同物種之完全相同裁切序列'
          : '同查詢與同物種之近似裁切序列連通分量（網站分數優先代表）'});
    }
  }
  onProgress?.({completed: total, total, stage: 'deduplicate'});
  return {retainedIds: items.filter(item => retained.has(item.id)).map(item => item.id), removed, edges,
    count: {input: items.length, retained: retained.size, removed: removed.length, edges: edges.length}};
}
