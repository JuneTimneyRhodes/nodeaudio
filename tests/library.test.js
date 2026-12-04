import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultParams } from '../js/nodes.js';
import { emptyProject, linkModules, instancesOf } from '../js/project.js';
import { packModule, addFromLibrary, updateFromLibrary, libStatus, mergeEntries, samplesUsed, markSynced } from '../js/library.js';

const N = (id, type, params = {}, extra = {}) => ({ id, type, x: 0, y: 0, params: { ...defaultParams(type), ...params }, ...extra });
const L = (a, ap, b, bp) => ({ id: a + b + ap + bp, from: { node: a, port: ap }, to: { node: b, port: bp } });
const graph = (nodes, links = [], extra = {}) => ({ nodes, links, inputs: [], outputs: [], macros: [], ...extra });

/** Project A: module "Guitar" (a sampler + a nested "Body" module), one instance. */
function source() {
  const p = emptyProject();
  p.samples = [{ id: 's1', name: 'pluck.wav', mime: 'audio/wav', data: 'AAAA' }, { id: 's2', name: 'unused.wav', mime: 'audio/wav', data: 'BBBB' }];
  p.modules.body = { id: 'body', name: 'Body', rev: 1, graph: graph([N('f', 'filter')]) };
  p.modules.gtr = { id: 'gtr', name: 'Guitar', rev: 1, graph: graph([N('gi', 'group_in'), N('smp', 'sampler', { sample: 's1' }), N('b', 'group', {}, { module: 'body' }), N('go', 'group_out')], [], { outputs: [{ key: 'o0', type: 'audio', label: 'Out' }] }) };
  p.nodes = [N('g', 'group', { name: 'Guitar' }, { module: 'gtr' })];
  linkModules(p);
  return p;
}

test('a packed module carries its nested modules and only the samples it plays', () => {
  const p = source();
  const e = packModule(p, 'gtr');
  assert.deepEqual(Object.keys(e.modules).sort(), ['body', 'gtr']);
  assert.deepEqual(e.samples.map((s) => s.id), ['s1']);
  assert.equal(e.rev, 1);
  assert.equal(e.modules.gtr.libId, e.libId);
  assert.deepEqual([...samplesUsed([p.modules.gtr.graph])], ['s1']);
});

test('adding to another project copies modules and samples, then reuses them', () => {
  const e = packModule(source(), 'gtr');
  const q = emptyProject();
  const r = addFromLibrary(q, e);
  assert.equal(r.existing, false);
  assert.deepEqual(Object.keys(q.modules).sort(), ['body', 'gtr']);
  assert.deepEqual(q.samples.map((s) => s.id), ['s1']);
  assert.deepEqual(r.samples.map((s) => s.id), ['s1']);
  const again = addFromLibrary(q, e);
  assert.equal(again.existing, true);
  assert.equal(q.samples.length, 1);
});

test('a clashing module id gets a fresh id and nested instances follow it', () => {
  const e = packModule(source(), 'gtr');
  const q = emptyProject();
  q.modules.body = { id: 'body', name: 'Something else', rev: 1, graph: graph([N('d', 'delay')]) };
  addFromLibrary(q, e);
  const nested = q.modules.gtr.graph.nodes.find((n) => n.type === 'group');
  assert.notEqual(nested.module, 'body');
  assert.equal(q.modules[nested.module].name, 'Body');
  assert.equal(q.modules.body.name, 'Something else');
});

test('status and update: newer library version replaces contents, drops dead wires and knobs', () => {
  const a = source();
  const e1 = packModule(a, 'gtr');
  markSynced(a, 'gtr', e1);
  const q = emptyProject();
  const { id } = addFromLibrary(q, e1);
  q.nodes = [N('x', 'group', {}, { module: id, values: { gone: 0.3 } }), N('out', 'output')];
  q.links = [L('x', 'o0', 'out', 'in')];
  linkModules(q);
  assert.equal(libStatus(q, q.modules[id], e1), 'same');
  q.modules[id].graph.nodes[0].x = 50;
  assert.equal(libStatus(q, q.modules[id], e1), 'edited');
  q.modules[id].graph.nodes[0].x = 0;
  // the library moves on: output renamed to a new key, sampler removed
  a.modules.gtr.graph.outputs = [{ key: 'o9', type: 'audio', label: 'Out' }];
  a.modules.gtr.graph.nodes = a.modules.gtr.graph.nodes.filter((n) => n.type !== 'sampler');
  const e2 = packModule(a, 'gtr', e1);
  assert.equal(e2.rev, 2);
  assert.equal(libStatus(q, q.modules[id], e2), 'newer');
  q.modules[id].graph.nodes.push(N('extra', 'gain'));
  assert.equal(libStatus(q, q.modules[id], e2), 'diverged');
  updateFromLibrary(q, id, e2);
  assert.equal(libStatus(q, q.modules[id], e2), 'same');
  assert.equal(q.links.length, 0, 'wire to the vanished output is gone');
  assert.deepEqual(q.nodes[0].values, {});
  assert.equal(instancesOf(q, id)[0].node.data, q.modules[id].graph);
});

