import test from 'node:test';
import assert from 'node:assert/strict';
import { flatten } from '../js/engine.js';
import { defaultParams } from '../js/nodes.js';
import { migrate, linkModules, moduleContains, moduleDeps, instancesOf, copyGraph, History, serialize, emptyProject, FORMAT } from '../js/project.js';

const N = (id, type, params = {}, extra = {}) => ({ id, type, x: 0, y: 0, params: { ...defaultParams(type), ...params }, ...extra });
const L = (a, ap, b, bp, extra = {}) => ({ id: a + b + ap + bp, from: { node: a, port: ap }, to: { node: b, port: bp }, ...extra });

/** A project with one "Tone" module (filter, cutoff on a knob) used twice. */
function twoInstances() {
  const p = emptyProject();
  p.modules.m1 = {
    id: 'm1', name: 'Tone', rev: 1,
    graph: {
      nodes: [N('gi', 'group_in'), N('gc', 'group_ctl'), N('f', 'filter'), N('go', 'group_out')],
      links: [L('gi', 'i0', 'f', 'in'), L('f', 'out', 'go', 'o0'), L('gc', 'tone', 'f', 'p:cutoff', { range: { min: 100, max: 10000 } })],
      inputs: [{ key: 'i0', type: 'audio', label: 'In' }], outputs: [{ key: 'o0', type: 'audio', label: 'Out' }],
      macros: [{ key: 'tone', label: 'Tone', def: 0.5 }],
    },
  };
  p.nodes = [N('o', 'osc'), N('a', 'group', { name: 'A' }, { module: 'm1', values: { tone: 0 } }), N('b', 'group', { name: 'B' }, { module: 'm1', values: { tone: 1 } }), N('out', 'output')];
  p.links = [L('o', 'out', 'a', 'i0'), L('a', 'o0', 'b', 'i0'), L('b', 'o0', 'out', 'in')];
  linkModules(p);
  return p;
}

test('instances read the shared graph through data, and JSON never copies it', () => {
  const p = twoInstances();
  assert.equal(p.nodes[1].data, p.modules.m1.graph);
  assert.equal(p.nodes[2].data, p.modules.m1.graph);
  const j = JSON.parse(serialize(p));
  assert.equal(j.nodes[1].data, undefined);
  assert.equal(j.nodes[1].module, 'm1');
});

test('flatten expands each instance with its own knob values; plain params are shared', () => {
  const p = twoInstances();
  const f = flatten(p);
  const fa = f.nodes.find((n) => n.id === 'a/f'), fb = f.nodes.find((n) => n.id === 'b/f');
  assert.equal(fa.params.cutoff, 100);
  assert.equal(fb.params.cutoff, 10000);
  assert.equal(fa.srcParams, fb.srcParams, 'both come from the one definition node');
  assert.deepEqual(f.links.map((l) => `${l.from.node}>${l.to.node}`).sort(), ['a/f>b/f', 'b/f>out', 'o>a/f']);
});

test('a module containing itself is never expanded (no infinite recursion)', () => {
  const p = twoInstances();
  p.modules.m1.graph.nodes.push(N('self', 'group', {}, { module: 'm1' }));
  linkModules(p);
  assert.ok(moduleContains(p, 'm1', 'm1'));
  const f = flatten(p);
  assert.ok(!f.nodes.some((n) => n.id.includes('self/')));
});

test('module deps follow nested modules; instancesOf finds every use', () => {
  const p = twoInstances();
  p.modules.m2 = { id: 'm2', name: 'Outer', rev: 1, graph: { nodes: [N('x', 'group', {}, { module: 'm1' })], links: [], inputs: [], outputs: [], macros: [] } };
  p.nodes.push(N('c', 'group', {}, { module: 'm2' }));
  linkModules(p);
  assert.deepEqual(moduleDeps(p, [p.nodes.at(-1)]).sort(), ['m1', 'm2']);
  assert.equal(instancesOf(p, 'm1').length, 3);
  assert.ok(moduleContains(p, 'm2', 'm1'));
  assert.ok(!moduleContains(p, 'm1', 'm2'));
});

test('undo restores and relinks instances', () => {
  const p = twoInstances();
  const h = new History();
  h.reset(p);
  p.modules.m1.graph.macros[0].label = 'Bright';
  h.push(p);
  assert.ok(h.undo(p));
  assert.equal(p.nodes[1].data.macros[0].label, 'Tone');
  assert.equal(p.nodes[1].data, p.modules.m1.graph);
});

test('migrate keeps modules, links instances, and turns orphans into plain groups', () => {
  const j = JSON.parse(serialize(twoInstances()));
  j.nodes.push({ id: 'z', type: 'group', x: 0, y: 0, params: { name: 'Lost' }, module: 'nope' });
  const p = migrate({ ...j, format: FORMAT });
  assert.equal(p.nodes[1].data, p.modules.m1.graph);
  const z = p.nodes.find((n) => n.id === 'z');
  assert.equal(z.module, undefined);
  assert.deepEqual(z.data.nodes, []);
});

test('copyGraph makes an independent copy with relinked instances', () => {
  const p = twoInstances();
  p.modules.m2 = { id: 'm2', name: 'Outer', rev: 1, graph: { nodes: [N('x', 'group', {}, { module: 'm1' })], links: [], inputs: [], outputs: [], macros: [] } };
  linkModules(p);
  const c = copyGraph(p, p.modules.m2.graph);
  assert.notEqual(c, p.modules.m2.graph);
  assert.equal(c.nodes[0].data, p.modules.m1.graph);
});

test('a cue inside module copies exports once per copy, named after the copy', () => {
  const p = twoInstances();
  p.modules.m1.graph.nodes.push(N('cue', 'output', { name: 'hit' }));
  linkModules(p);
  const names = flatten(p).nodes.filter((n) => n.type === 'output' && n.id !== 'out').map((n) => n.params.name).sort();
  assert.deepEqual(names, ['A_hit', 'B_hit']);
  assert.equal(p.modules.m1.graph.nodes.at(-1).params.name, 'hit', 'the module keeps its own name');
});

test('module ids from files cannot reach Object.prototype', () => {
  const j = JSON.parse(serialize(twoInstances()));
  j.nodes.push({ id: 'evil', type: 'group', x: 0, y: 0, params: { name: 'x' }, module: 'constructor' });
  j.modules = { ...j.modules, toString: { id: 'toString', graph: { nodes: [] } } };
  const p = migrate({ ...j, format: FORMAT });
  assert.ok(!Object.prototype.hasOwnProperty.call(p.modules, 'toString'));
  const evil = p.nodes.find((n) => n.id === 'evil');
  assert.equal(evil.module, undefined);
  assert.ok(Array.isArray(evil.data.nodes));
  flatten(p);
});
