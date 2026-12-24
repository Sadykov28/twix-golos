// TWIX — голосование по QR. Без внешних библиотек: node server.js
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const qr = require('./qr.js');
const PORT = process.env.PORT || 3000, DATA = path.join(__dirname, 'data.json');
const file = n => fs.readFileSync(path.join(__dirname, n));
const PAGES = { '/': file('guest.html'), '/host': file('host.html'), '/screen': file('screen.html') };

const empty = () => ({ rev: 0, title: '', noms: [], open: false, view: { mode: 'qr', nom: '' }, votes: {} });
let S = empty(), pin = process.env.ADMIN_PIN || '';
try { const d = JSON.parse(fs.readFileSync(DATA, 'utf8')); S = clean(d.S); pin = pin || d.pin || ''; } catch {}
const tokens = new Set();
let fails = [], timer;
function changed() {
  S.rev = Math.max(S.rev + 1, Date.now());
  clearTimeout(timer);
  timer = setTimeout(() => fs.writeFile(DATA, JSON.stringify({ S, pin }), () => {}), 500);
}

const str = (v, n) => String(v ?? '').slice(0, n);
const ID = /^[a-z0-9]{4,40}$/;
function cleanNoms(a) {
  return (Array.isArray(a) ? a : []).slice(0, 30).filter(n => n && ID.test(n.id)).map(n => ({
    id: n.id, q: str(n.q, 140),
    opts: (Array.isArray(n.opts) ? n.opts : []).slice(0, 100).filter(o => o && ID.test(o.id)).map(o => ({ id: o.id, t: str(o.t, 80) }))
  }));
}
function cleanVotes(v, noms) { // голоса за удалённые варианты убираем
  const out = {};
  for (const n of noms) {
    const ok = new Set(n.opts.map(o => o.id)), m = out[n.id] = {};
    for (const [d, o] of Object.entries((v && v[n.id]) || {})) if (ID.test(d) && ok.has(o)) m[d] = o;
  }
  return out;
}
function clean(x) {
  const noms = cleanNoms(x.noms);
  return { rev: Number(x.rev) || 0, title: str(x.title, 120), noms, open: !!x.open, view: cleanView(x.view, noms), votes: cleanVotes(x.votes, noms) };
}
function cleanView(v, noms) {
  const mode = v && ['results', 'winner'].includes(v.mode) && noms.some(n => n.id === v.nom) ? v.mode : 'qr';
  return { mode, nom: mode === 'qr' ? '' : v.nom };
}
// гостям — только заполненные номинации и варианты
const live = () => S.noms.map(n => ({ id: n.id, q: n.q.trim(), opts: n.opts.filter(o => o.t.trim()) })).filter(n => n.opts.length);
const voters = () => { const s = new Set(); for (const m of Object.values(S.votes)) for (const d in m) s.add(d); return s.size; };

const cookieId = req => { const m = /(?:^|;\s*)did=([a-z0-9]{4,40})/.exec(req.headers.cookie || ''); return m && m[1]; };
const setId = (res, id) => res.setHeader('Set-Cookie', `did=${id}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax`);
const json = (res, code, o) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
const body = (req, max) => new Promise((ok, no) => {
  let b = [], n = 0;
  req.on('data', c => { n += c.length; if (n > max) { no(new Error('big')); req.destroy(); } else b.push(c); });
  req.on('end', () => { try { const o = JSON.parse(Buffer.concat(b).toString() || '{}'); ok(o && typeof o === 'object' ? o : {}); } catch (e) { no(e); } });
  req.on('error', no);
});
const same = (a, b) => { const h = x => crypto.createHash('sha256').update(x).digest(); return crypto.timingSafeEqual(h(a), h(b)); };