test('merging imports keeps the higher revision per module', () => {
  const e1 = packModule(source(), 'gtr');
  const e2 = { ...e1, rev: 5 };
  assert.equal(mergeEntries([], [{ ...e1, rev: '<img src=x onerror=alert(1)>' }]).list[0].rev, 1, 'rev is coerced to a number');
  let { list, changed } = mergeEntries([e1], [e2, { junk: true }]);
  assert.equal(changed, 1);
  assert.equal(list[0].rev, 5);
  ({ list, changed } = mergeEntries(list, [e1]));
  assert.equal(changed, 0);
});

test('a module that uses a renamed module is renamed too', () => {
  const e = packModule(source(), 'gtr');
  const q = emptyProject();
  // q has Guitar identical to the entry, but a different Body: Guitar must not be reused
  q.modules.body = { id: 'body', name: 'Other body', rev: 1, graph: graph([N('d', 'delay')]) };
  q.modules.gtr = JSON.parse(JSON.stringify(e.modules.gtr));
  const { id } = addFromLibrary(q, { ...e, libId: 'fresh' });
  assert.notEqual(id, 'gtr');
  const nested = q.modules[id].graph.nodes.find((n) => n.type === 'group');
  assert.equal(q.modules[nested.module].name, 'Body');
});

test('an update that would put a module inside itself is refused and changes nothing', () => {
  const a = emptyProject();
  a.modules.A = { id: 'A', name: 'A', rev: 1, graph: graph([N('f', 'filter')]) };
  const e1 = packModule(a, 'A');
  const q = emptyProject();
  const { id } = addFromLibrary(q, e1);
  q.modules.B = { id: 'B', name: 'B', rev: 1, graph: graph([N('x', 'group', {}, { module: id })]) };
  linkModules(q);
  // the library's A now contains a B (same contents as q's B)
  a.modules.B = JSON.parse(JSON.stringify(q.modules.B));
  a.modules.A.graph.nodes.push(N('b', 'group', {}, { module: 'B' }));
  linkModules(a);
  const e2 = packModule(a, 'A', e1);
  const before = JSON.stringify(q.modules);
  assert.throws(() => updateFromLibrary(q, id, e2), /contains it/);
  assert.equal(JSON.stringify(q.modules), before);
});

test('saving again after the entry was deleted never lowers the revision', () => {
  const p = source();
  p.modules.gtr.libRev = 5;
  assert.equal(packModule(p, 'gtr', null).rev, 6);
});

test('a sample id the project uses for other audio gets a fresh id', () => {
  const e = packModule(source(), 'gtr');
  const q = emptyProject();
  q.samples = [{ id: 's1', name: 'mine.wav', mime: 'audio/wav', data: 'ZZZZ' }];
  addFromLibrary(q, e);
  const smp = q.modules.gtr.graph.nodes.find((n) => n.type === 'sampler');
  assert.notEqual(smp.params.sample, 's1');
  assert.equal(q.samples.find((s) => s.id === smp.params.sample).data, 'AAAA');
  assert.equal(q.samples.find((s) => s.id === 's1').data, 'ZZZZ');
});

test('editing a nested module shows the outer one as edited', () => {
  const p = source();
  const e = packModule(p, 'gtr');
  markSynced(p, 'gtr', e);
  assert.equal(libStatus(p, p.modules.gtr, e), 'same');
  p.modules.body.graph.nodes[0].params.cutoff = 300;
  assert.equal(libStatus(p, p.modules.gtr, e), 'edited');
});

test('imported entries are validated: junk dropped, graphs normalized, unsafe ids refused', () => {
  const good = packModule(source(), 'gtr');
  const { list } = mergeEntries([], [
    { libId: 'x', root: '__proto__', modules: { __proto__: {} } },
    { libId: 'y', root: 'r', modules: { r: { graph: { nodes: [{ id: 'q', type: 'bogus', params: {} }, { id: 'f', type: 'filter' }] } } } },
    good,
  ]);
  assert.deepEqual(list.map((e) => e.libId), ['y', good.libId]);
  const g = list[0].modules.r.graph;
  assert.deepEqual(g.nodes.map((n) => n.type), ['filter']);
  assert.ok(Array.isArray(g.inputs) && Array.isArray(g.links));
});
