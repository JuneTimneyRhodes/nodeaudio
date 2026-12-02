// Module library: your linked modules, kept in the browser across projects.
//
// An entry is a self-contained package: the module, every module it uses, and the
// samples any of them play (as base64, like a project file), so a sampler-based module
// sounds the same in a fresh project. Adding one copies it into the project
// (projects stay self-contained); nothing syncs on its own. A module remembers where
// it came from (libId, libRev, libSig) so the project can offer to update it or push
// changes.

import { TYPES } from './nodes.js';
import { idbGetStrict, idbSetStrict, moduleDeps, moduleContains, moduleOf, okModuleId, normalizeGraph, canonGraph, uid, linkModules, instancesOf } from './project.js';

export const LIB_FORMAT = 'nodeaudio-modules';

/** Throws if the browser storage can't be read: the caller must not then save over it. */
export async function loadLibrary() { return validEntries((await idbGetStrict('modules')) || []); }
/** Throws if the write fails. */
export async function saveLibrary(list) { await idbSetStrict('modules', list); }

const clone = (x) => JSON.parse(JSON.stringify(x));
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

function hash(t) {
  let h = 2166136261;
  for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36) + t.length.toString(36);
}

/**
 * Fingerprint of a module's contents, including every module it uses (an edit to a
 * nested module changes it too). Tells whether a module changed since it last synced.
 */
export function packageSig(p, id) {
  const ids = [id, ...moduleDeps(p, moduleOf(p, id).graph.nodes).filter((x) => x !== id).sort()];
  return hash(ids.map((m) => canonGraph(moduleOf(p, m).graph)).join('\n'));
}

/** Record that a project module now matches a library entry (after save, add or update). */
export function markSynced(p, id, entry) {
  const def = moduleOf(p, id);
  def.libId = entry.libId;
  def.libRev = entry.rev;
  def.libSig = packageSig(p, id);
}

/** Visit every node of a graph, its plain groups included (not module instances). */
function walkNodes(g, fn) {
  for (const n of g.nodes) { fn(n); if (n.type === 'group' && !n.module && n.data) walkNodes(n.data, fn); }
}

const sampleKeys = (n) => ((TYPES[n.type] && TYPES[n.type].params) || []).filter((s) => s.type === 'sample').map((s) => s.key);

/** Sample ids the given module graphs play. */
export function samplesUsed(graphs) {
  const ids = new Set();
  for (const g of graphs) walkNodes(g, (n) => { for (const k of sampleKeys(n)) if (n.params[k]) ids.add(n.params[k]); });
  return ids;
}

/** Package module `id` of project p for the library. `prev` is the entry it replaces, if any. */
export function packModule(p, id, prev = null) {
  const def = moduleOf(p, id);
  const ids = [id, ...moduleDeps(p, def.graph.nodes).filter((x) => x !== id)];
  const modules = {};
  for (const m of ids) modules[m] = clone(moduleOf(p, m));
  const libId = def.libId || (prev && prev.libId) || uid('lib');
  // never go backwards, even if the entry was deleted and this copy is saved again
  const rev = Math.max((prev && prev.rev) || 0, def.libRev || 0) + 1;
  Object.assign(modules[id], { libId, libRev: rev });
  const used = samplesUsed(ids.map((m) => moduleOf(p, m).graph));
  return { libId, name: def.name, rev, savedAt: Date.now(), root: id, modules, samples: p.samples.filter((s) => used.has(s.id)).map(clone) };
}

/**
 * How a project's module stands against its library entry: 'none' (never saved), 'gone'
 * (entry deleted), 'same', 'edited' (changed here since it synced), 'newer' (the library
 * has a later revision) or 'diverged' (both).
 */
export function libStatus(p, def, entry) {
  if (!entry) return def.libId ? 'gone' : 'none';
  const edited = packageSig(p, def.id) !== def.libSig;
  const newer = (entry.rev || 0) > (def.libRev || 0);
  return newer ? (edited ? 'diverged' : 'newer') : edited ? 'edited' : 'same';
}

/** Point instances inside graphs at remapped module ids. */
function remap(g, map) {
  walkNodes(g, (n) => { if (n.type === 'group' && n.module && map.has(n.module)) n.module = map.get(n.module); });
}

/** Module ids a graph's instances use directly (through plain groups too). */
function directDeps(g) {
  const out = new Set();
  walkNodes(g, (n) => { if (n.type === 'group' && n.module) out.add(n.module); });
  return out;
}

/**
 * The entry with its samples fitted to project p: a sample the project already has
 * (same id, same bytes) is shared; one whose id the project uses for other audio gets a
 * fresh id, and the entry's samplers are pointed at it. Returns a copy.
 */
function fitSamples(p, entry) {
  const e = clone(entry), map = new Map();
  for (const s of e.samples || []) {
    const have = p.samples.find((x) => x.id === s.id);
    if (have && have.data !== s.data) { const id = uid('s'); map.set(s.id, id); s.id = id; }
  }
  if (map.size) for (const m of Object.values(e.modules)) walkNodes(m.graph, (n) => { for (const k of sampleKeys(n)) if (map.has(n.params[k])) n.params[k] = map.get(n.params[k]); });
  return e;
}

