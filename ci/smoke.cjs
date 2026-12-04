// Browser smoke test: serves the site, opens it in headless Chromium and checks that
// the app boots and the core editing flows run without a page error.
//
//   node ci/smoke.cjs            (needs `playwright` and its Chromium installed)
//
// Exits non-zero on any failed check, uncaught page error or console error.

const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.mp3': 'audio/mpeg' };

function serve() {
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    let file = path.normalize(path.join(ROOT, url));
    if (!file.startsWith(ROOT)) { res.writeHead(403).end(); return; }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' }).end(data);
    });
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server)));
}

async function main() {
  const server = await serve();
  const url = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('page error: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console error: ' + m.text()); });
  page.on('dialog', (d) => d.accept());

  const results = [];
  const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); };

  try {
    await page.goto(url);
    await page.waitForFunction(() => window.nodeaudio && window.nodeaudio.project && window.nodeaudio.project.nodes.length > 0, null, { timeout: 15000 });
    check('app boots with a starter graph', true);

    const r = await page.evaluate(async () => {
      const out = {};
      const { flatten } = await import('/js/engine.js');
      const proj = await import('/js/project.js');
      const app = window.nodeaudio, ed = app.editor, P = app.project;

      out.nodesRendered = document.querySelectorAll('#canvas .node, .node').length;
      const flat0 = flatten(P);
      out.flatNodes0 = flat0.nodes.length;

      // group one node that sits in the middle of a chain
      const l = P.links.find((x) => P.links.some((y) => y.from.node === x.to.node));
      ed.select([l.to.node]);
      ed.groupSelection();
      const g = P.nodes.find((n) => n.type === 'group');
      out.grouped = !!g;
      out.flatSame = flatten(P).nodes.length === out.flatNodes0;

      // turn it into a linked module and place a second instance
      ed.makeModule(g);
      const modId = g.module;
      out.module = !!modId && !!P.modules[modId];
      ed.addInstance(modId, { x: 40, y: 40 });
      out.instances = P.nodes.filter((n) => n.module === modId).length;
      out.sharedGraph = P.nodes.filter((n) => n.module === modId).every((n) => n.data === P.modules[modId].graph);

      // save / load round trip keeps modules linked and does not duplicate the graph
      const text = proj.serialize(P);
      const back = proj.migrate(JSON.parse(text));
      const inst = back.nodes.filter((n) => n.module === modId);
      out.roundTrip = inst.length === 2 && inst.every((n) => n.data === back.modules[modId].graph);
      out.noDupGraph = !JSON.parse(text).nodes.some((n) => n.module && n.data);

      // undo back to the start
      for (let i = 0; i < 10 && P.nodes.some((n) => n.type === 'group'); i++) { document.querySelector('#undo').click(); await new Promise((r) => setTimeout(r, 50)); }
      const P2 = app.project;
      out.undone = !P2.nodes.some((n) => n.type === 'group') && flatten(P2).nodes.length === out.flatNodes0;
      return out;
    });

    check('nodes render on the canvas', r.nodesRendered > 0, `${r.nodesRendered} nodes`);
    check('graph flattens', r.flatNodes0 > 0, `${r.flatNodes0} nodes`);
    check('group selection', r.grouped);
    check('grouping keeps the flattened graph', r.flatSame);
    check('make module', r.module);
    check('add a second instance', r.instances === 2, `${r.instances} instances`);
    check('instances share one graph', r.sharedGraph);
    check('save/load keeps modules linked', r.roundTrip);
    check('saved file has no duplicated module graphs', r.noDupGraph);
    check('undo restores the starting graph', r.undone);
  } catch (e) {
    check('smoke run', false, e.message);
  }

  for (const e of errors) check('no page errors', false, e);
  await browser.close();
  server.close();

  let failed = 0;
  for (const { name, ok, detail } of results) {
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
  }
  console.log(failed ? `\n${failed} check(s) failed` : `\nall ${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
