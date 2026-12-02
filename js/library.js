// Module library: your linked modules, kept in the browser across projects.
//
// An entry is a self-contained package: the module, every module it uses, and the
// samples any of them play (as base64, like a project file), so a sampler-based module
// sounds the same in a fresh project. Adding one copies it into the project
// (projects stay self-contained); nothing syncs on its own. A module remembers where
// it came from (libId, libRev) so the project can offer to update it or push changes.

import { TYPES } from './nodes.js';
import { idbGet, idbSet, moduleDeps, uid, linkModules, instancesOf } from './project.js';

export const LIB_FORMAT = 'nodeaudio-modules';

export async function loadLibrary() { return (await idbGet('modules')) || []; }
export async function saveLibrary(list) { await idbSet('modules', list); }

const clone = (x) => JSON.parse(JSON.stringify(x));

/** Fingerprint of a module's contents (to tell whether it changed since it last synced). */
export function graphSig(g) {
  const t = JSON.stringify(g);
  let h = 2166136261;
  for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36) + t.length.toString(36);
}

/** Record that a project module now matches a library entry (after save, add or update). */
export function markSynced(def, entry) {
  def.libId = entry.libId;
  def.libRev = entry.rev;
  def.libSig = graphSig(def.graph);
}

/** Visit every node of a graph, its plain groups included (not module instances). */
function walkNodes(g, fn) {
  for (const n of g.nodes) { fn(n); if (n.type === 'group' && !n.module && n.data) walkNodes(n.data, fn); }
}

/** Sample ids the given module graphs play. */
export function samplesUsed(graphs) {
  const ids = new Set();
  for (const g of graphs) walkNodes(g, (n) => {
    for (const s of (TYPES[n.type] && TYPES[n.type].params) || []) if (s.type === 'sample' && n.params[s.key]) ids.add(n.params[s.key]);
  });
  return ids;
}

/** Package module `id` of project p for the library. `prev` is the entry it replaces, if any. */
export function packModule(p, id, prev = null) {
  const def = p.modules[id];
  const ids = [id, ...moduleDeps(p, def.graph.nodes).filter((x) => x !== id)];
  const modules = {};
  for (const m of ids) modules[m] = clone(p.modules[m]);
  const libId = def.libId || (prev && prev.libId) || uid('lib');
  const rev = ((prev && prev.rev) || 0) + 1;
  Object.assign(modules[id], { libId, libRev: rev, libSig: graphSig(def.graph) });
  const used = samplesUsed(ids.map((m) => p.modules[m].graph));
  return { libId, name: def.name, rev, savedAt: Date.now(), root: id, modules, samples: p.samples.filter((s) => used.has(s.id)).map(clone) };
}

/**
 * How a project's module stands against its library entry: 'none' (never saved), 'gone'
 * (entry deleted), 'same', 'edited' (changed here since it synced), 'newer' (the library
 * has a later revision) or 'diverged' (both).
 */
export function libStatus(def, entry) {
  if (!entry) return def.libId ? 'gone' : 'none';
  const edited = graphSig(def.graph) !== def.libSig;
  const newer = (entry.rev || 0) > (def.libRev || 0);
  return newer ? (edited ? 'diverged' : 'newer') : edited ? 'edited' : 'same';
}

/** Point instances inside graphs at remapped module ids. */
function remap(g, map) {
  walkNodes(g, (n) => { if (n.type === 'group' && n.module && map[n.module]) n.module = map[n.module]; });
}

/**
 * Copy the entry's modules into project p. A module the project already has (same id,
 * or same libId for the root) is reused; an id that clashes with a different module
 * gets a fresh one. Returns {id: the root's id in p, samples: sample records p lacked}.
 */
function importModules(p, entry) {
  const map = {};
  for (const [id, m] of Object.entries(entry.modules)) {
    const have = p.modules[id];
    if (!have) continue;
    const same = (m.libId && have.libId === m.libId) || JSON.stringify(have.graph) === JSON.stringify(m.graph);
    if (!same) map[id] = uid('m');
  }
  const added = [];
  for (const [id, m] of Object.entries(entry.modules)) {
    const nid = map[id] || id;
    if (p.modules[nid]) continue;
    const c = clone(m);
    c.id = nid;
    remap(c.graph, map);
    p.modules[nid] = c;
    added.push(nid);
  }
  return { id: map[entry.root] || entry.root, added, map };
}

/** Sample records from the entry the project doesn't have yet (caller decodes them). */
function newSamples(p, entry) {
  const have = new Set(p.samples.map((s) => s.id));
  const out = (entry.samples || []).filter((s) => !have.has(s.id)).map(clone);
  p.samples.push(...out);
  return out;
}

/** Make an entry's module available in project p. Returns {id, samples, existing}. */
export function addFromLibrary(p, entry) {
  const have = Object.values(p.modules).find((m) => m.libId === entry.libId);
  if (have) return { id: have.id, samples: [], existing: true };
  const { id } = importModules(p, entry);
  markSynced(p.modules[id], entry);
  const samples = newSamples(p, entry);
  linkModules(p);
  return { id, samples, existing: false };
}

/**
 * Replace a project module's contents with its library entry's. Instances keep their
 * names and the knob values that still exist; wires to sockets or knobs the new
 * version lacks are removed. Returns the samples the project gained.
 */
export function updateFromLibrary(p, defId, entry) {
  const def = p.modules[defId];
  const deps = { ...entry.modules };
  delete deps[entry.root];
  const { map } = importModules(p, { modules: deps, root: null });
  const g = clone(entry.modules[entry.root].graph);
  remap(g, map);
  def.graph = g;
  def.name = entry.name;
  markSynced(def, entry);
  const ins = new Set(g.inputs.map((s) => s.key)), outs = new Set(g.outputs.map((s) => s.key)), knobs = new Set((g.macros || []).map((m) => m.key));
  for (const { graph, node } of instancesOf(p, defId)) {
    graph.links = graph.links.filter((l) => {
      if (l.to.node === node.id) return l.to.port.startsWith('m:') ? knobs.has(l.to.port.slice(2)) : ins.has(l.to.port);
      if (l.from.node === node.id) return outs.has(l.from.port);
      return true;
    });
    if (node.values) for (const k of Object.keys(node.values)) if (!knobs.has(k)) delete node.values[k];
  }
  const samples = newSamples(p, entry);
  linkModules(p);
  return samples;
}

/** Merge imported entries into the library: per libId the higher revision wins. */
export function mergeEntries(list, incoming) {
  const out = [...list];
  let n = 0;
  for (const e of incoming) {
    if (!e || !e.libId || !e.modules || !e.root || !e.modules[e.root]) continue;
    const i = out.findIndex((x) => x.libId === e.libId);
    if (i < 0) { out.push(e); n++; } else if ((e.rev || 0) > (out[i].rev || 0)) { out[i] = e; n++; }
  }
  return { list: out, changed: n };
}
