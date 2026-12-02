import test from 'node:test';
import assert from 'node:assert/strict';
import { clipsFor } from '../js/engine.js';
import { defaultParams } from '../js/nodes.js';
import { emptyProject, linkModules, nodeIndex, pruneTracks, migrate, serialize, FORMAT } from '../js/project.js';

const N = (id, type, params = {}, extra = {}) => ({ id, type, x: 0, y: 0, params: { ...defaultParams(type), ...params }, ...extra });
const graph = (nodes) => ({ nodes, links: [], inputs: [], outputs: [], macros: [] });

function project() {
  const p = emptyProject();
  p.modules.m = { id: 'm', name: 'Riff', rev: 1, graph: graph([N('seq', 'stepseq')]) };
  p.nodes = [N('top', 'stepseq'), N('g', 'group', {}, { data: graph([N('inner', 'pianoroll')]) }), N('a', 'group', {}, { module: 'm' }), N('b', 'group', {}, { module: 'm' })];
  linkModules(p);
  p.song = { enabled: true, bars: 4, tracks: [{ id: 't1', node: 'top' }, { id: 't2', node: 'g/inner' }, { id: 't3', node: 'b/seq' }, { id: 't4', node: 'nope/x' }], clips: ['t1', 't2', 't3', 't4'].map((t, i) => ({ id: 'c' + i, track: t, start: i, len: 1, offset: 0 })) };
  return p;
}

test('the node index names nodes by flattened id, one set per module copy', () => {
  const idx = nodeIndex(project());
  assert.deepEqual([...idx.keys()].sort(), ['a/seq', 'b/seq', 'g/inner', 'top']);
  assert.equal(idx.get('a/seq').node, idx.get('b/seq').node);
  assert.deepEqual(idx.get('g/inner').path.map((n) => n.id), ['g']);
});

test('tracks inside groups and module copies survive; dangling ones are pruned', () => {
  const p = project();
  assert.ok(pruneTracks(p));
  assert.deepEqual(p.song.tracks.map((t) => t.id), ['t1', 't2', 't3']);
  assert.deepEqual(p.song.clips.map((c) => c.track), ['t1', 't2', 't3']);
  assert.ok(clipsFor(p, 'b/seq').length === 1 && clipsFor(p, 'a/seq') === null, 'each copy has its own track');
});

test('migrate keeps tracks on nested nodes', () => {
  const j = JSON.parse(serialize(project()));
  const p = migrate({ ...j, format: FORMAT });
  assert.deepEqual(p.song.tracks.map((t) => t.node), ['top', 'g/inner', 'b/seq']);
});

import { tracksIntoGroup, tracksOutOfGroup } from '../js/project.js';

test('grouping carries tracks at any depth along, in every module copy', () => {
  const p = project();
  pruneTracks(p);
  const before = nodeIndex(p);
  // wrap the plain group g and module copy b into a new group h
  const g = p.nodes[1], b = p.nodes[3];
  tracksIntoGroup(p, before, [g, b, p.nodes[0]], 'h');
  assert.deepEqual(p.song.tracks.map((t) => t.node), ['h/top', 'h/g/inner', 'h/b/seq']);
  // and inside a module: wrapping its sequencer moves both copies' tracks
  const q = project();
  q.song.tracks = [{ id: 'x', node: 'a/seq' }, { id: 'y', node: 'b/seq' }];
  tracksIntoGroup(q, nodeIndex(q), [q.modules.m.graph.nodes[0]], 'w');
  assert.deepEqual(q.song.tracks.map((t) => t.node), ['a/w/seq', 'b/w/seq']);
});

test('ungrouping lifts tracks out, following renamed ids', () => {
  const p = project();
  pruneTracks(p);
  const before = nodeIndex(p);
  tracksOutOfGroup(p, before, p.nodes[1], new Map([['inner', 'inner2']]));
  assert.deepEqual(p.song.tracks.map((t) => t.node), ['top', 'inner2', 'b/seq']);
});

test('node ids with "/" are renamed on load so flattened ids stay unique', () => {
  const j = JSON.parse(serialize(project()));
  j.nodes.push({ id: 'g/inner', type: 'stepseq', x: 0, y: 0, params: {} }, { id: 'out', type: 'output', x: 0, y: 0, params: {} });
  j.links = [{ id: 'l', from: { node: 'g/inner', port: 'notes' }, to: { node: 'out', port: 'in' } }];
  const p = migrate({ ...j, format: FORMAT });
  const odd = p.nodes.find((n) => n.type === 'stepseq' && n.id !== 'top');
  assert.ok(!odd.id.includes('/'));
  assert.equal(p.links[0].from.node, odd.id);
  assert.equal(nodeIndex(p).get('g/inner').node.type, 'pianoroll');
});
