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
