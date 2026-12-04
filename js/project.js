// Project model: JSON (de)serialisation, undo history, autosave.
//
// A saved project is a single self-contained JSON file. Imported samples are embedded
// as base64 of the original file bytes, so a project opened on another machine (or
// from a GitHub Pages deploy) sounds the same without any side files.

import { TYPES, defaultParams } from './nodes.js';

export const FORMAT = 'nodeaudio-project';
export const VERSION = 1;

export const GODOT_EXPORT = { format: 'wav', oggQuality: 5, mp3Mode: 'v2', sampleRate: 22050, channels: 1, bitDepth: 16, normalize: true, normMode: 'peak', lufs: -16, peakDb: -1, trim: true, trimDb: -60 };

let counter = 0;
export const uid = (p = 'n') => p + Date.now().toString(36).slice(-5) + (counter++).toString(36) + Math.random().toString(36).slice(2, 5);

export function emptyProject() {
  return {
    format: FORMAT, version: VERSION, name: 'untitled',
    bpm: 120, lengthBeats: 4,
    export: { ...GODOT_EXPORT },
    view: { x: 0, y: 0, zoom: 1 },
    nodes: [], links: [], samples: [],
    modules: {},
    song: emptySong(),
  };
}

export const emptySong = () => ({ enabled: false, bars: 16, tracks: [], clips: [] });

export function makeNode(type, x, y) {
  const T = TYPES[type];
  return { id: uid('n'), type, x: Math.round(x), y: Math.round(y), params: defaultParams(type), ...(T.initData ? { data: T.initData() } : {}) };
}

/** Fill in anything a hand-edited or older file is missing, drop what no longer exists. */
export function migrate(p) {
  if (!p || p.format !== FORMAT) throw new Error('Not a NodeAudio project file');
  const base = emptyProject();
  const out = { ...base, ...p, export: { ...base.export, ...(p.export || {}) }, view: { ...base.view, ...(p.view || {}) } };
  Object.assign(out, migrateGraph(p));
  out.modules = {};
  for (const [id, m] of Object.entries(p.modules || {})) {
    if (!okModuleId(id) || !m || !m.graph || !Array.isArray(m.graph.nodes)) continue;
    out.modules[id] = { ...m, id, name: String(m.name || 'Module'), rev: +m.rev || 1, graph: normalizeGraph(m.graph) };
  }
  // an instance of a module the file doesn't have becomes an empty plain group
  forEachGraph(out, (g) => { for (const n of g.nodes) if (n.type === 'group' && n.module && !moduleOf(out, n.module)) { delete n.module; n.data = { nodes: [], links: [], inputs: [], outputs: [], macros: [] }; } });
  linkModules(out);
  out.samples = p.samples || [];
  out.song = { ...emptySong(), ...(p.song || {}) };
  pruneTracks(out); // tracks name nodes by flattened id, so a track can live inside a group
  const tids = new Set(out.song.tracks.map((t) => t.id));
  out.song.clips = out.song.clips.filter((c) => tids.has(c.track));
  return out;
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SOCKET_TYPES = new Set(['audio', 'notes', 'buffer']);

function migrateGraph(g) {
  const ren = new Map(); // ids with '/' would collide with flattened "<group>/<node>" ids
  const nodes = (Array.isArray(g.nodes) ? g.nodes : []).filter((n) => n && typeof n.id === 'string' && TYPES[n.type] && !TYPES[n.type].hidden).map((n) => {
    const T = TYPES[n.type];
    const node = { ...n, params: { ...defaultParams(n.type), ...(n.params || {}) } };
    if (!SAFE_ID.test(node.id)) { node.id = uid('n'); ren.set(n.id, node.id); } // ids land in HTML attributes and in "<group>/<node>" ids
    if (n.type === 'scope' && node.params.mode === 'spectrum') node.params.mode = 'bars'; // renamed in v3
    if (n.type === 'group' && n.module) delete node.data; // a linked module instance: its graph lives in project.modules
    else if (n.type === 'group') node.data = normalizeGraph(n.data);
    else if (T.initData) node.data = { ...T.initData(), ...(n.data || {}) };
    return node;
  });
  const ids = new Set(nodes.map((n) => n.id));
  const fix = (end) => (ren.has(end.node) ? { ...end, node: ren.get(end.node) } : end);
  const links = (Array.isArray(g.links) ? g.links : []).filter((l) => l && l.from && l.to).map((l) => (ren.size ? { ...l, from: fix(l.from), to: fix(l.to) } : l));
  return { nodes, links: links.filter((l) => ids.has(l.from.node) && ids.has(l.to.node)) };
}

/** A graph's contents in canonical form, for comparing (a saved and reloaded graph compares equal). */
export const canonGraph = (g) => JSON.stringify(normalizeGraph(JSON.parse(JSON.stringify(g))));

/** A group/module graph from untrusted JSON, made well-formed (unknown node types dropped). */
export function normalizeGraph(g) {
  g = g && typeof g === 'object' ? g : {};
  const sockets = (x) => (Array.isArray(x) ? x.filter((s) => s && SAFE_ID.test(s.key) && SOCKET_TYPES.has(s.type)).map((s) => ({ ...s, label: String(s.label ?? s.key) })) : []);
  const macros = Array.isArray(g.macros) ? g.macros.filter((m) => m && SAFE_ID.test(m.key)).map((m) => ({ ...m, label: String(m.label ?? 'Knob'), def: Math.max(0, Math.min(1, +m.def || 0)) })) : [];
  return { ...g, inputs: sockets(g.inputs), outputs: sockets(g.outputs), macros, ...migrateGraph(g) };
}

/**
 * Call fn(graph) once for every graph in a project: the root, every plain group's graph
 * and every module definition's graph (each once, however many instances it has).
 */
export function forEachGraph(root, fn) {
  const walk = (g) => { fn(g); for (const n of g.nodes) if (n.type === 'group' && !n.module && n.data) walk(n.data); };
  walk(root);
  for (const m of Object.values(root.modules || {})) walk(m.graph);
}

// --- linked modules ------------------------------------------------------------
//
// A module is a group definition stored once in project.modules[id] = {id, name, rev,
// graph}. An instance is a group node with `module: id` and its own params (name) and
// values (knobs). Its `data` is a non-enumerable getter onto the shared graph, so every
// piece of code that reads group.data works unchanged, edits inside reach all
// instances, and JSON (saves, undo, clipboard) never duplicates the graph.

const emptyGraph = () => ({ nodes: [], links: [], inputs: [], outputs: [], macros: [] });
/** A module id that is safe as a plain-object key (files and links are untrusted). */
export const okModuleId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id) && id !== '__proto__' && !(id in Object.prototype);
/** The module definition for an id, if the project really has it (never Object.prototype's). */
export const moduleOf = (p, id) => (p && p.modules && okModuleId(id) && Object.prototype.hasOwnProperty.call(p.modules, id) ? p.modules[id] : null);

