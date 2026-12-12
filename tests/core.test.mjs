import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DEFAULT_SETTINGS, parseFoldseek, validateSettings, selectRows, modelUrl,
  cropAfdbPdb, sequenceMetrics, deduplicate} from '../lib/afdb-core.mjs';

const here = dirname(fileURLToPath(import.meta.url));
function webRow(overrides = {}) {
  const fields = ['job_A', 'AF-P12345-F1-model_v6 protein', '20', '4', '0', '0',
    '1', '4', '1', '4', '1', '1e-20', '100', '4', '4', 'ARND', 'ARND',
    '1,2,3', 'ARND', '9606', 'Homo sapiens'];
  for (const [index, value] of Object.entries(overrides)) fields[Number(index)] = String(value);
  return fields.join('\t');
}
function atom(serial, name, resname, number, insertion = '', overrides = {}) {
  const result = Array(80).fill(' ');
  const set = (start, value) => { for (let i = 0; i < value.length; i++) result[start + i] = value[i]; };
  set(0, 'ATOM  '); set(6, String(serial).padStart(5)); set(12, ` ${name.padEnd(3)}`);
  set(17, resname); set(21, 'A'); set(22, String(number).padStart(4)); set(26, insertion);
  set(30, (serial + .125).toFixed(3).padStart(8)); set(38, '   2.250'); set(46, '   3.500');
  set(54, '  1.00'); set(60, (80 + serial / 10).toFixed(2).padStart(6)); set(76, name === 'N' ? ' N' : ' C');
  for (const [index, value] of Object.entries(overrides)) set(Number(index), String(value));
  return result.join('');
}
const sourceAtoms = [['ALA', 10, ''], ['ARG', 12, ''], ['ASN', 12, 'A'], ['ASP', 50, '']]
  .flatMap(([resname, number, insertion], i) => [atom(i * 2 + 1, 'N', resname, number, insertion), atom(i * 2 + 2, 'CA', resname, number, insertion)]);
const sourcePdb = sourceAtoms.join('\n') + '\nTER\nEND\n';
const baseRow = parseFoldseek(webRow()).rows[0];

test('shared public/core copies stay byte-identical', () => {
  assert.equal(readFileSync(resolve(here, '../lib/afdb-core.mjs'), 'utf8'),
    readFileSync(resolve(here, '../public/afdb-core.mjs'), 'utf8'));
});

test('21-column website schema preserves all crop provenance and physical row IDs', () => {
  const {rows, warnings, schema} = parseFoldseek(`\uFEFF# Foldseek export\n${webRow()}\n${webRow({1: '4pjt-assembly3.cif.gz_C title'})}\n${webRow({1: 'AF-P54321-F2-model_v4 title', 8: 2, 9: 3})}\n`);
  assert.equal(schema, 'foldseek-web-21'); assert.equal(rows.length, 2); assert.equal(warnings.length, 1);
  assert.equal(rows[0].id, 'row-2'); assert.equal(rows[0].qcov, 1); assert.equal(rows[0].targetSequence, 'ARND');
  assert.equal(rows[1].fragment, 2); assert.equal(rows[1].version, 4); assert.equal(rows[1].tstart, 2);
  assert.match(modelUrl(rows[1]), /AF-P54321-F2-model_v4\.pdb$/);
  assert.match(rows[0].filename, /^[A-Za-z0-9_.-]+\.pdb$/);
});

