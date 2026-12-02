import test from 'node:test';
import assert from 'node:assert/strict';
import { flatten, knobValues } from '../js/engine.js';
import { TYPES, defaultParams, knobValue, inputsOf, outputsOf, compatible } from '../js/nodes.js';

const N = (id, type, params = {}, data) => ({ id, type, x: 0, y: 0, params: { ...defaultParams(type), ...params }, ...(data ? { data } : {}) });
const L = (a, ap, b, bp, extra = {}) => ({ id: a + b + ap + bp, from: { node: a, port: ap }, to: { node: b, port: bp }, ...extra });
const spec = (type, key) => TYPES[type].params.find((p) => p.key === key);

/** A group holding a filter and an envelope; a Tone knob drives cutoff (modulatable) and attack (a plain number). */
function toneGroup(values) {
  const data = {
    nodes: [N('gi', 'group_in'), N('gc', 'group_ctl'), N('f', 'filter', { cutoff: 1000 }), N('e', 'adsr'), N('go', 'group_out')],
    links: [L('gi', 'i0', 'f', 'in'), L('f', 'out', 'go', 'o0'), L('gc', 'tone', 'f', 'p:cutoff', { range: { min: 200, max: 8000 } }), L('gc', 'tone', 'e', 'p:a', { range: { min: 0.01, max: 1 } })],
    inputs: [{ key: 'i0', type: 'audio', label: 'In' }], outputs: [{ key: 'o0', type: 'audio', label: 'Out' }],
    macros: [{ key: 'tone', label: 'Tone', def: 0.5 }],
  };
  return { ...N('g', 'group', { name: 'Tone box' }, data), ...(values ? { values } : {}) };
}

test('knob values fall back to each knob default', () => {
  assert.deepEqual(knobValues(toneGroup()), { tone: 0.5 });
  assert.deepEqual(knobValues(toneGroup({ tone: 0.2 })), { tone: 0.2 });
});

test('a knob wire sets the parameter on a private params copy and locks it', () => {
  const g = toneGroup({ tone: 0.25 });
  const p = { nodes: [N('o', 'osc'), g, N('out', 'output')], links: [L('o', 'out', 'g', 'i0'), L('g', 'o0', 'out', 'in')] };
  const f = flatten(p);
  const fl = f.nodes.find((n) => n.id === 'g/f');
  const src = g.data.nodes[2];
  assert.notEqual(fl.params, src.params, 'driven node gets its own params');
  assert.equal(fl.srcParams, src.params);
  assert.equal(fl.params.cutoff, knobValue(spec('filter', 'cutoff'), { min: 200, max: 8000 }, 0.25));
  const fe = f.nodes.find((n) => n.id === 'g/e');
  assert.equal(fe.params.a, knobValue(spec('adsr', 'a'), { min: 0.01, max: 1 }, 0.25));
  assert.equal(src.params.cutoff, 1000, 'project value untouched');
  assert.deepEqual([...fl.locked], ['cutoff']);
  assert.ok(!f.nodes.some((n) => n.type === 'group_ctl'), 'Controls is a relay');
  assert.deepEqual(f.drives.filter((d) => d.knob === 'g#tone').map((d) => d.param).sort(), ['a', 'cutoff']);
});

test('knob curve follows the parameter: log cutoff, reversed ranges work', () => {
  const s = spec('filter', 'cutoff');
  assert.equal(knobValue(s, { min: 100, max: 10000 }, 0), 100);
  assert.equal(knobValue(s, { min: 100, max: 10000 }, 1), 10000);
  assert.ok(Math.abs(knobValue(s, { min: 100, max: 10000 }, 0.5) - 1000) < 2, 'geometric midpoint');
  assert.equal(knobValue(s, { min: 10000, max: 100 }, 0), 10000);
  assert.equal(knobValue(null, { min: 0.2, max: 0.6 }, 0.5), 0.4);
});

test('audio into a knob socket reaches modulatable targets through a range-sized gain', () => {
  const g = toneGroup();
  const p = { nodes: [N('l', 'lfo'), N('o', 'osc'), g, N('out', 'output')], links: [L('o', 'out', 'g', 'i0'), L('g', 'o0', 'out', 'in'), L('l', 'out', 'g', 'm:tone')] };
  const f = flatten(p);
  const scales = f.nodes.filter((n) => n.type === 'macro_scale');
  assert.equal(scales.length, 1, 'only cutoff is modulatable (attack is a plain number)');
  assert.equal(scales[0].params.gain, 7800);
  const into = f.links.filter((l) => l.to.node === scales[0].id).map((l) => l.from.node);
  const outof = f.links.filter((l) => l.from.node === scales[0].id).map((l) => `${l.to.node}:${l.to.port}`);
  assert.deepEqual(into, ['l']);
  assert.deepEqual(outof, ['g/f:p:cutoff']);
});

test('an outer knob drives an inner group knob, and the inner one is marked driven', () => {
  const inner = toneGroup();
  const outer = {
    nodes: [N('gi', 'group_in'), N('gc', 'group_ctl'), inner, N('go', 'group_out')],
    links: [L('gi', 'i0', 'g', 'i0'), L('g', 'o0', 'go', 'o0'), L('gc', 'bright', 'g', 'm:tone', { range: { min: 0, max: 0.5 } })],
    inputs: [{ key: 'i0', type: 'audio' }], outputs: [{ key: 'o0', type: 'audio' }],
    macros: [{ key: 'bright', label: 'Bright', def: 1 }],
  };
  const p = { nodes: [N('o', 'osc'), N('h', 'group', {}, outer), N('out', 'output')], links: [L('o', 'out', 'h', 'i0'), L('h', 'o0', 'out', 'in')] };
  const f = flatten(p);
  const fl = f.nodes.find((n) => n.id === 'h/g/f');
  assert.equal(fl.params.cutoff, knobValue(spec('filter', 'cutoff'), { min: 200, max: 8000 }, 0.5));
  assert.ok(f.driven.has('h/g#tone'));
  assert.deepEqual(f.links.map((l) => `${l.from.node}>${l.to.node}`).sort(), ['h/g/f>out', 'o>h/g/f']);
});

test('socket rules: knob outputs reach any parameter socket, nothing else', () => {
  const g = toneGroup();
  const knob = outputsOf(g.data.nodes[1], g)[0];
  assert.equal(knob.type, 'ctl');
  const fIns = inputsOf(N('f', 'filter'));
  const cutoff = fIns.find((s) => s.key === 'p:cutoff'), inp = fIns.find((s) => s.key === 'in');
  const q = inputsOf(N('e', 'adsr')).find((s) => s.key === 'p:a');
  assert.equal(q.type, 'ctl');
  assert.ok(compatible(knob, cutoff) && compatible(knob, q));
  assert.ok(!compatible(knob, inp));
  assert.ok(!compatible({ type: 'audio' }, q), 'plain number params take only knob wires');
  assert.ok(inputsOf(g).some((s) => s.key === 'm:tone' && s.type === 'audio'));
});
