// Node canvas: pan/zoom world, DOM nodes, SVG wires, parameter widgets.

import { TYPES, CATEGORIES, inputsOf, outputsOf, noteName, wavetablePreview, curveOf, toNorm, fromNorm, quant, knobValue, knobbable, defaultRange } from './nodes.js';
import { knobValues } from './engine.js';
import { makeNode, uid, forEachGraph, linkInstance, linkModules, moduleContains, moduleDeps, instancesOf, copyGraph, nodeIndex, pruneTracks, tracksIntoGroup, tracksOutOfGroup, okModuleId, moduleOf, normalizeGraph, canonGraph } from './project.js';
import { Viz } from './visualizer.js';

const SVG_OFF = 50000; // the wire layer is a huge SVG offset by this much, so hit-testing works everywhere
const DPR = () => Math.min(2, window.devicePixelRatio || 1);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

let respCtx = null; // shared context for filter-response previews

// ---------------------------------------------------------------- value mapping

export function fmt(spec, v) {
  if (spec.type === 'note') return noteName(v) + ` (${v})`;
  const u = spec.unit || '';
  if (u === 'Hz' && Math.abs(v) >= 1000) return (v / 1000).toFixed(v >= 10000 ? 1 : 2) + ' kHz';
  if (u === 's' && v < 1 && v > 0) return (v * 1000).toFixed(v < 0.01 ? 1 : 0) + ' ms';
  const dec = spec.step >= 1 ? 0 : spec.step >= 0.1 ? 1 : spec.step >= 0.01 ? 2 : 3;
  return (+v).toFixed(dec) + (u ? ' ' + u : '');
}

// ---------------------------------------------------------------- editor

export class Editor {
  constructor(app, el) {
    this.app = app;
    this.el = el;
    el.classList.add('editor');
    el.innerHTML = `
      <div class="world">
        <svg class="wires" width="${SVG_OFF * 2}" height="${SVG_OFF * 2}" style="left:${-SVG_OFF}px;top:${-SVG_OFF}px">
          <g transform="translate(${SVG_OFF},${SVG_OFF})"><g class="links"></g><path class="drag-wire" d=""/></g>
        </svg>
        <div class="nodes"></div>
      </div>
      <div class="box-select"></div>
      <div class="crumbs"></div>
      <div class="empty-hint"><b>Right-click</b> or <b>Shift A</b> to add a node · drag sockets to patch · <b>Space</b> play</div>`;
    this.world = el.querySelector('.world');
    this.linksG = el.querySelector('.links');
    this.dragWire = el.querySelector('.drag-wire');
    this.nodesEl = el.querySelector('.nodes');
    this.boxEl = el.querySelector('.box-select');
    this.sel = new Set();
    this.selLink = null;
    this.nodeEls = new Map();
    this.widgets = new Map(); // nodeId -> {draw()}
    this.path = [];           // group nodes we are inside, outermost first
    this.crumbs = el.querySelector('.crumbs');
    this._bind();
  }

  get P() { return this.app.project; }
  /** The graph being edited: the project, or the innermost open group's contents. */
  get G() { return this.path.length ? this.path[this.path.length - 1].data : this.P; }
  get parent() { return this.path[this.path.length - 1] || null; }
  get prefix() { return this.path.map((g) => g.id + '/').join(''); }
  fid(n) { return this.prefix + n.id; }