test('named TSV supports aliases, order-independent fields, and validated complete sequences', () => {
  const text = 'target_sequence\ttarget\tquery_name\tprob\tqstart\tqend\tqlen\ttstart\ttend\ttlen\ttaxname\n' +
    'ARND\tAF-P12345-F1-model_v6.pdb\tinput chain\t.95\t1\t4\t4\t2\t3\t4\tHomo sapiens';
  const parsed = parseFoldseek(text);
  assert.equal(parsed.schema, 'header-tsv'); assert.equal(parsed.rows[0].targetSequence, 'ARND');
  assert.equal(parsed.rows[0].tend, 3); assert.equal(parsed.rows[0].taxid, '');
  assert.throws(() => parseFoldseek('query\ttarget\tprob\nq\tAF-P12345-F1-model_v6\t1'), /缺少必要欄位/);
  assert.throws(() => parseFoldseek(Array(12).fill('q').join('\t')), /12 欄/);
  assert.throws(() => parseFoldseek(webRow({18: 'AR-D'})), /完整目標序列/);
  assert.throws(() => parseFoldseek(webRow({10: 'NaN'})), /有效數值/);
  assert.throws(() => parseFoldseek(webRow({9: '5'})), /目標比對區間/);
  assert.throws(() => parseFoldseek(webRow({1: 'AF-P12345-F1-model protein'})), /fragment/);
});

test('zero thresholds work; invalid or non-finite settings cannot silently become defaults', () => {
  const settings = validateSettings({minProbability: 0, minQcov: '0', minLength: 0, similarity: 0, shorterCoverage: 0, lengthRatio: 0});
  assert.equal(settings.minProbability, 0); assert.equal(settings.minQcov, 0); assert.equal(settings.minLength, 0);
  assert.equal(settings.maxHits, DEFAULT_SETTINGS.maxHits);
  for (const value of [NaN, Infinity, '', true, null, '-1', '1.1']) assert.throws(() => validateSettings({minQcov: value}));
  assert.throws(() => validateSettings({maxHits: 1001}), /1,000/);
  assert.throws(() => validateSettings({maxHits: 0}), /整數/);
  assert.throws(() => validateSettings({dedupMode: 'identity'}), /去冗餘模式/);
});

test('selection preserves interval semantics, exact-source audit, and explicit max-hit failure', () => {
  const rows = parseFoldseek([webRow(), webRow(), webRow({1: 'AF-P54321-F1-model_v6 protein', 10: '.5'}), webRow({1: 'AF-P11111-F1-model_v6 protein', 8: 2, 9: 3})].join('\n')).rows;
  const selected = selectRows(rows, {minLength: 3});
  assert.equal(selected.selected.length, 1); assert.equal(selected.duplicateRows.length, 1); assert.equal(selected.rejected.length, 2);
  assert.equal(selected.duplicateRows[0].representativeId, rows[0].id);
  assert.throws(() => selectRows(rows, {minLength: 0, maxHits: 1}), /不會自動截斷/);
});

test('inclusive CA-index crop retains all original ATOMs across numbering gaps and insertion codes', () => {
  const result = cropAfdbPdb(sourcePdb, {...baseRow, tstart: 2, tend: 3});
  assert.equal(result.sequence, 'RN'); assert.equal(result.caCount, 2); assert.equal(result.atomCount, 4);
  assert.equal(result.startResidue, 'A:12'); assert.equal(result.endResidue, 'A:12A');
  assert.deepEqual(result.pdb.split('\n').filter(line => line.startsWith('ATOM  ')), sourceAtoms.slice(2, 6));
  assert.equal(result.meanPlddt, 80.5);
  assert.ok(result.pdb.split('\n').filter(line => line.startsWith('REMARK')).every(line => line.length <= 80));
  const one = cropAfdbPdb(sourcePdb, {...baseRow, tstart: 4, tend: 4});
  assert.equal(one.sequence, 'D'); assert.equal(one.caCount, 1);
});