/**
 * Copy an entry's modules into project p. A module is reused only when the project has
 * one with the same id and the same contents; otherwise it gets a fresh id. A module
 * that uses a renamed one is renamed too (its contents now differ). Returns
 * {id: the root's id in p (or null), map, added}.
 */
function importModules(p, modules, root) {
  const ids = Object.keys(modules);
  const map = new Map();
  for (const id of ids) { const have = moduleOf(p, id); if (have && canonGraph(have.graph) !== canonGraph(modules[id].graph)) map.set(id, uid('m')); }
  for (let changed = true; changed;) {
    changed = false;
    for (const id of ids) if (!map.has(id) && moduleOf(p, id) && [...directDeps(modules[id].graph)].some((d) => map.has(d))) { map.set(id, uid('m')); changed = true; }
  }
  const added = [];
  for (const id of ids) {
    const nid = map.get(id) || id;
    if (moduleOf(p, nid)) continue;
    const c = clone(modules[id]);
    c.id = nid;
    remap(c.graph, map);
    p.modules[nid] = c;
    added.push(nid);
  }
  return { id: root ? map.get(root) || root : null, map, added };
}

function addSamples(p, e) {
  const have = new Set(p.samples.map((s) => s.id));
  const out = (e.samples || []).filter((s) => !have.has(s.id));
  p.samples.push(...out);
  return out;
}

/** Make an entry's module available in project p. Returns {id, samples, existing}. */
export function addFromLibrary(p, entry) {
  const have = Object.values(p.modules).find((m) => m.libId === entry.libId);
  if (have) return { id: have.id, samples: [], existing: true };
  const e = fitSamples(p, entry);
  const { id, added } = importModules(p, e.modules, e.root);
  linkModules(p);
  for (const a of added) { const m = moduleOf(p, a); m.libSig = m.libId ? packageSig(p, a) : undefined; }
  markSynced(p, id, e);
  return { id, samples: addSamples(p, e), existing: false };
}

/**
 * Replace a project module's contents with its library entry's. Instances keep their
 * names and the knob values that still exist; wires to sockets or knobs the new
 * version lacks are removed. Throws (changing nothing) if the new version would put
 * the module inside itself. Returns the samples the project gained.
 */
export function updateFromLibrary(p, defId, entry) {
  const def = moduleOf(p, defId);
  const e = fitSamples(p, entry);
  const deps = { ...e.modules };
  delete deps[e.root];
  const { map, added } = importModules(p, deps, null);
  const g = clone(e.modules[e.root].graph);
  remap(g, map);
  linkModules(p);
  const loops = [...directDeps(g)].some((d) => d === defId || moduleContains(p, d, defId));
  if (loops) {
    for (const a of added) delete p.modules[a];
    throw new Error(`the library's “${e.name}” uses a module that contains it here`);
  }
  def.graph = g;
  def.name = e.name;
  linkModules(p);
  markSynced(p, defId, e);
  const ins = new Set(g.inputs.map((s) => s.key)), outs = new Set(g.outputs.map((s) => s.key)), knobs = new Set((g.macros || []).map((m) => m.key));
  for (const { graph, node } of instancesOf(p, defId)) {
    graph.links = graph.links.filter((l) => {
      if (l.to.node === node.id) return l.to.port.startsWith('m:') ? knobs.has(l.to.port.slice(2)) : ins.has(l.to.port);
      if (l.from.node === node.id) return outs.has(l.from.port);
      return true;
    });
    if (node.values) for (const k of Object.keys(node.values)) if (!knobs.has(k)) delete node.values[k];
  }
  return addSamples(p, e);
}

/** Entries from untrusted JSON (an imported file, or storage), made well-formed; bad ones dropped. */
export function validEntries(list) {
  const out = [];
  for (const e of Array.isArray(list) ? list : []) {
    if (!e || typeof e.libId !== 'string' || !e.libId || !okModuleId(e.root) || !e.modules || typeof e.modules !== 'object') continue;
    const modules = {};
    for (const [id, m] of Object.entries(e.modules)) {
      if (!okModuleId(id) || !m || typeof m !== 'object') continue;
      modules[id] = { ...m, id, name: String(m.name || 'Module'), rev: +m.rev || 1, libRev: m.libRev != null ? +m.libRev || 0 : undefined, graph: normalizeGraph(m.graph) };
    }
    if (!own(modules, e.root)) continue;
    const samples = (Array.isArray(e.samples) ? e.samples : []).filter((s) => s && typeof s.id === 'string' && typeof s.data === 'string').map((s) => ({ ...s, name: String(s.name || s.id) }));
    out.push({ ...e, name: String(e.name || modules[e.root].name), rev: Math.max(1, Math.floor(+e.rev) || 1), modules, samples });
  }
  return out;
}

/** Merge imported entries into the library: per libId the higher revision wins. */
export function mergeEntries(list, incoming) {
  const out = [...list];
  let n = 0;
  for (const e of validEntries(incoming)) {
    const i = out.findIndex((x) => x.libId === e.libId);
    if (i < 0) { out.push(e); n++; } else if (e.rev > (out[i].rev || 0)) { out[i] = e; n++; }
  }
  return { list: out, changed: n };
}