  // ------------------------------------------------------------ view
  applyView() {
    const v = this.P.view;
    this.world.style.transform = `translate(${v.x}px,${v.y}px) scale(${v.zoom})`;
    const g = 24 * v.zoom;
    this.el.style.backgroundSize = `${g}px ${g}px, ${g * 4}px ${g * 4}px, ${g * 4}px ${g * 4}px`;
    this.el.style.backgroundPosition = `${v.x}px ${v.y}px`;
  }
  toWorld(cx, cy) {
    const r = this.el.getBoundingClientRect(), v = this.P.view;
    return { x: (cx - r.left - v.x) / v.zoom, y: (cy - r.top - v.y) / v.zoom };
  }
  zoomAt(cx, cy, f) {
    const v = this.P.view, r = this.el.getBoundingClientRect();
    const nz = clamp(v.zoom * f, 0.2, 2.5);
    const px = cx - r.left, py = cy - r.top;
    v.x = px - ((px - v.x) * nz) / v.zoom;
    v.y = py - ((py - v.y) * nz) / v.zoom;
    v.zoom = nz;
    this.applyView();
  }
  frameAll() {
    const ns = this.G.nodes;
    if (!ns.length) { Object.assign(this.P.view, { x: 0, y: 0, zoom: 1 }); this.applyView(); return; }
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of ns) {
      const el = this.nodeEls.get(n.id);
      const w = el ? el.offsetWidth : 220, h = el ? el.offsetHeight : 150;
      x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y); x1 = Math.max(x1, n.x + w); y1 = Math.max(y1, n.y + h);
    }
    const r = this.el.getBoundingClientRect(), pad = 60;
    const z = clamp(Math.min((r.width - pad * 2) / (x1 - x0), (r.height - pad * 2) / (y1 - y0)), 0.25, 1.1);
    Object.assign(this.P.view, { zoom: z, x: (r.width - (x1 - x0) * z) / 2 - x0 * z, y: (r.height - (y1 - y0) * z) / 2 - y0 * z });
    this.applyView();
  }

  // ------------------------------------------------------------ render
  render() {
    this.nodesEl.innerHTML = '';
    this.nodeEls.clear();
    this.widgets.clear();
    this._driven = null; this.drivenRows = [];
    for (const n of this.G.nodes) this.nodesEl.appendChild(this.buildNode(n));
    this._drivenSig = this.drivenSig();
    this.updateDriven();
    for (const id of [...this.sel]) if (!this.nodeEls.has(id)) this.sel.delete(id);
    this.applyView();
    this.refreshSelection();
    this.renderCrumbs();
    this.el.classList.toggle('is-empty', this.G.nodes.length === 0);
    this.el.classList.toggle('in-group', this.path.length > 0);
    requestAnimationFrame(() => { this.drawLinks(); this.redrawWidgets(); });
  }

  addNodeEl(n) {
    const el = this.buildNode(n);
    this.nodesEl.appendChild(el);
    this.el.classList.remove('is-empty');
    requestAnimationFrame(() => { this.drawLinks(); this.redrawWidgets(n.id); });
    return el;
  }

  buildNode(n) {
    const T = TYPES[n.type], cat = CATEGORIES[T.cat];
    const el = document.createElement('div');
    el.className = `node cat-${T.cat}`;
    el.dataset.id = n.id;
    el.style.setProperty('--cat', cat.color);
    el.style.width = (T.width || 220) + 'px';
    el.style.transform = `translate(${n.x}px,${n.y}px)`;
    const head = document.createElement('header');
    const title = n.type === 'group' ? escapeHtml(n.params.name || 'Group') : T.title;
    const catLabel = n.module ? 'Module' : cat.label.replace(/s$/, '');
    head.innerHTML = `<span class="led"></span><span class="title">${title}</span><span class="cat">${catLabel}</span>`;
    head.title = T.desc || '';
    if (n.module) { el.classList.add('module'); head.title = `Linked module “${(this.P.modules[n.module] || {}).name || ''}”: every copy shares what's inside. Its knobs are per copy.`; }
    if (n.type === 'group') head.addEventListener('dblclick', (e) => { e.stopPropagation(); this.enter(n); });
    el.appendChild(head);
    const body = document.createElement('div');
    body.className = 'body';
    el.appendChild(body);

    if (n.type !== 'group_ctl') for (const o of outputsOf(n, this.parent)) body.appendChild(this.sockRow('out', o, n));
    for (const i of inputsOf(n, this.parent).filter((x) => !x.param)) body.appendChild(this.sockRow('in', i, n));
    if (n.type === 'group') for (const m of n.data.macros || []) body.appendChild(this.knobRow(n, m, 'face'));
    if (n.type === 'group_ctl' && this.parent) {
      for (const m of this.parent.data.macros || []) body.appendChild(this.knobRow(this.parent, m, 'ctl', n));
      const add = document.createElement('div');
      add.className = 'row knob-add';
      add.innerHTML = '<button class="mini-btn">+ Knob</button>';
      const b = add.querySelector('button');
      b.addEventListener('pointerdown', (e) => e.stopPropagation());
      b.addEventListener('click', () => { this.addMacro(this.parent, 'Knob'); this.render(); this.app.structureChanged(); });
      body.appendChild(add);
    }
    if (T.widget) body.appendChild(this.buildWidget(T.widget, n));
    for (const spec of T.params) body.appendChild(this.paramRow(n, spec));
    this.nodeEls.set(n.id, el);
    return el;
  }

  sockRow(dir, s, n) {
    const row = document.createElement('div');
    row.className = `row sockrow ${dir}`;
    row.innerHTML = dir === 'out'
      ? `<span class="lbl">${escapeHtml(s.label)}</span><i class="sock ${escapeHtml(s.type)}" data-dir="out" data-port="${escapeHtml(s.key)}" data-type="${escapeHtml(s.type)}" data-node="${escapeHtml(n.id)}"></i>`
      : `<i class="sock ${escapeHtml(s.type)}" data-dir="in" data-port="${escapeHtml(s.key)}" data-type="${escapeHtml(s.type)}" data-node="${escapeHtml(n.id)}"></i><span class="lbl">${escapeHtml(s.label)}</span>`;
    if (s.type === 'any') row.classList.add('new-sock');
    return row;
  }

  paramRow(n, spec) {
    const row = document.createElement('div');
    row.className = 'row param';
    row.dataset.key = spec.key;
    if (spec.mod) row.innerHTML = `<i class="sock audio mod" data-dir="in" data-port="p:${spec.key}" data-type="audio" data-param="1" data-node="${escapeHtml(n.id)}" title="Modulate ${spec.label}"></i>`;
    else if (knobbable(spec)) row.innerHTML = `<i class="sock ctl" data-dir="in" data-port="p:${spec.key}" data-type="ctl" data-param="1" data-node="${escapeHtml(n.id)}" title="Drive ${spec.label} from a group knob"></i>`;
    const drv = this.drivenMap().get(n.id + '|p:' + spec.key);
    if (drv) {
      const view = { ...n, params: { ...n.params } };
      const f = this.field(view, spec);
      row.appendChild(f);
      this.markDriven(row, f, view, spec.key, spec, drv, n);
    } else row.appendChild(this.field(n, spec));
    return row;
  }

  // ------------------------------------------------------------ group knobs
  /** Give a group a value for every knob (new knobs start at their default). */
  ensureValues(group) {
    group.values ||= {};
    for (const m of group.data.macros || []) if (group.values[m.key] == null) group.values[m.key] = m.def != null ? m.def : 0.5;
  }

  /**
   * One knob: on the group's face ('face': a ◆ socket to modulate it, then the slider) or
   * on the Controls node inside ('ctl': the slider, then the knob's output socket).
   */
  knobRow(group, m, where, ctlNode) {
    const row = document.createElement('div');
    row.className = 'row param knob';
    row.dataset.knob = m.key;
    const spec = { key: m.key, label: escapeHtml(m.label), type: 'number', min: 0, max: 1, step: 0.001, def: m.def != null ? m.def : 0.5 };
    const fid = where === 'ctl' ? this.prefix.slice(0, -1) : this.fid(group);
    const drv = where === 'face' ? this.drivenMap().get(group.id + '|m:' + m.key) : this.heldFromOutside(group, m);
    // a view of the knob values: rendering must not write into the group (it may be part of a module)
    const knob = { id: group.id, type: '__knob', params: knobValues(group), group, fid };
    if (where === 'face') row.innerHTML = `<i class="sock audio mod" data-dir="in" data-port="m:${escapeHtml(m.key)}" data-type="audio" data-param="1" data-node="${escapeHtml(group.id)}" title="Modulate ${escapeHtml(m.label)}"></i>`;
    const f = this.field(knob, spec);
    row.appendChild(f);
    if (where === 'ctl') {
      row.classList.add('out');
      row.insertAdjacentHTML('beforeend', `<i class="sock ctl" data-dir="out" data-port="${escapeHtml(m.key)}" data-type="ctl" data-node="${escapeHtml(ctlNode.id)}" title="Wire ${escapeHtml(m.label)} to a parameter"></i>`);
    }
    if (drv) this.markDriven(row, f, knob, m.key, null, drv, group);
    return row;
  }

  /** Inside a group: is its knob m held by a knob of the group around it? -> {link, macro} */
  heldFromOutside(group, m) {
    if (this.path.length < 2 || this.path[this.path.length - 1] !== group) return null;
    const outer = this.path[this.path.length - 2], og = outer.data;
    const ctl = og.nodes.find((n) => n.type === 'group_ctl');
    const link = ctl && og.links.find((l) => l.from.node === ctl.id && l.to.node === group.id && l.to.port === 'm:' + m.key);
    const macro = link && (outer.data.macros || []).find((x) => x.key === link.from.port);
    return macro ? { link, macro, outer } : null;
  }

  /** Knob wires in the open graph: "<nodeId>|<port>" -> {link, macro}. */
  drivenMap() {
    if (this._driven) return this._driven;
    const m = new Map(), ctl = this.G.nodes.find((n) => n.type === 'group_ctl'), macros = (this.parent && this.parent.data.macros) || [];
    if (ctl && this.parent) for (const l of this.G.links) {
      if (l.from.node !== ctl.id) continue;
      const macro = macros.find((x) => x.key === l.from.port);
      if (macro) m.set(l.to.node + '|' + l.to.port, { link: l, macro });
    }
    return (this._driven = m);
  }
  drivenSig() { this._driven = null; return [...this.drivenMap()].map(([k, d]) => k + '>' + d.macro.key + ':' + d.macro.label).sort().join(','); }

  /** A parameter a knob holds: shown with the knob's name, its slider following the knob. */
  markDriven(row, f, view, key, spec, drv, target) {
    row.classList.add('driven');
    row.title = `Set by the ${drv.macro.label} knob — select its wire to change the range`;
    const tag = document.createElement('span');
    tag.className = 'drv';
    tag.textContent = drv.macro.label;
    row.appendChild(tag);
    (this.drivenRows ||= []).push({ view, key, spec, drv, f, target });
  }

  /** Re-read the open group's knobs into the parameters they drive (after a knob or range change). */
  updateDriven() {
    if (!this.parent || !this.drivenRows) return;
    const kv = knobValues(this.parent);
    for (const d of this.drivenRows) {
      const k = d.drv.outer ? knobValues(d.drv.outer)[d.drv.macro.key] : kv[d.drv.macro.key];
      if (k == null) continue;
      d.view.params[d.key] = knobValue(d.spec, d.drv.link.range || defaultRange(d.target, d.drv.link.to.port), k);
      d.f._sync && d.f._sync();
    }
  }

  /** Wires changed: re-render if the set of knob-driven parameters changed. */
  refreshDriven() { if (this.drivenSig() !== this._drivenSig) this.render(); }

  /** The Controls node of a group's graph, created next to Group In if missing. */
  ensureControls(group) {
    const d = group.data;
    let c = d.nodes.find((n) => n.type === 'group_ctl');
    if (c) return c;
    const gi = d.nodes.find((n) => n.type === 'group_in');
    const ys = d.nodes.map((n) => n.y);
    c = makeNode('group_ctl', gi ? gi.x - 20 : -320, (ys.length ? Math.max(...ys) : 0) + 180);
    d.nodes.push(c);
    return c;
  }

  addMacro(group, label, def = 0.5) {
    this.ensureControls(group);
    group.data.macros ||= [];
    const names = new Set(group.data.macros.map((m) => m.label));
    let name = label;
    for (let i = 2; names.has(name); i++) name = `${label} ${i}`;
    const m = { key: uid('k'), label: name, def };
    group.data.macros.push(m);
    this.ensureValues(group);
    return m;
  }

  /** Leave a knob's target where the knob put it (when the knob or its wire goes away). */
  bakeKnob(t, port, range, k) {
    if (k == null || !t) return;
    if (t.type === 'group' && port.startsWith('m:')) { t.values ||= {}; t.values[port.slice(2)] = knobValue(null, range, k); return; }
    const spec = TYPES[t.type] && TYPES[t.type].params.find((p) => 'p:' + p.key === port);
    if (spec) t.params[spec.key] = knobValue(spec, range, k);
  }

  /** Bake then forget knob wires of the open graph (they are about to be removed). */
  bakeKnobLinks(links, group = this.parent) {
    if (!group) return;
    const kv = knobValues(group);
    for (const l of links) {
      const t = this.G.nodes.find((n) => n.id === l.to.node);
      if (t) this.bakeKnob(t, l.to.port, l.range || defaultRange(t, l.to.port), kv[l.from.port]);
    }
  }
  isKnobLink(l, G = this.G) { return G.nodes.some((n) => n.id === l.from.node && n.type === 'group_ctl'); }

  /** Make a parameter of a node in the open group a knob on the group's face. */
  exposeParam(n, key) {
    const group = this.parent;
    const spec = TYPES[n.type].params.find((p) => p.key === key);
    if (!group || !spec || !knobbable(spec)) return;
    if (this.drivenMap().has(n.id + '|p:' + key)) return this.app.toast(`${spec.label} is already on a knob`, 'err');
    const ctl = this.ensureControls(group);
    const m = this.addMacro(group, spec.label, clamp(toNorm(spec, n.params[key]), 0, 1));
    this.G.links.push({ id: uid('l'), from: { node: ctl.id, port: m.key }, to: { node: n.id, port: 'p:' + key }, range: { min: spec.min, max: spec.max } });
    this.render();
    this.app.structureChanged();
    this.app.toast(`${spec.label} is now a knob on “${group.params.name || 'Group'}”`);
  }

  /** Right-click menu on a parameter: expose it as a group knob, or free it from one. */
  paramMenu(cx, cy, n, key) {
    const spec = TYPES[n.type].params.find((p) => p.key === key);
    if (!spec || !knobbable(spec)) return;
    const drv = this.drivenMap().get(n.id + '|p:' + key);
    const items = drv
      ? [[`Remove from the “${drv.macro.label}” knob`, () => { this.bakeKnobLinks([drv.link]); this.G.links = this.G.links.filter((l) => l !== drv.link); this.app.structureChanged(); }]]
      : this.parent ? [[`Expose “${spec.label}” as a group knob`, () => this.exposeParam(n, key)]]
      : [[`Group this node (Ctrl G) to expose “${spec.label}” as a knob`, null]];
    popMenu(cx, cy, items);
  }

  /** Builds the control for one parameter. Exported for reuse by the side panel. */
  field(n, spec) {
    const v = n.params[spec.key];
    const app = this.app;
    if (spec.type === 'number' || spec.type === 'note') {
      const f = document.createElement('div');
      f.className = 'num';
      f.innerHTML = `<div class="fill"></div><span class="k">${spec.label}</span><span class="v"></span>`;
      if (spec.hint) f.title = spec.hint;
      const sync = () => {
        const x = n.params[spec.key];
        f.querySelector('.v').textContent = fmt(spec, x);
        const nn = spec.min < 0 && curveOf(spec) !== 'log' ? null : toNorm(spec, x);
        const fill = f.querySelector('.fill');
        if (nn == null) {
          const z = toNorm(spec, 0), c = toNorm(spec, x);
          fill.style.left = Math.min(z, c) * 100 + '%'; fill.style.width = Math.abs(c - z) * 100 + '%';
        } else { fill.style.left = '0'; fill.style.width = clamp(nn, 0, 1) * 100 + '%'; }
      };
      f._sync = sync;
      sync();
      f.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || f.querySelector('input')) return;
        e.stopPropagation();
        f.setPointerCapture(e.pointerId);
        const x0 = e.clientX, start = toNorm(spec, n.params[spec.key]);
        const startV = n.params[spec.key];
        let moved = false;
        const w = Math.max(160, f.offsetWidth);
        const move = (ev) => {
          const dx = ev.clientX - x0;
          if (!moved && Math.abs(dx) < 3) return;
          moved = true;
          f.classList.add('drag');
          const sens = ev.shiftKey ? 0.1 : 1;
          let nv;
          if (spec.type === 'note' || (spec.step >= 1 && spec.max - spec.min <= 64)) nv = clamp(Math.round(startV + (dx * sens) / 8), spec.min, spec.max);
          else nv = fromNorm(spec, start + ((dx / w) * sens) / this.P.view.zoom);
          if (nv !== n.params[spec.key]) { app.setParam(n, spec.key, nv); sync(); }
        };
        const up = () => {
          f.removeEventListener('pointermove', move); f.removeEventListener('pointerup', up);
          f.classList.remove('drag');
          if (moved) app.commit();
          else this.editNum(f, n, spec, sync);
        };
        f.addEventListener('pointermove', move);
        f.addEventListener('pointerup', up);
      });
      f.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        app.setParam(n, spec.key, spec.def); sync(); app.commit();
      });
      f.addEventListener('wheel', (e) => {
        if (!e.altKey) return;
        e.preventDefault(); e.stopPropagation();
        const nn = toNorm(spec, n.params[spec.key]) - Math.sign(e.deltaY) * (e.shiftKey ? 0.002 : 0.02);
        app.setParam(n, spec.key, fromNorm(spec, nn)); sync(); app.commitSoon();
      }, { passive: false });
      return f;
    }
    if (spec.type === 'select') {
      const w = document.createElement('label');
      w.className = 'sel';
      w.innerHTML = `<span class="k">${spec.label}</span>`;
      const s = document.createElement('select');
      for (const [val, lab] of spec.options) { const o = document.createElement('option'); o.value = val; o.textContent = lab; s.appendChild(o); }
      s.value = v;
      s.addEventListener('pointerdown', (e) => e.stopPropagation());
      s.addEventListener('change', () => { app.setParam(n, spec.key, s.value); app.commit(); });
      w.appendChild(s);
      w._sync = () => (s.value = n.params[spec.key]);
      return w;
    }
    if (spec.type === 'bool') {
      const b = document.createElement('button');
      b.className = 'tog' + (v ? ' on' : '');
      b.innerHTML = `<span class="k">${spec.label}</span><span class="sw"></span>`;
      b.addEventListener('pointerdown', (e) => e.stopPropagation());
      b.addEventListener('click', () => { app.setParam(n, spec.key, !n.params[spec.key]); b.classList.toggle('on', !!n.params[spec.key]); app.commit(); });
      b._sync = () => b.classList.toggle('on', !!n.params[spec.key]);
      return b;
    }
    if (spec.type === 'text') {
      const w = document.createElement('label');
      w.className = 'txt';
      w.innerHTML = `<span class="k">${spec.label}</span>`;
      const i = document.createElement('input');
      i.value = v; i.spellcheck = false;
      i.addEventListener('pointerdown', (e) => e.stopPropagation());
      i.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') i.blur(); });
      i.addEventListener('input', () => app.setParam(n, spec.key, i.value.replace(/[^A-Za-z0-9_\-]/g, '_')));
      i.addEventListener('change', () => { i.value = n.params[spec.key]; app.commit(); });
      w.appendChild(i);
      w._sync = () => (i.value = n.params[spec.key]);
      return w;
    }
    if (spec.type === 'sample') {
      const w = document.createElement('label');
      w.className = 'sel';
      w.innerHTML = `<span class="k">${spec.label}</span>`;
      const s = document.createElement('select');
      s.className = 'sample-select';
      const fill = () => {
        s.innerHTML = '<option value="">— none —</option>' + this.P.samples.map((x) => `<option value="${x.id}">${escapeHtml(x.name)}</option>`).join('');
        s.value = n.params[spec.key] || '';
      };
      fill();
      s._fill = fill;
      s.addEventListener('pointerdown', (e) => e.stopPropagation());
      s.addEventListener('change', () => { app.setParam(n, spec.key, s.value); app.commit(); this.redrawWidgets(n.id); });
      w.appendChild(s);
      w._sync = fill;
      return w;
    }
    return document.createElement('div');
  }

  editNum(f, n, spec, sync) {
    const i = document.createElement('input');
    i.className = 'num-edit';
    i.value = n.params[spec.key];
    f.appendChild(i);
    i.focus(); i.select();
    const done = (ok) => {
      if (ok) {
        let x = parseFloat(i.value);
        if (/k$/i.test(i.value.trim())) x *= 1000;
        if (/ms$/i.test(i.value.trim())) x /= 1000;
        if (isFinite(x)) { this.app.setParam(n, spec.key, quant(spec, x)); this.app.commit(); }
      }
      i.remove(); sync();
    };
    i.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); });
    i.addEventListener('blur', () => i.isConnected && done(true));
    i.addEventListener('pointerdown', (e) => e.stopPropagation());
  }

  /** Re-sync controls of a node after an external change (undo, panel edit). */
  syncNode(n) {
    const el = this.nodeEls.get(n.id);
    if (!el) return;
    el.querySelectorAll('.num,.sel,.tog,.txt').forEach((f) => f._sync && f._sync());
    this.redrawWidgets(n.id);
  }

  refreshSampleSelects() {
    this.el.querySelectorAll('.sample-select').forEach((s) => s._fill && s._fill());
    this.redrawWidgets();
  }

  // ------------------------------------------------------------ widgets
  buildWidget(kind, n) {
    const wrap = document.createElement('div');
    wrap.className = 'widget w-' + kind;
    const cv = document.createElement('canvas');
    wrap.appendChild(cv);
    const T = TYPES[n.type];
    const W = (T.width || 220) - 20;
    const H = { steps: 78, roll: 64, wave: 54, adsr: 56, filter: 56, scope: 130, output: 40, wavetable: 46, gscue: 54, group: 40 }[kind] || 60;
    cv.style.width = W + 'px'; cv.style.height = H + 'px';
    cv.width = W * DPR(); cv.height = H * DPR();
    const g = cv.getContext('2d');
    g.scale(DPR(), DPR());
    const w = { draw: () => {}, live: null, W, H, g, cv, n };
    const draw = WIDGETS[kind];
    if (draw) draw.call(this, w, wrap);
    this.widgets.set(n.id, w);
    return wrap;
  }

  redrawWidgets(id) {
    if (id) { const w = this.widgets.get(id); w && w.draw(); return; }
    for (const [, w] of this.widgets) w.draw();
  }

  /** Per-frame: scopes, playheads. */
  animate() {
    for (const [, w] of this.widgets) if (w.live) w.live();
  }

  flash(nodeId) {
    const el = this.nodeEls.get(nodeId);
    if (!el) return;
    el.classList.remove('hit');
    void el.offsetWidth;
    el.classList.add('hit');
  }

  // ------------------------------------------------------------ links
  socketEl(nodeId, port, dir) {
    const el = this.nodeEls.get(nodeId);
    return el && el.querySelector(`.sock[data-dir="${dir}"][data-port="${CSS.escape(port)}"]`);
  }
  sockPos(s) {
    const r = s.getBoundingClientRect(), w = this.world.getBoundingClientRect(), z = this.P.view.zoom;
    return { x: (r.left + r.width / 2 - w.left) / z, y: (r.top + r.height / 2 - w.top) / z };
  }
  static wirePath(a, b) {
    const dx = Math.max(40, Math.abs(b.x - a.x) * 0.5);
    return `M${a.x},${a.y} C${a.x + dx},${a.y} ${b.x - dx},${b.y} ${b.x},${b.y}`;
  }
  drawLinks() {
    const frag = document.createDocumentFragment();
    const connected = new Set();
    for (const l of this.G.links) {
      const a = this.socketEl(l.from.node, l.from.port, 'out'), b = this.socketEl(l.to.node, l.to.port, 'in');
      if (!a || !b) continue;
      connected.add(a); connected.add(b);
      const d = Editor.wirePath(this.sockPos(a), this.sockPos(b));
      const src = this.G.nodes.find((n) => n.id === l.from.node);
      const color = CATEGORIES[TYPES[src.type].cat].color;
      const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      g.setAttribute('class', `link ${a.dataset.type}${/^[pm]:/.test(l.to.port) ? ' mod' : ''}${this.selLink === l.id ? ' selected' : ''}`);
      g.dataset.id = l.id;
      g.style.setProperty('--c', color);
      g.innerHTML = `<path class="hit" d="${d}"/><path class="glow" d="${d}"/><path class="line" d="${d}"/><path class="flow" d="${d}"/>`;
      frag.appendChild(g);
    }
    this.linksG.replaceChildren(frag);
    this.el.querySelectorAll('.sock').forEach((s) => s.classList.toggle('linked', connected.has(s)));
  }

  // ------------------------------------------------------------ selection
  refreshSelection() {
    for (const [id, el] of this.nodeEls) el.classList.toggle('selected', this.sel.has(id));
    this.app.onSelection && this.app.onSelection();
  }
  select(ids, add = false) {
    if (!add) this.sel.clear();
    for (const id of ids) this.sel.add(id);
    this.selLink = null;
    this.refreshSelection();
    this.drawLinks();
  }

  // ------------------------------------------------------------ interaction
  _bind() {
    const el = this.el;
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const prow = e.target.closest('.node .row.param');
      if (prow && !prow.classList.contains('knob')) { const n = this.G.nodes.find((x) => x.id === prow.closest('.node').dataset.id); if (n) this.paramMenu(e.clientX, e.clientY, n, prow.dataset.key); return; }
      if (e.target.closest('.node')) return;
      this.app.openAddMenu(e.clientX, e.clientY);
    });
    el.addEventListener('dblclick', (e) => {
      if (e.target === el || e.target.classList.contains('world') || e.target.closest('.wires') && !e.target.closest('.link')) this.app.openAddMenu(e.clientX, e.clientY);
    });
    el.addEventListener('wheel', (e) => {
      if (e.target.closest('.node select')) return;
      e.preventDefault();
      const mouseish = e.deltaMode === 1 || (Math.abs(e.deltaY) >= 50 && e.deltaX === 0 && Number.isInteger(e.deltaY));
      if (e.ctrlKey || mouseish) this.zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)));
      else { this.P.view.x -= e.deltaX; this.P.view.y -= e.deltaY; this.applyView(); }
    }, { passive: false });
    el.addEventListener('pointerdown', (e) => this._down(e));
  }

  _down(e) {
    if (e.target.closest('input,select,button')) return;
    const sock = e.target.closest('.sock');
    const head = e.target.closest('.node header');
    const node = e.target.closest('.node');
    const link = e.target.closest('.link');
    if (e.button === 1 || (e.button === 0 && e.altKey && !sock)) return this._pan(e);
    if (e.button !== 0) return;
    if (sock) return this._wire(e, sock);
    if (link) {
      this.selLink = link.dataset.id; this.sel.clear(); this.refreshSelection(); this.drawLinks();
      return;
    }
    if (node) {
      const id = node.dataset.id;
      if (!head && e.target.closest('.widget')) { if (!this.sel.has(id)) this.select([id], e.shiftKey); return; }
      if (e.shiftKey || e.ctrlKey || e.metaKey) { this.sel.has(id) ? this.sel.delete(id) : this.sel.add(id); this.selLink = null; this.refreshSelection(); this.drawLinks(); }
      else if (!this.sel.has(id)) this.select([id]);
      node.parentElement.appendChild(node); // bring to front
      return this._drag(e);
    }
    if (e.shiftKey || e.ctrlKey || e.metaKey) return this._box(e);
    this.select([]);
    this._pan(e);
  }

  _pan(e) {
    e.preventDefault();
    const v = this.P.view, x0 = e.clientX, y0 = e.clientY, vx = v.x, vy = v.y;
    this.el.classList.add('panning');
    // touch: holding still on empty canvas opens the add menu (iOS never sends contextmenu;
    // on Android both fire and openAddMenu just reopens in place)
    let hold = e.pointerType === 'touch' && setTimeout(() => this.app.openAddMenu(x0, y0), 550);
    const mv = (ev) => {
      if (hold && Math.hypot(ev.clientX - x0, ev.clientY - y0) > 8) { clearTimeout(hold); hold = 0; }
      v.x = vx + ev.clientX - x0; v.y = vy + ev.clientY - y0; this.applyView();
    };
    const up = () => { clearTimeout(hold); window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up); this.el.classList.remove('panning'); this.app.saveSoon(); };
    window.addEventListener('pointercancel', up);
    window.addEventListener('pointermove', mv);
    window.addEventListener('pointerup', up);
  }

  _drag(e) {
    e.preventDefault();
    const z = this.P.view.zoom, x0 = e.clientX, y0 = e.clientY;
    const moving = this.G.nodes.filter((n) => this.sel.has(n.id)).map((n) => ({ n, x: n.x, y: n.y, el: this.nodeEls.get(n.id) }));
    let moved = false;
    const mv = (ev) => {
      const dx = (ev.clientX - x0) / z, dy = (ev.clientY - y0) / z;
      if (!moved && Math.hypot(dx, dy) < 2) return;
      moved = true;
      const snap = !ev.altKey;
      for (const m of moving) {
        m.n.x = snap ? Math.round((m.x + dx) / 12) * 12 : Math.round(m.x + dx);
        m.n.y = snap ? Math.round((m.y + dy) / 12) * 12 : Math.round(m.y + dy);
        m.el.style.transform = `translate(${m.n.x}px,${m.n.y}px)`;
      }
      this.drawLinks();
    };
    const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); if (moved) this.app.commit(); };
    window.addEventListener('pointermove', mv);
    window.addEventListener('pointerup', up);
  }

  _box(e) {
    const r = this.el.getBoundingClientRect(), x0 = e.clientX, y0 = e.clientY;
    const base = new Set(this.sel);
    const b = this.boxEl;
    b.style.display = 'block';
    const mv = (ev) => {
      const x = Math.min(x0, ev.clientX), y = Math.min(y0, ev.clientY), w = Math.abs(ev.clientX - x0), h = Math.abs(ev.clientY - y0);
      Object.assign(b.style, { left: x - r.left + 'px', top: y - r.top + 'px', width: w + 'px', height: h + 'px' });
      this.sel = new Set(base);
      for (const [id, nel] of this.nodeEls) {
        const q = nel.getBoundingClientRect();
        if (q.right > x && q.left < x + w && q.bottom > y && q.top < y + h) this.sel.add(id);
      }
      this.refreshSelection();
    };
    const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); b.style.display = 'none'; };
    window.addEventListener('pointermove', mv);
    window.addEventListener('pointerup', up);
  }

  _wire(e, sock) {
    e.preventDefault();
    e.stopPropagation();
    let from; // {node, port, type, el}
    let detached = null;
    if (sock.dataset.dir === 'out') from = { node: sock.dataset.node, port: sock.dataset.port, type: sock.dataset.type, el: sock };
    else {
      // pick up the newest wire on this input, if any
      const ls = this.G.links.filter((l) => l.to.node === sock.dataset.node && l.to.port === sock.dataset.port);
      if (!ls.length) {
        // dragging backwards from an empty input: find an output to feed it
        from = { node: sock.dataset.node, port: sock.dataset.port, type: sock.dataset.type, el: sock, reverse: true, param: sock.dataset.param === '1' };
      } else {
        detached = ls[ls.length - 1];
        this.G.links = this.G.links.filter((l) => l !== detached);
        const src = this.socketEl(detached.from.node, detached.from.port, 'out');
        from = { node: detached.from.node, port: detached.from.port, type: src.dataset.type, el: src };
        this.drawLinks();
      }
    }
    const a = this.sockPos(from.el);
    const color = CATEGORIES[TYPES[this.G.nodes.find((n) => n.id === from.node).type].cat].color;
    this.dragWire.style.setProperty('--c', color);
    this.dragWire.setAttribute('class', 'drag-wire on ' + from.type);
    this.el.classList.add('wiring', 'wiring-' + from.type, from.reverse ? 'wiring-rev' : 'wiring-fwd');
    if (from.param) this.el.classList.add('wiring-param');
    let target = null;
    const mv = (ev) => {
      const p = this.toWorld(ev.clientX, ev.clientY);
      const hit = document.elementFromPoint(ev.clientX, ev.clientY);
      const s = hit && hit.closest && hit.closest('.sock');
      target = null;
      this.el.querySelectorAll('.sock.hover').forEach((x) => x.classList.remove('hover'));
      const okType = s && wireFits(from, s);
      if (s && okType && s.dataset.node !== from.node && s.dataset.dir === (from.reverse ? 'out' : 'in')) { target = s; s.classList.add('hover'); }
      const b = target ? this.sockPos(target) : p;
      this.dragWire.setAttribute('d', from.reverse ? Editor.wirePath(b, a) : Editor.wirePath(a, b));
    };
    const up = (ev) => {
      window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up);
      this.dragWire.setAttribute('class', 'drag-wire'); this.dragWire.setAttribute('d', '');
      this.el.classList.remove('wiring', 'wiring-audio', 'wiring-notes', 'wiring-buffer', 'wiring-any', 'wiring-ctl', 'wiring-param', 'wiring-rev', 'wiring-fwd');
      this.el.querySelectorAll('.sock.hover').forEach((x) => x.classList.remove('hover'));
      if (target) {
        const f = from.reverse ? { node: target.dataset.node, port: target.dataset.port } : { node: from.node, port: from.port };
        const t = from.reverse ? { node: from.node, port: from.port } : { node: target.dataset.node, port: target.dataset.port };
        this.app.connect(f, t, false, detached ? { range: detached.range, was: detached.to } : {});
      } else if (!detached && from.type !== 'any' && from.type !== 'ctl' && ev.target.closest && !ev.target.closest('.node')) {
        // dropped on empty canvas: offer to create a node and connect it
        this.app.openAddMenu(ev.clientX, ev.clientY, { from, });
        this.app.structureChanged();
      } else {
        if (detached && this.isKnobLink(detached)) this.bakeKnobLinks([detached]);
        this.app.structureChanged(); // a detached wire was dropped: it stays removed
      }
    };
    window.addEventListener('pointermove', mv);
    window.addEventListener('pointerup', up);
    mv(e);
  }

  // ------------------------------------------------------------ groups
  renderCrumbs() {
    const parts = [{ label: this.P.name || 'Project', depth: 0 }, ...this.path.map((g, i) => ({ label: g.params.name || 'Group', depth: i + 1, mod: !!g.module }))];
    // editing anywhere below a module instance edits the module: say so, and how far it reaches
    const owner = [...this.path].reverse().find((g) => g.module);
    const def = owner && this.P.modules[owner.module];
    const note = def ? `<span class="mod-note" title="Edits here change every copy of this module. Select a copy and pick Make unique to edit just that one.">Module “${escapeHtml(def.name)}” · ${instancesOf(this.P, owner.module).length} cop${instancesOf(this.P, owner.module).length === 1 ? 'y' : 'ies'} · edits change all</span>` : '';
    this.crumbs.innerHTML = parts.map((p, i) => `<button data-d="${p.depth}" class="${i === parts.length - 1 ? 'cur' : ''}${p.mod ? ' mod' : ''}">${escapeHtml(p.label)}</button>`).join('<span>›</span>') + note;
    this.crumbs.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => this.goTo(+b.dataset.d)));
    this.crumbs.style.display = this.path.length ? '' : 'none';
  }
  goTo(depth) {
    if (depth === this.path.length) return;
    this.path.length = depth;
    this.sel.clear(); this.selLink = null;
    this.render();
    requestAnimationFrame(() => this.frameAll());
  }
  enter(n) {
    if (n.type !== 'group') return;
    this.path.push(n);
    this.sel.clear(); this.selLink = null;
    this.render();
    requestAnimationFrame(() => this.frameAll());
  }
  exit() { if (this.path.length) this.goTo(this.path.length - 1); }
  /** Re-find the open groups after the project object was replaced (undo, load). */
  reresolvePath() {
    const ids = this.path.map((g) => g.id), path = [];
    let G = this.P;
    for (const id of ids) { const g = G.nodes.find((n) => n.id === id && n.type === 'group'); if (!g) break; path.push(g); G = g.data; }
    this.path = path;
  }

  /** Collapse the selection into a Group node (Ctrl+G). */
  groupSelection() {
    const G = this.G, parent = this.parent;
    const sel = G.nodes.filter((n) => this.sel.has(n.id) && !TYPES[n.type].internal);
    if (!sel.length) return;
    const ids = new Set(sel.map((n) => n.id));
    if (G.links.some((l) => ids.has(l.to.node) && !ids.has(l.from.node) && G.nodes.some((n) => n.id === l.from.node && n.type === 'group_ctl')))
      return this.app.toast('A knob of this group drives some of these nodes: remove those knob wires first (a knob can’t reach into a new group)', 'err');
    const before = nodeIndex(this.P);
    const byId = new Map(G.nodes.map((n) => [n.id, n]));
    const inner = G.links.filter((l) => ids.has(l.from.node) && ids.has(l.to.node));
    const inbound = G.links.filter((l) => !ids.has(l.from.node) && ids.has(l.to.node));
    const outbound = G.links.filter((l) => ids.has(l.from.node) && !ids.has(l.to.node));
    const xs = sel.map((n) => n.x), ys = sel.map((n) => n.y);
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2;
    const group = makeNode('group', cx, cy);
    group.params.name = 'Group';
    const gi = makeNode('group_in', Math.min(...xs) - 300, cy), go = makeNode('group_out', Math.max(...xs) + 300, cy);
    const data = { nodes: [gi, ...sel, go], links: [...inner], inputs: [], outputs: [], macros: [] };
    const ext = [];
    const inKeys = new Map();
    for (const l of inbound) {
      const k = l.from.node + ':' + l.from.port;
      if (!inKeys.has(k)) {
        const sock = inputsOf(byId.get(l.to.node), parent).find((s) => s.key === l.to.port) || { type: 'audio', label: 'In' };
        const key = 'i' + data.inputs.length;
        data.inputs.push({ key, type: sock.type, label: sock.label });
        inKeys.set(k, key);
        ext.push({ id: uid('l'), from: { ...l.from }, to: { node: group.id, port: key } });
      }
      data.links.push({ id: uid('l'), from: { node: gi.id, port: inKeys.get(k) }, to: { ...l.to } });
    }
    const outKeys = new Map();
    for (const l of outbound) {
      const k = l.from.node + ':' + l.from.port;
      if (!outKeys.has(k)) {
        const sock = outputsOf(byId.get(l.from.node), parent).find((s) => s.key === l.from.port) || { type: 'audio', label: 'Out' };
        const key = 'o' + data.outputs.length;
        data.outputs.push({ key, type: sock.type, label: sock.label });
        outKeys.set(k, key);
        data.links.push({ id: uid('l'), from: { ...l.from }, to: { node: go.id, port: key } });
      }
      ext.push({ id: uid('l'), from: { node: group.id, port: outKeys.get(k) }, to: { ...l.to } });
    }
    group.data = data;
    G.nodes = [...G.nodes.filter((n) => !ids.has(n.id)), group];
    G.links = [...G.links.filter((l) => !ids.has(l.from.node) && !ids.has(l.to.node)), ...ext];
    // tracks on (or inside) the grouped nodes follow them into the group, in every module copy
    tracksIntoGroup(this.P, before, sel, group.id);
    this.sel = new Set([group.id]);
    this.render();
    this.app.structureChanged();
  }

  /**
   * Where a group's outer wires live: [{graph, node}] for the group itself, or for every
   * instance of it when it is a linked module (a socket edit reaches them all).
   */
  holders(group) {
    if (group.module) return instancesOf(this.P, group.module);
    const out = [];
    forEachGraph(this.P, (g) => { if (g.nodes.includes(group)) out.push({ graph: g, node: group }); });
    return out;
  }

  // ------------------------------------------------------------ linked modules
  /** Module ids the open graph sits inside (placing one of these here would nest it in itself). */
  pathModules() { return this.path.filter((g) => g.module).map((g) => g.module); }
  canPlace(moduleId) { return this.pathModules().every((m) => m !== moduleId && !moduleContains(this.P, moduleId, m)); }

  /** Turn a plain group into a linked module (this node becomes its first instance). */
  makeModule(group) {
    if (group.module) return;
    const id = uid('m');
    this.P.modules[id] = { id, name: group.params.name || 'Module', rev: 1, graph: group.data };
    delete group.data;
    group.module = id;
    linkInstance(this.P, group);
    this.render();
    this.app.structureChanged();
    this.app.renderModules();
  }

  /** Detach one instance: it gets its own copy of the module's graph. */
  makeUnique(group) {
    if (!group.module) return;
    const g = copyGraph(this.P, group.data);
    delete group.data;
    delete group.module;
    group.data = g;
    this.render();
    this.app.structureChanged();
    this.app.renderModules();
  }

  /** A name no other group in the open graph has ("Guitar", "Guitar 2", …): copies' cues are named after it. */
  uniqueGroupName(base, skip = null) {
    const names = new Set(this.G.nodes.filter((n) => n.type === 'group' && n !== skip).map((n) => n.params.name));
    if (!names.has(base)) return base;
    for (let i = 2; ; i++) if (!names.has(`${base} ${i}`)) return `${base} ${i}`;
  }

  /** Drop a new instance of a module into the open graph. */
  addInstance(moduleId, at) {
    const def = this.P.modules[moduleId];
    if (!def) return null;
    if (!this.canPlace(moduleId)) { this.app.toast(`“${def.name}” can't go inside itself`, 'err'); return null; }
    const n = makeNode('group', at.x, at.y);
    n.params.name = this.uniqueGroupName(def.name);
    n.module = moduleId;
    linkInstance(this.P, n);
    this.G.nodes.push(n);
    this.addNodeEl(n);
    this.select([n.id]);
    this.app.structureChanged();
    this.app.renderModules();
    return n;
  }

  /**
   * Edit one of a group's sockets. dir: 'in' | 'out'. op: 'rename' (arg = label),
   * 'move' (arg = -1 | 1) or 'delete' (also drops the wires on both sides of it).
   */
  socketOp(group, dir, key, op, arg) {
    if (dir === 'macro') group.data.macros ||= [];
    const list = dir === 'in' ? group.data.inputs : dir === 'out' ? group.data.outputs : group.data.macros;
    const i = list.findIndex((s) => s.key === key);
    if (i < 0) return;
    if (op === 'rename') list[i].label = String(arg || '').trim() || list[i].label;
    else if (op === 'move') {
      const j = i + arg;
      if (j < 0 || j >= list.length) return;
      [list[i], list[j]] = [list[j], list[i]];
    } else if (op === 'delete' && dir === 'macro') {
      list.splice(i, 1);
      const d = group.data, ctl = d.nodes.find((n) => n.type === 'group_ctl');
      if (ctl) {
        const gone = d.links.filter((l) => l.from.node === ctl.id && l.from.port === key);
        const kv = knobValues(group);
        for (const l of gone) { const t = d.nodes.find((n) => n.id === l.to.node); this.bakeKnob(t, l.to.port, l.range || defaultRange(t, l.to.port), kv[key]); }
        d.links = d.links.filter((l) => !gone.includes(l));
      }
      for (const { graph: g, node: h } of this.holders(group)) {
        g.links = g.links.filter((l) => !(l.to.node === h.id && l.to.port === 'm:' + key));
        if (h.values) delete h.values[key];
      }
    } else if (op === 'delete') {
      list.splice(i, 1);
      const d = group.data;
      const rel = d.nodes.find((n) => n.type === (dir === 'in' ? 'group_in' : 'group_out'));
      if (rel) d.links = d.links.filter((l) => dir === 'in' ? !(l.from.node === rel.id && l.from.port === key) : !(l.to.node === rel.id && l.to.port === key));
      for (const { graph: g, node: h } of this.holders(group))
        g.links = g.links.filter((l) => dir === 'in' ? !(l.to.node === h.id && l.to.port === key) : !(l.from.node === h.id && l.from.port === key));
    }
    this.render();
    this.app.structureChanged();
  }

  /** Dissolve a group back into its parent graph (Ctrl+Shift+G). */
  ungroup(group) {
    const G = this.G;
    if (!group || group.type !== 'group') return;
    const isCtl = (id) => G.nodes.some((n) => n.id === id && n.type === 'group_ctl');
    const knobIn = G.links.filter((l) => l.to.node === group.id && l.to.port.startsWith('m:'));
    const lostMod = knobIn.filter((l) => !isCtl(l.from.node)).length;
    if (lostMod && !confirm(`${lostMod} wire${lostMod > 1 ? 's' : ''} into this group's knob sockets will be removed (the knobs go away with the group). Ungroup anyway?`)) return;
    const before = nodeIndex(this.P);
    const d = group.module ? copyGraph(this.P, group.data) : group.data; // never pull a module's own nodes out
    const gi = d.nodes.find((n) => n.type === 'group_in'), go = d.nodes.find((n) => n.type === 'group_out'), ctl = d.nodes.find((n) => n.type === 'group_ctl');
    const rewired = [];
    if (ctl) {
      // the knobs go away with the group: leave each driven parameter where its knob had it.
      // A knob an outer knob holds sits where that one puts it, and the outer knob takes
      // over its wires directly (ranges composed, so nothing moves).
      const kv = knobValues(group), pk = this.parent ? knobValues(this.parent) : {};
      for (const e of knobIn) if (isCtl(e.from.node) && pk[e.from.port] != null) kv[e.to.port.slice(2)] = knobValue(null, e.range || { min: 0, max: 1 }, pk[e.from.port]);
      for (const l of d.links) {
        if (l.from.node !== ctl.id || kv[l.from.port] == null) continue;
        const t = d.nodes.find((n) => n.id === l.to.node);
        if (!t) continue;
        const range = l.range || defaultRange(t, l.to.port);
        const spec = t.type === 'group' ? null : TYPES[t.type].params.find((p) => 'p:' + p.key === l.to.port);
        this.bakeKnob(t, l.to.port, range, kv[l.from.port]);
        for (const e of knobIn) if (isCtl(e.from.node) && e.to.port === 'm:' + l.from.port) {
          const o = e.range || { min: 0, max: 1 };
          rewired.push({ id: uid('l'), from: { ...e.from }, to: { ...l.to }, range: { min: knobValue(spec, range, o.min), max: knobValue(spec, range, o.max) } });
        }
      }
      d.links = d.links.filter((l) => l.from.node !== ctl.id);
    }
    const inner = d.nodes.filter((n) => n !== gi && n !== go && n !== ctl);
    // copies of one module (or pasted copies of a group) share inner ids: rename clashes
    const taken = new Set(G.nodes.filter((n) => n !== group).map((n) => n.id)), ren = new Map();
    for (const n of inner) if (taken.has(n.id)) { const id = uid('n'); ren.set(n.id, id); n.id = id; }
    if (ren.size) for (const l of d.links) { if (ren.has(l.from.node)) l.from = { ...l.from, node: ren.get(l.from.node) }; if (ren.has(l.to.node)) l.to = { ...l.to, node: ren.get(l.to.node) }; }
    for (const l of rewired) if (ren.has(l.to.node)) l.to = { ...l.to, node: ren.get(l.to.node) };
    const xs = inner.map((n) => n.x), ys = inner.map((n) => n.y);
    const ox = group.x - (Math.min(...xs, 0) + Math.max(...xs, 0)) / 2, oy = group.y - (Math.min(...ys, 0) + Math.max(...ys, 0)) / 2;
    for (const n of inner) { n.x = Math.round(n.x + ox); n.y = Math.round(n.y + oy); }
    // wires get fresh ids: copies of a module (or pasted groups) share theirs
    const links = [...d.links.filter((l) => (!gi || (l.from.node !== gi.id)) && (!go || l.to.node !== go.id)).map((l) => ({ ...l, id: uid('l') })), ...rewired];
    for (const e of G.links.filter((l) => l.to.node === group.id))
      for (const l of d.links.filter((x) => gi && x.from.node === gi.id && x.from.port === e.to.port)) links.push({ id: uid('l'), from: { ...e.from }, to: { ...l.to } });
    for (const e of G.links.filter((l) => l.from.node === group.id))
      for (const l of d.links.filter((x) => go && x.to.node === go.id && x.to.port === e.from.port)) links.push({ id: uid('l'), from: { ...l.from }, to: { ...e.to } });
    G.nodes = [...G.nodes.filter((n) => n !== group), ...inner];
    G.links = [...G.links.filter((l) => l.from.node !== group.id && l.to.node !== group.id), ...links];
    tracksOutOfGroup(this.P, before, group, ren); // tracks inside the group come out with its nodes
    this.sel = new Set(inner.map((n) => n.id));
    this.render();
    this.app.structureChanged();
  }

  // ------------------------------------------------------------ edit ops
  deleteSelection() {
    if (this.selLink) {
      const l = this.G.links.find((x) => x.id === this.selLink);
      if (l && this.isKnobLink(l)) this.bakeKnobLinks([l]);
      this.G.links = this.G.links.filter((l) => l.id !== this.selLink);
      this.selLink = null;
      this.app.structureChanged();
      return;
    }
    for (const n of this.G.nodes) if (this.sel.has(n.id) && TYPES[n.type].internal) this.sel.delete(n.id);
    if (!this.sel.size) return;
    const G = this.G;
    G.nodes = G.nodes.filter((n) => !this.sel.has(n.id));
    G.links = G.links.filter((l) => !this.sel.has(l.from.node) && !this.sel.has(l.to.node));
    pruneTracks(this.P); // tracks on deleted nodes (or inside deleted groups) go with them
    for (const id of this.sel) { const el = this.nodeEls.get(id); el && el.remove(); this.nodeEls.delete(id); this.widgets.delete(id); }
    this.sel.clear();
    this.refreshSelection();
    this.el.classList.toggle('is-empty', this.G.nodes.length === 0);
    this.app.structureChanged();
  }

  copy() {
    const nodes = this.G.nodes.filter((n) => this.sel.has(n.id) && !TYPES[n.type].internal);
    if (!nodes.length) return null;
    const ids = new Set(nodes.map((n) => n.id));
    const modules = {};
    for (const id of moduleDeps(this.P, nodes)) modules[id] = this.P.modules[id];
    return JSON.stringify({ nodes, links: this.G.links.filter((l) => ids.has(l.from.node) && ids.has(l.to.node)), modules });
  }

  paste(clip, at) {
    if (!clip) return;
    const raw = JSON.parse(clip);
    const { nodes, links } = normalizeGraph({ nodes: raw.nodes, links: raw.links }); // presets and drops are untrusted
    const modules = {};
    for (const [id, m] of Object.entries(raw.modules || {})) if (okModuleId(id) && m && m.graph) modules[id] = { ...m, id, name: String(m.name || 'Module'), graph: normalizeGraph(m.graph) };
    if (!nodes.length) return;
    // a clip from another project (or from before an edit) may carry a module id the project
    // uses for different contents: paste that one as a separate module
    const re = {};
    for (const [id, m] of Object.entries(modules)) {
      if (!okModuleId(id) || !m || !m.graph) { delete modules[id]; continue; }
      const have = moduleOf(this.P, id);
      if (have && canonGraph(have.graph) !== canonGraph(m.graph)) re[id] = uid('m');
    }
    if (Object.keys(re).length) {
      const fix = (ns) => { for (const n of ns) if (n.type === 'group') { if (n.module && re[n.module]) n.module = re[n.module]; else if (!n.module && n.data) fix(n.data.nodes); } };
      fix(nodes);
      for (const m of Object.values(modules)) fix(m.graph.nodes);
      for (const [o, nid] of Object.entries(re)) { modules[nid] = { ...modules[o], id: nid, libId: undefined, libRev: undefined, libSig: undefined }; delete modules[o]; }
    }
    // modules the clip needs: keep the project's own copy when it has one
    const used = moduleDeps({ modules: { ...modules, ...this.P.modules } }, nodes);
    const bad = used.find((id) => !this.canPlace(id));
    if (bad) return this.app.toast(`Can't paste “${(this.P.modules[bad] || modules[bad]).name}” inside itself`, 'err');
    let added = false;
    for (const id of used) if (!moduleOf(this.P, id) && modules[id]) { this.P.modules[id] = JSON.parse(JSON.stringify(modules[id])); added = true; }
    const map = new Map();
    const minX = Math.min(...nodes.map((n) => n.x)), minY = Math.min(...nodes.map((n) => n.y));
    const fresh = nodes.map((n) => {
      const c = JSON.parse(JSON.stringify(n));
      c.id = uid('n'); map.set(n.id, c.id);
      if (c.type === 'group' && c.module) c.params.name = this.uniqueGroupName(c.params.name || 'Group');
      c.x = at ? Math.round(at.x + n.x - minX) : n.x + 36; c.y = at ? Math.round(at.y + n.y - minY) : n.y + 36;
      return c;
    });
    this.G.nodes.push(...fresh);
    for (const l of links) this.G.links.push({ ...l, id: uid('l'), from: { node: map.get(l.from.node), port: l.from.port }, to: { node: map.get(l.to.node), port: l.to.port } });
    linkModules(this.P);
    for (const n of fresh) this.addNodeEl(n);
    if (added || used.length) this.app.renderModules();
    this.select(fresh.map((n) => n.id));
    this.app.structureChanged();
  }

  addNode(type, at, connectFrom) {
    const n = makeNode(type, at.x, at.y);
    if (type === 'output' || type === 'gs_out') n.params.name = this.app.uniqueCueName('cue');
    if (type === 'group') {
      const gi = makeNode('group_in', -300, 0), go = makeNode('group_out', 300, 0);
      n.data = { nodes: [gi, go], links: [], inputs: [], outputs: [], macros: [] };
    }
    this.G.nodes.push(n);
    this.addNodeEl(n);
    if (connectFrom) {
      const want = connectFrom.reverse ? 'out' : 'in';
      const list = want === 'out' ? outputsOf(n, this.parent) : inputsOf(n, this.parent);
      const s = list.find((x) => x.type === connectFrom.type);
      if (s) {
        if (connectFrom.reverse) this.app.connect({ node: n.id, port: s.key }, { node: connectFrom.node, port: connectFrom.port }, true);
        else this.app.connect({ node: connectFrom.node, port: connectFrom.port }, { node: n.id, port: s.key }, true);
      }
      // move so the connecting socket sits under the cursor rather than the node corner
      if (connectFrom.reverse) n.x -= (TYPES[type].width || 220);
      this.nodeEls.get(n.id).style.transform = `translate(${n.x}px,${n.y}px)`;
    }
    this.select([n.id]);
    this.app.structureChanged();
    return n;
  }
}