test('source sequence, chain, model and atom ambiguity are rejected before cropping', () => {
  assert.throws(() => cropAfdbPdb(sourcePdb, {...baseRow, targetSequence: 'ARNE'}), /序列與 Foldseek 目標不一致/);
  assert.throws(() => cropAfdbPdb(sourcePdb, {...baseRow, tlen: 5}), /序列與 Foldseek 目標不一致/);
  assert.throws(() => cropAfdbPdb(sourcePdb, {...baseRow, tstart: 0}), /索引範圍/);
  assert.throws(() => cropAfdbPdb(sourcePdb + sourceAtoms[0] + '\n', baseRow), /重複原子/);
  assert.throws(() => cropAfdbPdb(sourceAtoms.map((line, i) => i === 0 ? line.slice(0, 16) + 'A' + line.slice(17) : line).join('\n'), baseRow), /altloc/);
  assert.throws(() => cropAfdbPdb(sourceAtoms.map((line, i) => i > 3 ? line.slice(0, 21) + 'B' + line.slice(22) : line).join('\n'), baseRow), /單一蛋白質鏈/);
  assert.throws(() => cropAfdbPdb(`MODEL        1\n${sourcePdb}ENDMDL\nMODEL        2\n${sourcePdb}ENDMDL`, baseRow), /多個 MODEL/);
  assert.throws(() => cropAfdbPdb(sourceAtoms.filter((_, i) => i !== 1).join('\n'), baseRow), /恰有一個 Cα/);
  assert.throws(() => modelUrl({...baseRow, accession: 'P12345/../../anything'}), /識別碼不合法/);
});

test('matching blocks agree with 64 frozen Python SequenceMatcher golden cases, including order-sensitive ties', () => {
  const golden = JSON.parse(readFileSync(resolve(here, 'fixtures/sequence-matcher-golden.json'), 'utf8'));
  for (const {a, b, metrics} of golden.cases) {
    const observed = sequenceMetrics(a, b);
    for (const key of Object.keys(metrics)) assert.ok(Math.abs(observed[key] - metrics[key]) < 1e-12, `${key}: ${a.slice(0, 20)} / ${b.slice(0, 20)}`);
  }
  assert.notEqual(sequenceMetrics('tide', 'diet').similarity, sequenceMetrics('diet', 'tide').similarity);
});

function item(id, sequence, overrides = {}) {
  return {id, query: 'query_A', accession: id, taxid: '9606', species: 'Homo sapiens',
    qcov: .9, probability: .99, caCount: sequence.length, meanPlddt: 90, sequence, order: 0, ...overrides};
}

test('near duplicates form transitive components with website-score representative priority', () => {
  const input = [item('A', 'AAAABBBB'), item('B', 'AAAACCCC'), item('C', 'DDDDCCCC', {qcov: .99})];
  const progress = [];
  const result = deduplicate(input, {similarity: .5, shorterCoverage: 1, lengthRatio: 1}, p => progress.push(p));
  assert.deepEqual(result.retainedIds, ['C']); assert.equal(result.edges.length, 2); assert.equal(result.removed.length, 2);
  assert.ok(result.removed.every(row => row.representativeId === 'C'));
  assert.deepEqual(progress.at(-1), {completed: 3, total: 3, stage: 'deduplicate'});
});

test('dedup never crosses queries/taxa, and unknown species are not merged', () => {
  const inputs = [item('A', 'AAAA'), item('B', 'AAAA', {query: 'query_B'}), item('C', 'AAAA', {taxid: '10090'}),
    item('D', 'AAAA', {taxid: '', species: 'unknown'}), item('E', 'AAAA', {taxid: '', species: 'unknown'})];
  assert.equal(deduplicate(inputs).count.retained, 5);
  const exact = deduplicate([item('A', 'AAAA', {qcov: .8}), item('B', 'AAAA'), item('C', 'AAAB')], {dedupMode: 'exact'});
  assert.deepEqual(exact.retainedIds, ['B', 'C']); assert.equal(exact.removed[0].id, 'A');
  assert.equal(deduplicate([item('A', 'AAAA'), item('B', 'AAAA')], {dedupMode: 'none'}).count.retained, 2);
  assert.throws(() => deduplicate([item('A', 'AAAA'), item('A', 'BBBB')]), /重複/);
});