export function linkInstance(p, n) {
  Object.defineProperty(n, 'data', { configurable: true, enumerable: false, get() { const m = moduleOf(p, n.module); return m ? m.graph : emptyGraph(); } });
}

/** (Re)attach every instance in the project to its definition (after load, undo, paste). */
export function linkModules(p) {
  p.modules ||= {};
  forEachGraph(p, (g) => { for (const n of g.nodes) if (n.type === 'group' && n.module) linkInstance(p, n); });
}

/** Does module `id`'s graph contain an instance of module `target`, at any depth? */
export function moduleContains(p, id, target, seen = new Set()) {
  if (seen.has(id)) return false;
  seen.add(id);
  const m = moduleOf(p, id);
  if (!m) return false;
  let hit = false;
  const walk = (g) => { for (const n of g.nodes) { if (hit || n.type !== 'group') continue; if (n.module) { if (n.module === target || moduleContains(p, n.module, target, seen)) hit = true; } else if (n.data) walk(n.data); } };
  walk(m.graph);
  return hit;
}

/** Module ids a set of nodes needs, including modules those modules use. */
export function moduleDeps(p, nodes) {
  const out = new Set();
  const walk = (ns) => {
    for (const n of ns) {
      if (n.type !== 'group') continue;
      if (n.module) { const m = moduleOf(p, n.module); if (!out.has(n.module) && m) { out.add(n.module); walk(m.graph.nodes); } }
      else if (n.data) walk(n.data.nodes);
    }
  };
  walk(nodes);
  return [...out];
}

/** Every instance of a module, with the graph it sits in. */
export function instancesOf(p, id) {
  const out = [];
  forEachGraph(p, (g) => { for (const n of g.nodes) if (n.type === 'group' && n.module === id) out.push({ node: n, graph: g }); });
  return out;
}

/**
 * Every playable node in the project by flattened id ("<groupId>/…/<id>", the ids the
 * engine and the arrangement use): fid -> {node, path: [enclosing group nodes]}.
 * Each module instance contributes its own fids.
 */
export function nodeIndex(p) {
  const out = new Map();
  const walk = (g, prefix, path, mods) => {
    for (const n of g.nodes) {
      if (n.type === 'group') {
        if (n.module && mods.includes(n.module)) continue;
        if (n.data) walk(n.data, prefix + n.id + '/', [...path, n], n.module ? [...mods, n.module] : mods);
      } else if (!out.has(prefix + n.id)) out.set(prefix + n.id, { node: n, path });
    }
  };
  walk(p, '', [], []);
  return out;
}

/**
 * Arrangement tracks after nodes `sel` (of one graph) were wrapped into group `groupId`:
 * every track at or below one of them gains the group's id at that depth (in each
 * module copy too). `before` is nodeIndex(p) taken before the change.
 */
