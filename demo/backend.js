'use strict';
// 体験版用。server.py の代わりにブラウザの中だけで動き、データはこの端末にだけ残る。
{
  const KEY = 'zaiko-demo-1', pad = n => String(n).padStart(2, '0');
  const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const now = () => { const d = new Date(); return `${ymd(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
  const plus = n => { const d = new Date(); d.setDate(d.getDate() + n); return ymd(d); };
  const bad = (m, s = 400) => { throw Object.assign(Error(m), {status: s}); };
  const r3 = n => Math.round(n * 1000) / 1000;
  const num = (v, l, blank = true) => {
    if (v == null || String(v).trim() === '') return blank ? null : bad(l + 'を入力してください');
    const n = Number(v); return Number.isFinite(n) && n >= 0 && n <= 1e9 ? r3(n) : bad(l + 'は0以上の数字で入力してください');
  };
  function seed() {
    const rows = [
      ['○○フード', 'フード', '2kg', 'A社', '袋', 1850, -50, 2600, '受付棚', 6, 2, 10, 4, 190, 'A2311'], ['△△錠', '薬品', '100錠', 'B社', '箱', 3200, -50, 3500, '薬品庫', 2, 0, 5, 3, 100, 'B1042'],
      ['□□シロップ', '薬品', '100ml', 'C社', '本', 980, -67, 1200, '薬品庫', 12, 0, 15, 6, 12, 'C778'], ['療法食フード', '療法食', '1kg', 'A社', '袋', 2400, -50, 3300, '受付棚', 5, 1, 8, 5, 41, 'A0930'],
      ['フィラリア予防薬', '薬品', '10錠', 'D社', '箱', 4200, -80, 5600, '薬品庫', 8, 0, 10, 4, 280, 'D2210'], ['ノミ・マダニ駆除薬', '薬品', '3本入り', 'D社', '箱', 3600, -41, 4800, '薬品庫', 3, 0, 6, 6, 160, 'D0931'],
      ['点眼薬', '薬品', '15ml', 'E社', '本', 750, -142, 980, '冷蔵庫', 15, 0, 20, 10, -6, 'E551'], ['弾性包帯', '消耗品', '10巻', 'F社', '箱', 1100, -50, 1500, '倉庫', 20, 0, 25, 10, null, '']];
    const c = (kind, list) => list.map(name => ({kind, name, note: ''}));
    return {n: 0, id: 100, settings: {clinic: 'どうぶつ病院', thin_margin: '10', target_margin: '30', expiry_days: '30', cost_stale_days: '90', delivery_days: '3'},
      choices: [...c('staff', ['スタッフA', 'スタッフB']), ...c('category', ['薬品', 'フード', '療法食', '消耗品', 'その他']), ...c('location', ['薬品庫', '冷蔵庫', '受付棚', '倉庫', 'その他']), ...c('supplier', ['A社', 'B社', 'C社', 'D社', 'E社', 'F社'])],
      products: rows.map((r, i) => ({id: i + 1, code: 'No.' + String(i + 1).padStart(3, '0'), name: r[0], category: r[1], spec: r[2], supplier: r[3], unit: r[4], cost: r[5], cost_date: plus(r[6]), price: r[7], price_draft: null, location: r[8], stock: r[9], reserved: r[10], target: r[11], reorder: r[12], expiry: r[13] == null ? null : plus(r[13]), lot: r[14], checked_at: null, weekly: 1, active: 1, note: ''})),
      orders: [], moves: [], prices: [], stocktakes: [], lines: []};
  }
  let D; try { D = JSON.parse(localStorage[KEY]); } catch { } D ||= seed();
  try { localStorage.staff ||= 'スタッフA'; } catch { }
  const tokens = new Set(), copy = x => JSON.parse(JSON.stringify(x)), rev = () => 'demo-' + D.n;
  const P = id => D.products.find(p => p.id === +id) || bad('商品が見つかりません', 404);
  const open = id => D.orders.find(o => o.product_id === id && /box|ordered/.test(o.status));
  const cur = () => { const s = D.stocktakes.find(s => !s.closed_at); return s ? {...s, lines: D.lines.filter(l => l.stocktake_id === s.id)} : null; };
  const move = (p, staff, kind, after, note = '', delta) => { after = after == null ? null : r3(after); delta ??= after == null || p.stock == null ? null : r3(after - p.stock); D.moves.unshift({id: ++D.id, product_id: p.id, name: p.name, spec: p.spec, at: now(), staff, kind, delta, stock_after: after, note}); p.stock = after; };
  const log = (p, staff, field, v) => { if (p[field] !== v) D.prices.unshift({product_id: p.id, at: now(), staff, field, old: p[field], new: v}); };
  const clean = d => {
    const o = {};
    for (const [k, v] of Object.entries(d)) {
      if (/^(name|category|spec|supplier|unit|location|lot|note)$/.test(k)) o[k] = String(v || '').trim();
      else if (/^(cost|price|price_draft|reserved|target|reorder)$/.test(k)) o[k] = num(v, '数値');
      else if (/^(cost_date|expiry)$/.test(k)) o[k] = v || null;
      else if (/^(weekly|active)$/.test(k)) o[k] = v ? 1 : 0;
    }
    if ('reserved' in o) o.reserved ||= 0;
    if ('name' in o && !o.name) bad('商品名を入力してください');
    return o;
  };
  const need = t => tokens.has(t) || bad('この操作には院長PINが必要です', 403), one = p => ({products: [p]});
  const API = {
    'admin/login'(d) { if (d.pin !== '1234') bad('PINが違います(体験版は1234)', 403); const token = 't' + Math.random(); tokens.add(token); return {token, quiet: 1}; },
    'product/save'(d, staff, t) {
      const f = clean(d.fields); let p = d.id ? P(d.id) : null;
      if (!p) {
        if (D.products.some(x => x.active && x.name === f.name && x.spec === f.spec)) bad('同じ商品名・規格が登録されています');
        p = {id: ++D.id, code: 'No.' + String(D.products.length + 1).padStart(3, '0'), name: '', category: '', spec: '', supplier: '', unit: '', cost: null, cost_date: null, price: null, price_draft: null, location: '', stock: null, reserved: 0, target: null, reorder: null, expiry: null, lot: '', checked_at: null, weekly: 1, active: 1, note: ''};
        D.products.push(p);
      }
      if ('price' in f && p.price != null && f.price !== p.price) need(t);
      if (f.active === 0 && p.active && open(p.id)) bad('発注中の商品です。先に納品か取り消しをしてください');
      if ('cost' in f && f.cost !== p.cost && (!('cost_date' in f) || f.cost_date === p.cost_date)) f.cost_date = f.cost == null ? null : plus(0);
      for (const k of ['cost', 'price']) if (k in f) log(p, staff, k, f[k]);
      if ('price' in f && f.price !== p.price) f.price_draft = null;
      Object.assign(p, f); const s = d.id ? null : num(d.fields.stock, '在庫数'); if (s != null) move(p, staff, '登録', s);
      return one(p);
    },
    'stock/check'(d, staff) { const p = P(d.id), n = num(d.stock, '在庫数', false); move(p, staff, 'チェック', n); Object.assign(p, {checked_at: now()}, 'expiry' in d ? {expiry: d.expiry || null} : {}); return one(p); },
    'stock/move'(d, staff) { const p = P(d.id), n = num(d.qty, '数量', false); if (!n) bad('数量を入力してください'); if (p.stock == null) bad('先に在庫チェックで現在の在庫数を入れてください'); const a = p.stock + (d.kind === '入庫' ? n : -n); if (a < 0) bad(`在庫は ${p.stock} です。数が合わないときは在庫チェックで実数を入れてください`); move(p, staff, d.kind, a, d.note); return one(p); },
    'order/add'(d, staff) { if (open(P(d.id).id)) bad('すでに発注箱か納品待ちに入っています', 409); D.orders.push({id: ++D.id, product_id: d.id, status: 'box', qty: null, added_at: now(), added_by: staff, received_qty: 0}); },
    'order/place'(d, staff) {
      if (!d.items.length) bad('発注する商品を選んでください');
      for (const it of d.items) { const p = P(it.id); if (!num(it.qty, p.name + ' の発注数', false)) bad(p.name + ' の発注数を入力してください'); if (open(p.id)?.status === 'ordered') bad(p.name + ' は発注済みです', 409); }
      for (const it of d.items) { let o = open(it.id); if (!o) D.orders.push(o = {id: ++D.id, product_id: it.id, added_at: now(), added_by: staff, received_qty: 0}); Object.assign(o, {status: 'ordered', qty: num(it.qty, ''), ordered_at: now(), ordered_by: staff}); }
    },
    'order/cancel'(d) { const o = D.orders.find(o => o.id === d.id && /box|ordered/.test(o.status)) || bad('この発注はすでに処理されています', 409); o.status = 'cancelled'; },
    'order/receive'(d, staff) {
      const o = D.orders.find(o => o.id === d.id && o.status === 'ordered') || bad('この発注はすでに処理されています', 409), n = num(d.qty, '届いた数', false), p = P(o.product_id);
      if (!n) bad('届いた数を入力してください');
      const c = num(d.cost, '原価'); if (c != null) { log(p, staff, 'cost', c); p.cost = c; p.cost_date = plus(0); }
      if (!(d.expiry && p.stock && p.expiry && p.expiry <= d.expiry)) { if (d.expiry) p.expiry = d.expiry; if (d.lot) p.lot = d.lot; }
      move(p, staff, '納品', p.stock == null ? null : p.stock + n, '', n);
      const left = r3(o.qty - n); o.received_qty += n; if (d.wait_rest && left > 0) o.qty = left; else o.status = 'received'; return one(p);
    },
    'price/confirm'(d, staff, t) { need(t); const p = P(d.id), n = num(d.price, '販売価格', false); log(p, staff, 'price', n); p.price = n; p.price_draft = null; return one(p); },
    'stocktake/start'(d, staff) { if (cur()) bad('棚卸はすでに始まっています', 409); D.stocktakes.push({id: ++D.id, started_at: now(), started_by: staff, closed_at: null}); return {stocktake: cur()}; },
    'stocktake/count'(d, staff) {
      const s = cur() || bad('棚卸は終了しています', 409), p = P(d.id), n = num(d.actual, '実際の在庫数'), old = s.lines.find(l => l.product_id === p.id); let row = null;
      if (n != null || old) {
        const back = old && (old.theory == null ? null : p.stock - old.actual + old.theory);
        if (n != null) row = {stocktake_id: s.id, product_id: p.id, theory: old ? old.theory : p.stock, actual: n, cost: p.cost, at: now(), staff};
        move(p, staff, n == null ? '棚卸取消' : '棚卸', n == null ? back : old ? Math.max(0, p.stock + n - old.actual) : n);
        D.lines = D.lines.filter(l => l !== old); if (row) D.lines.push(row);
      }
      return {...one(p), line: {product_id: p.id, row}};
    },
    'stocktake/close'(d, staff) { const s = D.stocktakes.find(s => !s.closed_at) || bad('棚卸は終了しています', 409); s.closed_at = now(); s.closed_by = staff; return {stocktake: null}; },
    'settings/save'(d, staff, t) { need(t); for (const [k, v] of Object.entries(d.settings)) if (k in D.settings) D.settings[k] = k === 'clinic' ? v.trim() || bad('病院名を入力してください') : String(k.endsWith('margin') && num(v, '設定値', false) >= 100 ? bad('粗利率は100%未満で入力してください') : num(v, '設定値', false)); return {reload: true}; },
    'choice/save'(d) { const name = d.name.trim() || bad('名前を入力してください'), c = D.choices.find(c => c.kind === d.kind && c.name === name); c ? c.note = d.note || '' : D.choices.push({kind: d.kind, name, note: d.note || ''}); return {reload: true}; },
    'choice/delete'(d) { D.choices = D.choices.filter(c => c.kind !== d.kind || c.name !== d.name); return {reload: true}; }
  };
  const GET = {
    state: () => ({demo: true, rev: rev(), today: plus(0), settings: D.settings, pin_set: true, choices: D.choices, products: D.products, orders: D.orders.filter(o => /box|ordered/.test(o.status)), stocktake: cur(), moves: D.moves.slice(0, 8)}),
    rev: () => ({rev: rev(), today: plus(0)}),
    history: id => ({moves: D.moves.filter(m => m.product_id === id).slice(0, 50), prices: D.prices.filter(m => m.product_id === id), orders: []}),
    stocktakes: () => D.stocktakes.filter(s => s.closed_at).reverse().map(s => { const L = D.lines.filter(l => l.stocktake_id === s.id); return {...s, n: L.length, value: L.reduce((t, l) => t + l.actual * (l.cost || 0), 0), diff: L.reduce((t, l) => t + (l.theory == null ? 0 : (l.actual - l.theory) * (l.cost || 0)), 0)}; })
  };
  window.fetch = async (url, o) => {
    const [path, q] = url.slice(5).split('?'), before = copy(D);
    try {
      let out;
      if (!o) out = GET[path](+(q || '').slice(3));
      else {
        const d = JSON.parse(o.body); out = API[path](d, d.staff, o.headers['X-Admin']) || {};
        if (!out.quiet) { const prev = rev(); D.n++; out = {prev, rev: rev(), orders: GET.state().orders, ...out}; try { localStorage[KEY] = JSON.stringify(D); } catch { } }
      }
      out = copy(out); return {ok: true, status: 200, json: async () => out};
    } catch (e) { D = before; return {ok: false, status: e.status || 500, json: async () => ({error: e.message})}; }
  };
  document.getElementById('demo-reset').onclick = async () => { if (!await sure('入力した内容を消して、最初のサンプルに戻しますか?')) return; const n = D.n + 1; D = seed(); D.n = n; try { localStorage[KEY] = JSON.stringify(D); } catch { } await load(); await window.onDemoReset(); };
}
