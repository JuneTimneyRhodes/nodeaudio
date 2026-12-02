// Regressions from the whole-PR review: each test pins one fixed bug.
import test from 'node:test';
import assert from 'node:assert/strict';
import { flatten, computeVoices } from '../js/engine.js';
import { defaultParams } from '../js/nodes.js';
import { emptyProject, linkModules, migrate, serialize, FORMAT, normalizeGraph } from '../js/project.js';
import { packModule, markSynced, libStatus } from '../js/library.js';

const N = (id, type, params = {}, extra = {}) => ({ id, type, x: 0, y: 0, params: { ...defaultParams(type), ...params }, ...extra });
const L = (a, ap, b, bp, extra = {}) => ({ id: 'l' + a + b + ap + bp, from: { node: a, port: ap }, to: { node: b, port: bp }, ...extra });

test('unsafe socket/knob keys, socket types and node ids from files are refused or renamed', () => {
  const g = normalizeGraph({
    nodes: [{ id: 'x"><img src=x>', type: 'filter', params: {} }],
    links: [],
    inputs: [{ key: 'i"><b>', type: 'audio', label: 'In' }, { key: 'ok', type: 'evil"', label: 'x' }, { key: 'fine', type: 'audio', label: 'In' }],
    macros: [{ key: 'k"><img onerror=1>', label: 'K' }, { key: 'k2', label: 'K2', def: 7 }],
  });
  assert.match(g.nodes[0].id, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(g.inputs.map((s) => s.key), ['fine']);
  assert.deepEqual(g.macros.map((m) => [m.key, m.def]), [['k2', 1]]);
});

test('modulation into a knob socket stays polyphonic', () => {
  const data = { nodes: [N('gi', 'group_in'), N('gc', 'group_ctl'), N('f', 'filter'), N('go', 'group_out')], links: [L('gi', 'i0', 'f', 'in'), L('f', 'out', 'go', 'o0'), L('gc', 'k', 'f', 'p:cutoff', { range: { min: 100, max: 5000 } })], inputs: [{ key: 'i0', type: 'audio', label: 'In' }], outputs: [{ key: 'o0', type: 'audio', label: 'Out' }], macros: [{ key: 'k', label: 'K', def: 0.5 }] };
  const p = { nodes: [N('s', 'stepseq'), N('o', 'osc', { voices: 4 }), N('e', 'adsr'), N('g', 'group', {}, { data }), N('out', 'output')], links: [L('s', 'notes', 'o', 'notes'), L('s', 'notes', 'e', 'notes'), L('o', 'out', 'e', 'in'), L('e', 'out', 'g', 'i0'), L('e', 'cv', 'g', 'm:k'), L('g', 'o0', 'out', 'in')] };
  const f = flatten(p), v = computeVoices(f);
  const scale = f.nodes.find((n) => n.type === 'macro_scale');
  assert.equal(v.get(scale.id), 4);
});

test('cues in two copies of a module that share a name stay distinct', () => {
  const p = emptyProject();
  p.modules.m = { id: 'm', name: 'Laser', rev: 1, graph: { nodes: [N('c', 'gs_out', { name: 'shot' })], links: [], inputs: [], outputs: [], macros: [] } };
  p.nodes = [N('a', 'group', { name: 'Laser' }, { module: 'm' }), N('b', 'group', { name: 'Laser' }, { module: 'm' })];
  linkModules(p);
  assert.deepEqual(flatten(p).nodes.filter((n) => n.type === 'gs_out').map((n) => n.params.name).sort(), ['Laser_shot', 'Laser_shot_2']);
});

test('a module saved to the library still reads "same" after a save/reload round trip', () => {
  const p = emptyProject();
  p.modules.m = { id: 'm', name: 'M', rev: 1, graph: { nodes: [N('gi', 'group_in'), N('f', 'filter'), N('go', 'group_out')], links: [], inputs: [], outputs: [] } }; // no macros key
  p.nodes = [N('a', 'group', {}, { module: 'm' })];
  linkModules(p);
  const e = packModule(p, 'm');
  markSynced(p, 'm', e);
  const q = migrate({ ...JSON.parse(serialize(p)), format: FORMAT });
  assert.equal(libStatus(q, q.modules.m, e), 'same');
});
