// Optional local validation against a research archive; no research data is bundled.
// FOLDCUT_RESEARCH_ROOT points to a folder containing publication_20261204/.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {DEFAULT_SETTINGS,parseFoldseek,selectRows,cropAfdbPdb,deduplicate} from '../lib/afdb-core.mjs';
const workspace=process.env.FOLDCUT_RESEARCH_ROOT || '';
const archive=resolve(workspace,'publication_20261204/archive');
function tsv(file) {
 const [header,...lines]=readFileSync(file,'utf8').trimEnd().split('\n');
 return lines.map(line=>Object.fromEntries(header.split('\t').map((name,i)=>[name,line.split('\t')[i]])));
}
function item(id,sequence,overrides={}) {
 return {id,query:'query_A',accession:id,taxid:'9606',species:'Homo sapiens',qcov:.9,probability:.99,caCount:sequence.length,meanPlddt:90,sequence,order:0,...overrides};
}
const baseRow={query:'validation',modelId:'AF-P12345-F1-model_v6',accession:'P12345',fragment:1,version:6,tstart:1,tend:1};
test('archived website export: 1,000 parse and 732 original threshold selections', {skip: !workspace || !existsSync(resolve(archive, '00_raw/alis_afdb50.m8'))}, () => {
  const result = parseFoldseek(readFileSync(resolve(archive, '00_raw/alis_afdb50.m8'), 'utf8'));
  assert.equal(result.rows.length, 1000); assert.equal(result.warnings.length, 0);
  assert.equal(selectRows(result.rows, DEFAULT_SETTINGS).selected.length, 732);
});

test('archived 682 sequences: same 41 edges and component count as historical graph, with generic representative policy', {skip: !workspace || !existsSync(resolve(workspace, 'publication_20261204/data/deduplication_input_682.tsv'))}, () => {
  const rows = tsv(resolve(workspace, 'publication_20261204/data/deduplication_input_682.tsv'));
  const items = rows.map((row, order) => item(row.UniProt_ID, row.CA_sequence, {order,
    taxid: '', species: row.Species_name,
    qcov: Number(row.Post_crop_CdPARP_query_coverage), probability: Number(row.Post_crop_CdPARP_probability),
    caCount: Number(row.Cropped_CA_count), meanPlddt: Number(row.Cropped_mean_pLDDT_CA)}));
  const result = deduplicate(items);
  const expected = tsv(resolve(archive, '01_metadata/AFDB_682_cropped_same_species_strict_neardup_pairwise_audit.tsv'));
  assert.equal(result.count.edges, 41); assert.equal(result.count.retained, 644); assert.equal(result.count.removed, 38);
  assert.deepEqual(new Set(result.edges.map(edge => `${edge.idA}|${edge.idB}`)), new Set(expected.map(row => `${row.UniProt_ID_A}|${row.UniProt_ID_B}`)));
});

test('all 638 archived AFDB crops reproduce exact ATOM records from source structures', {skip: !workspace || !existsSync(resolve(archive, '01_metadata/AFDB_638_foldseek_coverage_cropped_for_foldtree_manifest.tsv'))}, t => {
  const rows = tsv(resolve(archive, '01_metadata/AFDB_638_foldseek_coverage_cropped_for_foldtree_manifest.tsv'));
  if (!rows.every(row => existsSync(row.Source_AFDB_file) && existsSync(row.Cropped_AFDB_file))) { t.skip('Archived coordinate files are not part of this Site repository.'); return; }
  let atoms = 0, cas = 0;
  for (const row of rows) {
    const source = readFileSync(row.Source_AFDB_file, 'utf8');
    const names = Object.fromEntries('ALA ARG ASN ASP CYS GLN GLU GLY HIS ILE LEU LYS MET PHE PRO SER THR TRP TYR VAL MSE UNK'.split(' ').map((name, i) => [name, 'ARNDCQEGHILKMFPSTWYVMX'[i]]));
    const sequence = source.split('\n').filter(line => line.startsWith('ATOM  ') && line.slice(12, 16).trim() === 'CA').map(line => names[line.slice(17, 20).trim()] || 'X').join('');
    const result = cropAfdbPdb(source, {...baseRow, accession: row.UniProt_ID, tlen: sequence.length,
      targetSequence: sequence, tstart: Number(row.Candidate_crop_start_CA_index), tend: Number(row.Candidate_crop_end_CA_index)});
    const expected = readFileSync(row.Cropped_AFDB_file, 'utf8').split(/\r?\n/).filter(line => line.startsWith('ATOM  '));
    assert.deepEqual(result.pdb.split('\n').filter(line => line.startsWith('ATOM  ')), expected, row.UniProt_ID);
    atoms += result.atomCount; cas += result.caCount;
  }
  assert.equal(rows.length, 638); assert.equal(atoms, 1686829); assert.equal(cas, 212574);
});