export function tracksIntoGroup(p, before, sel, groupId) {
  for (const t of p.song.tracks) {
    const e = before.get(t.node);
    if (!e) continue;
    const k = [...e.path, e.node].findIndex((n) => sel.includes(n));
    if (k >= 0) { const seg = t.node.split('/'); seg.splice(k, 0, groupId); t.node = seg.join('/'); }
  }
}

/** Arrangement tracks after `group` was dissolved; `ren` maps inner ids renamed on the way out. */
export function tracksOutOfGroup(p, before, group, ren = new Map()) {
  for (const t of p.song.tracks) {
    const e = before.get(t.node), i = e ? e.path.indexOf(group) : -1;
    if (i < 0) continue;
    const seg = t.node.split('/');
    seg.splice(i, 1);
    if (ren.has(seg[i])) seg[i] = ren.get(seg[i]);
    t.node = seg.join('/');
  }
}

/** Drop arrangement tracks (and their clips) whose node no longer exists. */
export function pruneTracks(p) {
  const idx = nodeIndex(p), song = p.song;
  const gone = new Set(song.tracks.filter((t) => !idx.has(t.node)).map((t) => t.id));
  if (!gone.size) return false;
  song.tracks = song.tracks.filter((t) => !gone.has(t.id));
  song.clips = song.clips.filter((c) => !gone.has(c.track));
  return true;
}

/** A deep copy of a graph whose instances are re-linked to project p. */
export function copyGraph(p, g) {
  const c = JSON.parse(JSON.stringify(g));
  const walk = (gg) => { for (const n of gg.nodes) if (n.type === 'group') { if (n.module) linkInstance(p, n); else if (n.data) walk(n.data); } };
  walk(c);
  return c;
}

export function serialize(p) { return JSON.stringify(p, null, 1); }

/** Graph-only snapshot for undo (samples are append-only and kept out of history). */
export const snapshot = (p) => JSON.stringify({ nodes: p.nodes, links: p.links, modules: p.modules, bpm: p.bpm, lengthBeats: p.lengthBeats, name: p.name, export: p.export, song: p.song });

export class History {
  constructor() { this.stack = []; this.i = -1; }
  reset(p) { this.stack = [snapshot(p)]; this.i = 0; }
  push(p) {
    const s = snapshot(p);
    if (this.stack[this.i] === s) return false;
    this.stack.length = this.i + 1;
    this.stack.push(s);
    if (this.stack.length > 200) this.stack.shift();
    this.i = this.stack.length - 1;
    return true;
  }
  undo(p) { if (this.i <= 0) return false; this.i--; this._load(p); return true; }
  redo(p) { if (this.i >= this.stack.length - 1) return false; this.i++; this._load(p); return true; }
  _load(p) {
    // which library entry a module is linked to lives outside the library-free undo history:
    // undoing past a Save to library must not forget that the entry exists
    const sync = new Map(Object.values(p.modules || {}).filter((m) => m.libId).map((m) => [m.id, { libId: m.libId, libRev: m.libRev, libSig: m.libSig }]));
    Object.assign(p, JSON.parse(this.stack[this.i]));
    for (const m of Object.values(p.modules || {})) { const s = sync.get(m.id); if (s && !m.libId) Object.assign(m, s); }
    linkModules(p);
  }
}

// --- base64 helpers ----------------------------------------------------------

export function bytesToB64(bytes) {
  let s = '';
  const u = new Uint8Array(bytes);
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
}
export function b64ToBytes(b64) {
  const s = atob(b64), u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return u.buffer;
}

// --- autosave (IndexedDB: samples easily outgrow localStorage's ~5 MB) --------

function db() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('nodeaudio', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
export async function idbSet(key, val) {
  try {
    const d = await db();
    await new Promise((res, rej) => { const t = d.transaction('kv', 'readwrite'); t.objectStore('kv').put(val, key); t.oncomplete = res; t.onerror = () => rej(t.error); });
  } catch (e) { console.warn('autosave failed', e); }
}
/** Like idbSet/idbGet, but failures throw (for data that must not be silently lost). */
export async function idbSetStrict(key, val) {
  const d = await db();
  await new Promise((res, rej) => { const t = d.transaction('kv', 'readwrite'); t.objectStore('kv').put(val, key); t.oncomplete = res; t.onerror = () => rej(t.error); t.onabort = () => rej(t.error || new Error('write aborted')); });
}
export async function idbGetStrict(key) {
  const d = await db();
  return await new Promise((res, rej) => { const r = d.transaction('kv').objectStore('kv').get(key); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}
export async function idbGet(key) {
  try {
    const d = await db();
    return await new Promise((res, rej) => { const r = d.transaction('kv').objectStore('kv').get(key); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  } catch { return undefined; }
}

// --- file I/O ----------------------------------------------------------------

export function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

export const safeName = (s) => (s || 'untitled').trim().toLowerCase().replace(/[^a-z0-9_\-]+/g, '_').replace(/^_+|_+$/g, '') || 'untitled';