async function handle(req, res) {
  const u = new URL(req.url, 'http://x'), p = u.pathname.replace(/(.)\/$/, '$1');
  const post = req.method === 'POST';
  if (PAGES[p]) {
    if (p === '/' && !cookieId(req)) setId(res, crypto.randomBytes(12).toString('hex'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(PAGES[p]);
  }
  if (p === '/qr.svg') {
    const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0];
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
    return res.end(qr(`${proto}://${req.headers.host}/`));
  }

  if (p === '/api/guest' || (p === '/api/vote' && post)) {
    const b = post ? await body(req, 5000) : { d: u.searchParams.get('d') };
    const mine = [ID.test(b.d) ? b.d : null, cookieId(req)].filter(Boolean); // метка телефона хранится в двух местах
    const id = mine[0] || crypto.randomBytes(12).toString('hex');
    if (cookieId(req) !== id) setId(res, id);
    const voted = n => { for (const d of mine) if (S.votes[n] && Object.hasOwn(S.votes[n], d)) return S.votes[n][d]; return null; };
    let err;
    if (post) {
      const n = live().find(x => x.id === b.n), o = n && n.opts.find(x => x.id === b.o);
      if (!S.open) err = 'closed'; else if (!o) err = 'gone'; else if (voted(n.id)) err = 'already';
      else { (S.votes[n.id] ||= {})[id] = o.id; if (!mine.length) mine.push(id); changed(); }
    }
    return json(res, 200, { id, err, title: S.title, open: S.open, noms: live().map(n => ({ ...n, voted: voted(n.id) })) });
  }

  if (p === '/api/screen') {
    const out = { title: S.title, open: S.open, view: S.view, voters: voters(), qs: live().map(n => n.q) };
    const n = S.view.mode !== 'qr' && live().find(x => x.id === S.view.nom);
    if (n) {
      const c = {}; for (const o of Object.values(S.votes[n.id] || {})) c[o] = (c[o] || 0) + 1;
      out.q = n.q; out.rows = n.opts.map(o => ({ id: o.id, t: o.t, n: c[o.id] || 0 })).sort((a, b) => b.n - a.n);
      out.total = out.rows.reduce((s, r) => s + r.n, 0);
    } else out.view = { mode: 'qr', nom: '' };
    return json(res, 200, out);
  }

  if (p === '/api/login') {
    if (!post) return json(res, 200, { fresh: !pin });
    const b = await body(req, 1000), t = str(b.pin, 60);
    fails = fails.filter(x => x > Date.now() - 60000);
    if (fails.length >= 30) return json(res, 429, { err: 'wait' });
    if (!pin) { if (t.length < 4) return json(res, 400, { err: 'short' }); pin = t; changed(); if (!S.noms.length) S.rev = 0; }
    if (!same(t, pin)) { fails.push(Date.now()); return json(res, 403, { err: 'pin' }); }
    const token = crypto.randomBytes(24).toString('hex'); tokens.add(token);
    return json(res, 200, { token });
  }

  if (p.startsWith('/api/host')) {
    if (!tokens.has(req.headers['x-token'])) return json(res, 401, { err: 'auth' });
    if (post) {
      const b = await body(req, 5e6), a = p.slice(10);
      if (a === 'save') { S.title = str(b.title, 120); S.noms = cleanNoms(b.noms); S.votes = cleanVotes(S.votes, S.noms); S.view = cleanView(S.view, S.noms); }
      else if (a === 'open') S.open = !!b.open;
      else if (a === 'view') S.view = cleanView(b, S.noms);
      else if (a === 'reset') { S.votes = {}; S.view = { mode: 'qr', nom: '' }; }
      else if (a === 'new') { S = empty(); }
      else if (a === 'restore') { if (S.rev === 0) S = clean(b); } // после перезапуска сервера
      else return json(res, 404, {});
      changed();
    }
    return json(res, 200, S);
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Не найдено');
}
http.createServer((req, res) => handle(req, res).catch(() => { if (!res.headersSent) json(res, 400, { err: 'bad' }); else res.end(); }))
  .listen(PORT, () => console.log('Голосование TWIX: http://localhost:' + PORT + '/host'));