/** May a wire being dragged from `from` end on socket element `s`? Knob wires reach any parameter socket. */
function wireFits(from, s) {
  const st = s.dataset.type, ft = from.type;
  if (st === ft) return true;
  if (ft === 'ctl' || st === 'ctl') return from.reverse ? st === 'ctl' && !!from.param : ft === 'ctl' && s.dataset.param === '1';
  return (st === 'any') !== (ft === 'any');
}

/** A small menu at the pointer. items: [[label, fn | null (disabled)]]. */
export function popMenu(cx, cy, items) {
  document.querySelectorAll('.ctx-menu').forEach((m) => m.remove());
  const m = document.createElement('div');
  m.className = 'ctx-menu';
  for (const [label, fn] of items) {
    const b = document.createElement('button');
    b.textContent = label;
    b.disabled = !fn;
    b.addEventListener('click', () => { close(); fn && fn(); });
    m.appendChild(b);
  }
  document.body.appendChild(m);
  m.style.left = Math.max(8, Math.min(cx, innerWidth - m.offsetWidth - 8)) + 'px';
  m.style.top = Math.max(8, Math.min(cy, innerHeight - m.offsetHeight - 8)) + 'px';
  const away = (e) => { if (!m.contains(e.target)) close(); };
  const key = (e) => { if (e.key === 'Escape') close(); };
  function close() { m.remove(); window.removeEventListener('pointerdown', away, true); window.removeEventListener('keydown', key, true); }
  setTimeout(() => { window.addEventListener('pointerdown', away, true); window.addEventListener('keydown', key, true); }, 0);
}

function escapeHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]); }

// ---------------------------------------------------------------- widget painters

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

const WIDGETS = {
  steps(w) {
    const { g, W, H, n, cv } = w;
    const app = this.app;
    const LO = -12, HI = 24;
    const yOf = (semi) => H - 14 - ((semi - LO) / (HI - LO)) * (H - 22);
    let hover = -1, drag = null;
    w.draw = (play = -1) => {
      const steps = n.params.steps, cw = W / steps, color = CATEGORIES.seq.color;
      g.clearRect(0, 0, W, H);
      g.fillStyle = 'rgba(255,255,255,0.03)'; g.fillRect(0, 0, W, H);
      const y0 = yOf(0);
      for (let i = 0; i < steps; i++) {
        const s = n.data.steps[i], x = i * cw;
        if (i % 4 === 0) { g.fillStyle = 'rgba(255,255,255,0.04)'; g.fillRect(x, 0, cw * Math.min(4, steps - i), H - 10); }
        if (i === play) { g.fillStyle = 'rgba(255,181,71,0.18)'; g.fillRect(x, 0, cw, H - 10); }
        const y = yOf(s.semi);
        g.fillStyle = s.on ? color : 'rgba(255,255,255,0.10)';
        g.globalAlpha = s.on ? 0.35 + 0.65 * (s.vel ?? 1) : 1;
        const top = Math.min(y, y0 - 3), bot = Math.max(y, y0 + 3);
        roundRect(g, x + 2, top, cw - 4, bot - top, 2); g.fill();
        g.globalAlpha = 1;
        g.fillStyle = s.on ? color : 'rgba(255,255,255,0.15)';
        g.fillRect(x + 2, H - 7, cw - 4, 3);
      }
      g.strokeStyle = 'rgba(255,255,255,0.12)'; g.beginPath(); g.moveTo(0, y0 + 0.5); g.lineTo(W, y0 + 0.5); g.stroke();
      const show = drag ? drag.i : hover;
      if (show >= 0 && show < steps) {
        const s = n.data.steps[show];
        g.fillStyle = '#fff'; g.font = '600 10px Inter, sans-serif'; g.textAlign = 'center';
        const tx = clamp(show * cw + cw / 2, 18, W - 18);
        g.fillText(noteName(n.params.root + s.semi), tx, 10);
      }
    };
    let lastPlay = -2;
    w.live = () => {
      const eng = app.engine;
      if (!eng.playing || !eng.graph || !app.isActive(n.params)) { if (lastPlay !== -1) { lastPlay = -1; w.draw(); } return; }
      const sd = (60 / app.project.bpm) * parseFloat(n.params.rate);
      const k = Math.floor(eng.position() / sd + 1e-6) % n.params.steps;
      if (k !== lastPlay) { lastPlay = k; w.draw(k); }
    };
    const idx = (e) => { const r = cv.getBoundingClientRect(); return clamp(Math.floor(((e.clientX - r.left) / r.width) * n.params.steps), 0, n.params.steps - 1); };
    cv.addEventListener('pointermove', (e) => { if (!drag) { hover = idx(e); w.draw(lastPlay); } });
    cv.addEventListener('pointerleave', () => { hover = -1; w.draw(lastPlay); });
    cv.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      cv.setPointerCapture(e.pointerId);
      const i = idx(e), s = n.data.steps[i];
      if (e.ctrlKey || e.metaKey) { s.semi = 0; w.draw(); app.commit(); return; }
      drag = { i, y: e.clientY, semi: s.semi, moved: false, paint: !s.on };
      const mv = (ev) => {
        const dy = ev.clientY - drag.y;
        const j = idx(ev);
        if (j !== drag.i && !drag.moved) {
          // horizontal paint: toggle steps along the stroke to the stroke's starting state
          n.data.steps[j].on = drag.paint; drag.painting = true; w.draw(); return;
        }
        if (drag.painting) { n.data.steps[j].on = drag.paint; w.draw(); return; }
        if (!drag.moved && Math.abs(dy) < 4) return;
        drag.moved = true; s.on = true;
        s.semi = clamp(Math.round(drag.semi - dy / 4), LO, HI);
        w.draw();
      };
      const up = () => {
        cv.removeEventListener('pointermove', mv); cv.removeEventListener('pointerup', up);
        if (!drag.moved && !drag.painting) s.on = !s.on;
        drag = null; w.draw(); app.commit();
      };
      cv.addEventListener('pointermove', mv);
      cv.addEventListener('pointerup', up);
    });
    cv.title = 'Click: toggle · drag ↕: pitch · drag ↔: paint · Ctrl+click: reset pitch';
    w.draw();
  },

  roll(w, wrap) {
    const { g, W, H, n, cv } = w;
    const app = this.app;
    const btn = document.createElement('button');
    btn.className = 'mini-btn'; btn.textContent = 'Edit notes';
    btn.addEventListener('pointerdown', (e) => e.stopPropagation());
    btn.addEventListener('click', () => app.openPianoRoll(n));
    wrap.appendChild(btn);
    cv.addEventListener('dblclick', (e) => { e.stopPropagation(); app.openPianoRoll(n); });
    w.draw = (pos = -1) => {
      g.clearRect(0, 0, W, H);
      g.fillStyle = 'rgba(255,255,255,0.03)'; g.fillRect(0, 0, W, H);
      const len = n.params.length, notes = n.data.notes;
      for (let b = 0; b < len; b += 4) { g.fillStyle = 'rgba(255,255,255,0.04)'; if ((b / 4) % 2 === 0) g.fillRect((b / len) * W, 0, (4 / len) * W, H); }
      if (notes.length) {
        let lo = Math.min(...notes.map((x) => x.n)) - 2, hi = Math.max(...notes.map((x) => x.n)) + 2;
        if (hi - lo < 12) { const c = (hi + lo) / 2; lo = c - 6; hi = c + 6; }
        g.fillStyle = CATEGORIES.seq.color;
        for (const x of notes) {
          if (x.s >= len) continue;
          const y = H - ((x.n - lo) / (hi - lo)) * H;
          roundRect(g, (x.s / len) * W, y - 2, Math.max(2, (x.l / len) * W - 1), 4, 1.5); g.fill();
        }
      } else { g.fillStyle = 'rgba(255,255,255,0.3)'; g.font = '11px Inter'; g.textAlign = 'center'; g.fillText('empty clip — double-click to edit', W / 2, H / 2 + 4); }
      if (pos >= 0) { g.fillStyle = '#fff'; g.fillRect(pos * W, 0, 1, H); }
    };
    w.live = () => {
      const eng = app.engine;
      if (!eng.playing || !app.isActive(n.params)) { if (w._p !== -1) { w._p = -1; w.draw(); } return; }
      const clip = (n.params.length * 60) / app.project.bpm;
      w._p = (eng.position() % clip) / clip; w.draw(w._p);
    };
    w.draw();
  },

  wave(w, wrap) {
    const { g, W, H, n, cv } = w;
    const app = this.app;
    w.draw = () => {
      g.clearRect(0, 0, W, H);
      g.fillStyle = 'rgba(255,255,255,0.03)'; g.fillRect(0, 0, W, H);
      const buf = app.engine.buffers.get(n.params.sample);
      if (!buf) {
        g.fillStyle = 'rgba(255,255,255,0.35)'; g.font = '11px Inter'; g.textAlign = 'center';
        g.fillText('drop an audio file here', W / 2, H / 2 + 4); return;
      }
      drawWave(g, buf, W, H, CATEGORIES.source.color, n.params.reverse);
      if (n.type === 'granular') {
        const x = n.params.position * W, sw = n.params.spray * W * 0.5;
        g.fillStyle = 'rgba(255,255,255,0.12)'; g.fillRect(x - sw, 0, sw * 2, H);
        g.fillStyle = '#fff'; g.fillRect(x, 0, 1.5, H);
      } else {
        const st = Math.min(1, n.params.start / buf.duration);
        if (st > 0) { g.fillStyle = 'rgba(0,0,0,0.45)'; g.fillRect(0, 0, st * W, H); }
        const meta = app.project.samples.find((x) => x.id === n.params.sample);
        if (meta && meta.slices) { g.fillStyle = 'rgba(255,181,71,0.85)'; for (const t of meta.slices) g.fillRect((t / buf.duration) * W, 0, 1, H); }
      }
      g.fillStyle = 'rgba(255,255,255,0.55)'; g.font = '10px "JetBrains Mono", monospace'; g.textAlign = 'right';
      g.fillText(buf.duration.toFixed(2) + 's', W - 4, H - 4);
    };
    wrap.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); wrap.classList.add('drop'); });
    wrap.addEventListener('dragleave', () => wrap.classList.remove('drop'));
    wrap.addEventListener('drop', async (e) => {
      e.preventDefault(); e.stopPropagation(); wrap.classList.remove('drop');
      const sid = e.dataTransfer.getData('application/x-nodeaudio-sample');
      if (sid) { app.setParam(n, 'sample', sid); app.commit(); this.syncNode(n); return; }
      const f = [...e.dataTransfer.files].find((x) => x.type.startsWith('audio') || /\.(wav|mp3|ogg|flac|m4a|aiff?)$/i.test(x.name));
      if (f) { const s = await app.importSample(f); if (s) { app.setParam(n, 'sample', s.id); app.commit(); this.syncNode(n); } }
    });
    w.draw();
  },

  adsr(w) {
    const { g, W, H, n } = w;
    w.draw = () => {
      const P = n.params;
      g.clearRect(0, 0, W, H);
      g.fillStyle = 'rgba(255,255,255,0.03)'; g.fillRect(0, 0, W, H);
      const tw = (x) => Math.log(1 + x * 40);
      const a = tw(P.a), d = tw(P.d), h = tw(Math.max(0.05, P.hold - P.a - P.d)) * 0.6, r = tw(P.r);
      const tot = a + d + h + r, sx = (W - 8) / tot, top = 6, bot = H - 4, sy = bot - top;
      const x1 = 4 + a * sx, x2 = x1 + d * sx, x3 = x2 + h * sx, x4 = x3 + r * sx;
      const sus = bot - P.s * sy;
      g.beginPath(); g.moveTo(4, bot);
      g.quadraticCurveTo(4 + a * sx * 0.3, top, x1, top);
      g.quadraticCurveTo(x1 + d * sx * 0.15, sus, x2, sus);
      g.lineTo(x3, sus);
      g.quadraticCurveTo(x3 + r * sx * 0.15, bot, x4, bot);
      const c = CATEGORIES.mod.color;
      g.strokeStyle = c; g.lineWidth = 1.6; g.stroke();
      g.lineTo(4, bot); g.closePath();
      const grad = g.createLinearGradient(0, top, 0, bot); grad.addColorStop(0, c + '55'); grad.addColorStop(1, c + '00');
      g.fillStyle = grad; g.fill();
    };
    w.draw();
  },

  filter(w) {
    const { g, W, H, n } = w;
    const N = 120;
    const freqs = new Float32Array(N), mag = new Float32Array(N), ph = new Float32Array(N);
    for (let i = 0; i < N; i++) freqs[i] = 20 * Math.pow(1000, i / (N - 1));
    w.draw = () => {
      if (!respCtx) respCtx = new OfflineAudioContext(1, 1, 44100);
      const f = respCtx.createBiquadFilter();
      const P = n.params;
      f.type = P.type; f.frequency.value = P.cutoff; f.Q.value = P.q; f.gain.value = P.gain;
      f.getFrequencyResponse(freqs, mag, ph);
      const k = parseInt(P.slope, 10) || 1;
      g.clearRect(0, 0, W, H);
      g.fillStyle = 'rgba(255,255,255,0.03)'; g.fillRect(0, 0, W, H);
      g.strokeStyle = 'rgba(255,255,255,0.06)';
      for (const hz of [100, 1000, 10000]) { const x = (Math.log(hz / 20) / Math.log(1000)) * W; g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke(); }
      const yOf = (m) => { const db = 20 * Math.log10(Math.max(1e-5, Math.pow(m, k))); return H / 2 - (db / 30) * (H / 2); };
      g.beginPath();
      for (let i = 0; i < N; i++) { const x = (i / (N - 1)) * W, y = clamp(yOf(mag[i]), 0, H); i ? g.lineTo(x, y) : g.moveTo(x, y); }
      const c = CATEGORIES.fx.color;
      g.strokeStyle = c; g.lineWidth = 1.6; g.stroke();
      g.lineTo(W, H); g.lineTo(0, H); g.closePath();
      const grad = g.createLinearGradient(0, 0, 0, H); grad.addColorStop(0, c + '44'); grad.addColorStop(1, c + '00');
      g.fillStyle = grad; g.fill();
    };
    w.draw();
  },

  scope(w) {
    const { W, H, n, cv } = w;
    const app = this.app;
    const viz = new Viz(cv, { compact: true });
    viz.fit(W, H);
    cv.title = 'Double-click to open in the Visualizer panel';
    cv.addEventListener('dblclick', (e) => { e.stopPropagation(); app.openVisualizer(n.params); });
    w.draw = () => { viz.setMode(n.params.mode === 'spectrum' ? 'bars' : n.params.mode); viz.frame(app.engine.vizSource(n.params, this.fid(n))); };
    w.live = () => w.draw();
    w.draw();
  },

  group(w, wrap) {
    const { n, cv } = w;
    cv.remove();
    wrap.classList.add('w-output-bar');
    wrap.innerHTML = `<button class="mini-btn">Enter ▸</button><span class="info"></span>`;
    const b = wrap.querySelector('button');
    b.addEventListener('pointerdown', (e) => e.stopPropagation());
    b.addEventListener('click', () => this.enter(n));
    w.draw = () => { wrap.querySelector('.info').textContent = `${n.data.nodes.filter((x) => !TYPES[x.type].internal).length} nodes · Tab to enter`; };
    w.draw();
  },

  wavetable(w) {
    const { g, W, H, n } = w;
    const app = this.app;
    w.draw = () => {
      g.clearRect(0, 0, W, H);
      g.fillStyle = 'rgba(255,255,255,0.03)'; g.fillRect(0, 0, W, H);
      const shape = wavetablePreview(n.params, app.engine.buffers, 160);
      const c = CATEGORIES.source.color;
      for (let f = 0; f < 3; f++) {
        // ghost frames either side of the current position give a sense of the morph
        const p = Math.min(1, Math.max(0, n.params.position + (f - 1) * 0.15));
        const s = f === 1 ? shape : wavetablePreview({ ...n.params, position: p }, app.engine.buffers, 160);
        g.beginPath();
        for (let i = 0; i < s.length; i++) { const x = (i / (s.length - 1)) * W, y = H / 2 - s[i] * (H / 2 - 4); i ? g.lineTo(x, y) : g.moveTo(x, y); }
        g.strokeStyle = f === 1 ? c : 'rgba(63,216,255,0.18)'; g.lineWidth = f === 1 ? 1.6 : 1; g.stroke();
      }
    };
    w.draw();
  },

  gscue(w, wrap) {
    const { g, W, H, n, cv } = w;
    const app = this.app;
    const bar = document.createElement('div');
    bar.className = 'w-btns';
    bar.innerHTML = `<button class="mini-btn play">▶</button><button class="mini-btn code">GDScript</button><span class="info"></span>`;
    wrap.appendChild(bar);
    bar.querySelectorAll('button').forEach((b) => b.addEventListener('pointerdown', (e) => e.stopPropagation()));
    const fid = this.fid(n);
    bar.querySelector('.play').addEventListener('click', () => app.auditionCue(fid));
    bar.querySelector('.code').addEventListener('click', () => app.showCueCode(fid));
    w.draw = () => {
      g.clearRect(0, 0, W, H);
      g.fillStyle = 'rgba(0,0,0,0.2)'; g.fillRect(0, 0, W, H);
      let data;
      try { data = app.bakeCue(fid); } catch (e) { data = null; }
      if (!data || data.length < 2) { g.fillStyle = 'rgba(255,255,255,0.35)'; g.font = '11px Inter'; g.textAlign = 'center'; g.fillText('connect a Synth.* chain', W / 2, H / 2 + 4); bar.querySelector('.info').textContent = ''; return; }
      const fake = { getChannelData: () => data };
      drawWave(g, fake, W, H, CATEGORIES.gsynth.color);
      bar.querySelector('.info').textContent = (data.length / 22050).toFixed(3) + 's';
    };
    w.draw();
  },

  output(w, wrap) {
    const { g, W, H, n, cv } = w;
    const app = this.app;
    cv.remove();
    wrap.classList.add('w-output-bar');
    wrap.innerHTML = `
      <button class="mini-btn solo" title="Play only this cue">▶ Solo</button>
      <button class="mini-btn exp" title="Render this cue to WAV">⤓ WAV</button>
      <span class="info"></span>`;
    const solo = wrap.querySelector('.solo');
    wrap.querySelectorAll('button').forEach((b) => b.addEventListener('pointerdown', (e) => e.stopPropagation()));
    const fid = this.fid(n);
    solo.addEventListener('click', () => app.toggleSolo(fid));
    wrap.querySelector('.exp').addEventListener('click', () => app.exportOne(fid));
    w.draw = () => {
      solo.classList.toggle('on', app.engine.playing && app.engine.solo === fid);
      const info = app.lastRender.get(fid);
      wrap.querySelector('.info').textContent = info ? `${info.seconds.toFixed(2)}s` + (isFinite(info.lufs) ? ` · ${info.lufs.toFixed(1)} LUFS` : '') : '';
    };
    w.draw();
  },
};

export function drawWave(g, buf, W, H, color, rev = false) {
  const d = buf.getChannelData(0), step = d.length / W;
  g.fillStyle = color;
  for (let x = 0; x < W; x++) {
    let lo = 1, hi = -1;
    const i0 = Math.floor((rev ? W - 1 - x : x) * step), i1 = Math.min(d.length, i0 + Math.max(1, Math.floor(step)));
    for (let i = i0; i < i1; i++) { const v = d[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
    const y0 = H / 2 - hi * (H / 2 - 2), y1 = H / 2 - lo * (H / 2 - 2);
    g.fillRect(x, y0, 1, Math.max(1, y1 - y0));
  }
}

function roundRect(g, x, y, w, h, r) {
  g.beginPath();
  g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
}
