'use strict';
const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const num = n => n == null ? '' : Number(n).toLocaleString('ja-JP', {maximumFractionDigits: 3});
const yen = n => n == null ? '—' : (n < 0 ? '−' : '') + '¥' + Math.abs(Math.round(n)).toLocaleString('ja-JP');
const day = s => s ? s.slice(0, 10).replaceAll('-', '/') : '—';
const when = s => s ? day(s) + ' ' + s.slice(11, 16) : '';
// 保存領域が使えないブラウザでも動くようにする
const store = (area => ({get: k => { try { return window[area][k] || ''; } catch { return ''; } }, set: (k, v) => { try { window[area][k] = v; } catch { } }}));
const local = store('localStorage'), session = store('sessionStorage');
let S, admin = session.get('admin'), F = {}, limit = 100, past = [];
const TABS = [['home', 'ホーム'], ['check', '数える'], ['order', '発注'], ['items', '商品'], ['more', 'その他']];
const UNDER = {use: 'home', arrive: 'order', price: 'more', stocktake: 'more', config: 'more'};
const HELP = {
  home: ['やりたいことのボタンを押します。', 'ボタンの右の数字は、残っている件数です。', 'どれから始めても大丈夫です。迷ったら「在庫を数える」から。'],
  check: ['画面に出た商品を、棚で数えます。', '+と−で数を合わせます。数字を押して直接入れることもできます。', '「この数で記録」を押すと、次の商品に進みます。', '間違えたら「ひとつ前に戻る」で入れ直せます。'],
  use: ['使った商品、売れた商品を選びます。', '数を合わせて「記録する」を押します。在庫がその分だけ減ります。'],
  order: ['少なくなった商品が、仕入先ごとに自動で並びます。', 'いつもどおり、ネットかFAXで注文します。', '注文したら「発注済みにする」を押します。これで二重に頼む心配がなくなります。', '今回頼まない商品は、左のチェックを外します。'],
  arrive: ['届いた商品の「届いた」を押します。', '数を確かめて「在庫に入れる」を押します。', '納品書の値段が変わっていたら、原価も入れてください。'],
  items: ['商品を探して、名前を押すと詳しい内容を見たり直したりできます。', '新しい商品は「商品を登録する」から加えます。'],
  price: ['利益が薄い商品から順に並びます。', '新しい価格の案を黄色い欄に入れます。', '院長がPINを入れて確定すると、価格が変わります。'],
  stocktake: ['年に1回、すべての商品を数えるときに使います。', '黄色い欄に実際の数を入れるだけで、差と金額が出ます。', '途中でやめても大丈夫です。入れた分は保存されています。'],
  config: ['スタッフや仕入先の名前を加えられます。', '基準の数字は、普段は変えなくて大丈夫です。'],
  more: ['毎日は使わない機能をまとめています。']
};

// ---- 計算(Excel試作版と同じ基準) ----
const set = k => Number(S.settings[k]);
const items = () => S.products.filter(p => p.active);
const status = p => p.stock == null ? '' : p.stock <= (p.reorder || 0) ? '発注' : p.stock <= (p.target || 0) ? 'そろそろ' : '';
const days = d => Math.round((Date.parse(d) - Date.parse(S.today)) / 864e5);
const nearExpiry = p => p.expiry && p.stock !== 0 && days(p.expiry) <= set('expiry_days');
const margin = p => p.cost == null || !p.price ? null : (p.price - p.cost) / p.price * 100;
const thin = p => margin(p) != null && margin(p) < set('thin_margin');
const stale = p => p.cost != null && (!p.cost_date || -days(p.cost_date) > set('cost_stale_days'));
const suggest = p => p.cost == null ? null : Math.ceil(+(p.cost / (1 - set('target_margin') / 100) / 10).toFixed(6)) * 10;
const orderOf = id => S.orders.find(o => o.product_id === id);
const toOrder = () => items().filter(p => { const o = orderOf(p.id); return o ? o.status === 'box' : status(p) === '発注'; });
const byId = id => S.products.find(p => p.id === +id);
const monday = () => { const d = new Date(S.today + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7); return d.toISOString().slice(0, 10); };
const checked = p => p.checked_at && p.checked_at.slice(0, 10) >= monday();
const choices = k => S.choices.filter(c => c.kind === k);

// ---- 通信 ----
let tt;
function toast(m, err) { const t = $('#toast'); t.textContent = m; t.className = 'on' + (err ? ' err' : ''); clearTimeout(tt); tt = setTimeout(() => t.className = '', err ? 6000 : 2200); }
async function get(u) { const r = await fetch(u); const j = await r.json(); if (!r.ok) throw Error(j.error); return j; }
async function load() { S = await get('/api/state'); shell(); }
async function post(path, data = {}) {
  if (!data.staff && !$('#staff').value && !path.startsWith('admin')) await pickStaff();
  const staff = data.staff || $('#staff').value;
  let r;
  try { r = await fetch('/api/' + path, {method: 'POST', headers: {'Content-Type': 'application/json', 'X-Zaiko': '1', 'X-Admin': admin}, body: JSON.stringify({staff, ...data})}); }
  catch { throw Error('サーバーにつながりません。記録されていないので、もう一度お試しください'); }
  const j = await r.json();
  if (!r.ok) { if (r.status === 403 && !path.startsWith('admin')) { admin = ''; session.set('admin', ''); } const e = Error(j.error); e.status = r.status; throw e; }
  if (j.rev) {
    if (j.reload || j.prev !== S.rev) await load();
    else {
      for (const p of j.products || []) { const i = S.products.findIndex(x => x.id === p.id); i < 0 ? S.products.push(p) : S.products[i] = p; }
      S.orders = j.orders; S.rev = j.rev;
      if ('stocktake' in j) S.stocktake = j.stocktake;
      if (j.line && S.stocktake) { S.stocktake.lines = S.stocktake.lines.filter(l => l.product_id !== j.line.product_id); if (j.line.row) S.stocktake.lines.push(j.line.row); }
    }
    nav();
  }
  return j;
}
async function pickStaff() {
  const names = choices('staff').map(c => c.name);
  const d = await ask('あなたの名前は?', `<p>誰が記録したか分かるように、最初に1回だけ選びます。</p><div class="form"><label class="wide">${names.length ? `名前<select name="name" required>${opts(names, '', '選んでください')}</select>` : '名前<input name="name" required>'}</label></div>`, '決定');
  if (!d) throw Error('名前を選ぶと記録できます');
  if (names.length) { local.set('staff', d.name); $('#staff').value = d.name; } else await addStaff(d.name);
}
async function needAdmin() {
  if (admin) return true;
  const d = await ask(S.pin_set ? '院長PINを入力してください' : '院長PINを決めてください',
    `<p class="sub">${S.pin_set ? '販売価格の確定・設定変更・取り込みは、院長の確認が必要です。' : '販売価格の確定などに使う番号です(数字4〜12桁)。必ず院長が決めてください。'}${S.demo ? ' 体験版のPINは 1234 です。' : ''}</p><div class="form"><label class="wide">PIN<input name="pin" type="password" inputmode="numeric" autocomplete="off" required></label></div>`, '確認');
  if (!d) return false;
  admin = (await post('admin/login', d)).token; session.set('admin', admin); S.pin_set = true; return true;
}
function ask(title, body, ok = '保存', extra = '') {
  const g = $('#dlg');
  g.innerHTML = `<form method="dialog"><h2>${esc(title)}</h2>${body}<div class="foot">${extra}<button type="button" class="plain" data-close>閉じる</button>${ok ? `<button class="main" value="ok">${esc(ok)}</button>` : ''}</div></form>`;
  if (g.open) g.close();
  return new Promise(res => {
    let out = null;
    $('form', g).onsubmit = e => { e.preventDefault(); out = Object.fromEntries(new FormData($('form', g))); $$('input[type=checkbox]', g).forEach(c => out[c.name] = c.checked); g.close(); };
    $('[data-close]', g).onclick = () => g.close();
    g.onclose = () => { g.onclose = null; res(out); };
    g.showModal();
  });
}

const sure = async (msg, ok = 'はい') => !!await ask('確認', `<p>${esc(msg)}</p>`, ok);

// ---- 部品 ----
const tag = (t, c) => `<span class="tag ${c}">${t}</span>`;
const stTag = p => { const s = status(p); return p.stock == null ? '<span class="sub">未入力</span>' : s === '発注' ? tag('発注', 'red') : s ? tag(s, 'amber') : ''; };
const exTag = p => !p.expiry ? '' : days(p.expiry) < 0 ? tag(`期限切れ ${-days(p.expiry)}日`, 'red') : days(p.expiry) <= set('expiry_days') ? tag(`あと${days(p.expiry)}日`, 'amber') : `<span class="sub">${day(p.expiry)}</span>`;
const mTag = p => { const m = margin(p); return m == null ? '—' : m < 0 ? tag('赤字 ' + m.toFixed(1) + '%', 'red') : thin(p) ? tag(m.toFixed(1) + '%', 'red') : m >= 30 ? tag(m.toFixed(1) + '%', 'green') : m.toFixed(1) + '%'; };
const nm = (p, sub) => `<td class="name"><a class="item" href="#" data-act="edit" data-id="${p.id}">${esc(p.name)}</a><span class="sub">${esc(sub ?? [p.spec, p.supplier].filter(Boolean).join(' / '))}</span></td>`;
const table = (heads, rows, empty, cls = 'stack') => rows.length ? `<div class="wrap"><table class="${cls}"><thead><tr>${heads.map(h => `<th${h[0] === '>' ? ' class="r"' : ''}>${h.replace('>', '')}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>` : `<div class="wrap"><p class="empty">${empty}</p></div>`;
const td = (l, v, c = 'r') => `<td class="${c}" data-l="${l}">${v}</td>`;
const more = n => n > limit ? `<p><button data-act="more">続きを表示(残り${n - limit}件)</button></p>` : '';
const opts = (list, cur, first) => (first != null ? `<option value="">${first}</option>` : '') + list.map(x => `<option${x === cur ? ' selected' : ''}>${esc(x)}</option>`).join('');
const withCur = (k, v) => [...new Set([...choices(k).map(c => c.name), ...(v ? [v] : [])])];
const search = '<input class="search" type="search" data-f="q" placeholder="商品名・コード・仕入先で検索" aria-label="検索">';
const kana = s => s.normalize('NFKC').toLowerCase().replace(/[ぁ-ゖ]/g, c => String.fromCharCode(c.charCodeAt(0) + 96));
const hit = p => !F.q || kana([p.code, p.name, p.spec, p.supplier, p.lot].join(' ')).includes(kana(F.q));
const sel = (f, k, label) => `<select data-f="${f}" aria-label="${label}">${opts(withCur(k), F[f], label + ':すべて')}</select>`;

// ---- 画面 ----
const V = {
  home() {
    const a = items(), exp = a.filter(nearExpiry).sort((x, y) => x.expiry < y.expiry ? -1 : 1), th = a.filter(thin).sort((x, y) => margin(x) - margin(y)), od = toOrder();
    const w = a.filter(p => p.weekly), dn = w.filter(checked).length;
    if (!a.length) return `<h2>はじめに</h2><p class="lead">まだ商品がありません。棚卸表のデータをCSVで取り込むか、1件ずつ登録してください。</p><div class="bar"><a class="btn" href="#config">CSVを取り込む</a><button class="main" data-act="edit">商品を登録する</button></div>`;
    const wait = S.orders.filter(o => o.status === 'ordered').length, left = w.length - dn;
    const go = (h, cls, icon, t, sub, n) => `<a class="task ${cls}" href="#${h}"><svg viewBox="0 0 48 48" aria-hidden="true">${icon}</svg><span><strong>${t}</strong>${sub}</span>${n ? `<b>${n}<small>件</small></b>` : ''}</a>`;
    return `<h2>何をしますか?</h2><div class="tasks">
    ${go('check', 't1', '<path d="M6 12h36M6 27h36M6 42h36M12 12V5h9v7M26 12V7h10v5M10 27v-9h7v9M30 27v-7h7v7M16 42v-8h12v8"/>', '在庫を数える', left ? '週1回のチェック' : '今週は終わりました', left)}
    ${go('use', 't2', '<path d="M9 17h30v25H9zM24 38V24M18 32l6 6 6-6M9 17l5-9h20l5 9"/>', '使った・売れた', '在庫を減らす')}
    ${go('order', 't3', '<path d="M11 5h26v38H11zM18 15h12M18 23h12M18 31h7"/>', '発注する', od.length ? '少なくなった商品があります' : '今は必要ありません', od.length)}
    ${go('arrive', 't4', '<path d="M4 13h24v22H4zM28 20h9l7 8v7H28z"/><circle cx="13" cy="37" r="4"/><circle cx="36" cy="37" r="4"/>', '商品が届いた', wait ? '届くのを待っています' : '待っている商品はありません', wait)}</div>
    ${exp.length ? `<h3>期限を確かめてください</h3>${table(['商品', '期限', ''], exp.slice(0, 8).map(p => `<tr>${nm(p, p.location)}${td('期限', day(p.expiry), '')}${td('', exTag(p), '')}</tr>`), '')}` : ''}
    ${th.length ? `<p class="note">利益が薄い商品が${th.length}件あります。<a href="#price">価格を見る</a></p>` : ''}
    <details><summary>在庫金額と最近の記録</summary><p>登録商品 ${num(a.length)}件 / 在庫金額 <strong>${yen(a.reduce((s, p) => s + (p.stock || 0) * (p.cost || 0), 0))}</strong></p>${table(['商品', '内容', '記入者'], S.moves.map(m => `<tr><td class="name">${esc(m.name)}<span class="sub">${when(m.at)}</span></td><td>${esc(m.kind)} ${m.delta > 0 ? '+' : ''}${num(m.delta)}</td><td>${esc(m.staff)}</td></tr>`), 'まだ記録がありません。')}</details>`;
  },
  use() {
    const a = items().filter(p => hit(p) && p.stock != null);
    return `<h2>使った・売れた商品は?</h2><div class="bar">${search}</div><div class="picks">${a.slice(0, limit).map(p => `<button data-act="use" data-id="${p.id}"><span>${esc(p.name)}<small>${esc(p.spec)}</small></span><span>在庫 ${num(p.stock)}${esc(p.unit)}</span></button>`).join('') || '<p class="empty">見つかりません。別の言葉で探してください。</p>'}</div>${more(a.length)}`;
  },
  arrive() {
    const wait = S.orders.filter(o => o.status === 'ordered');
    return `<h2>届いた商品は?</h2>${wait.length ? `<div class="picks">${wait.map(o => { const p = byId(o.product_id), d = -days(o.ordered_at.slice(0, 10)); return `<div class="pick"><span>${esc(p.name)}<small>${esc([p.spec, p.supplier].filter(Boolean).join(' / '))}</small><small>${day(o.ordered_at)}に${esc(o.ordered_by)}さんが発注 ${d > set('delivery_days') ? tag(`${d}日経過`, 'amber') : ''}</small></span><strong>${num(o.qty)}${esc(p.unit)}</strong><span class="acts"><button class="main" data-act="receive" data-id="${o.id}">届いた</button><button class="plain" data-act="cancel" data-id="${o.id}">取り消し</button></span></div>`; }).join('')}</div>` : '<p class="lead">届くのを待っている商品はありません。発注済みにすると、ここに出ます。</p><a class="btn" href="#order">発注リストを見る</a>'}`;
  },
  more() {
    return `<h2>その他</h2><div class="picks">${[['price', '原価・価格', '利益の確認、価格の見直し、価格表'], ['stocktake', '棚卸(年1回)', 'すべての商品を数えて、差と金額を出す'], ['config', '設定', 'スタッフ、仕入先、置き場所、基準の数字']].map(([h, t, d]) => `<a class="pick" href="#${h}"><span>${t}<small>${d}</small></span><span aria-hidden="true">›</span></a>`).join('')}</div>`;
  },
  check() {
    if (!F.list) return one();
    const w = items().filter(p => p.weekly), dn = w.filter(checked).length;
    const a = w.filter(p => hit(p) && (!F.loc || p.location === F.loc) && (F.all || !checked(p) || F.keep?.has(p.id))).sort((x, y) => x.location.localeCompare(y.location, 'ja') || x.id - y.id);
    return `<div class="top"><h2>一覧でまとめて入力</h2><span>今週 ${dn} / ${w.length} 件</span></div><p class="lead">棚の実数を入れて「記録」を押してください。数が合っていれば「変わりなし」だけで済みます。</p><progress max="${w.length || 1}" value="${dn}"></progress>
    <div class="bar">${sel('loc', 'location', '置き場所')}${search}<label><input type="checkbox" data-f="all"> チェック済みも表示</label><button data-act="mode">1つずつ入力に戻る</button></div>
    <div class="checks">${a.slice(0, limit).map(p => `<form class="check ${checked(p) ? 'done' : ''}" data-check="${p.id}"><div class="name"><a class="item" href="#" data-act="edit" data-id="${p.id}">${esc(p.name)}</a> ${stTag(p)}<span class="sub">${esc([p.spec, p.location].filter(Boolean).join(' / '))}${p.reserved ? ` / 取り置き${num(p.reserved)}` : ''}${checked(p) ? ` / 記録済み ${when(p.checked_at)}` : ''}</span></div>
      <label>実数(記録は${p.stock == null ? 'なし' : num(p.stock)})<br><input class="num enter" name="stock" type="number" min="0" step="any" inputmode="decimal" required aria-label="${esc(p.name)}の実数"> ${esc(p.unit)}</label>
      <label>いちばん近い期限<br><input class="enter" name="expiry" type="date" value="${p.expiry || ''}"></label><button class="main">記録</button>${p.stock == null ? '' : `<button type="button" data-act="same" data-id="${p.id}">変わりなし</button>`}</form>`).join('') || '<div class="wrap"><p class="empty">この条件で残っている商品はありません。</p></div>'}</div>${more(a.length)}`;
  },
  order() {
    const g = {}; toOrder().forEach(p => (g[p.supplier || '仕入先未設定'] ||= []).push(p));
    const wait = S.orders.filter(o => o.status === 'ordered');
    return `<h2>発注リスト</h2><p class="lead">いつもどおり注文したあと、「発注済みにする」を押してください。</p>
    ${Object.entries(g).map(([s, ps]) => `<section data-sup="${esc(s)}"><div class="top"><h3>${esc(s)} <span class="sub">${esc(choices('supplier').find(c => c.name === s)?.note)}</span></h3><div><button data-act="fax">発注書を印刷</button> <button class="main" data-act="place">発注済みにする</button></div></div>
    ${table(['', '商品', '>在庫', '>目安', '>適正', '発注数', ''], ps.map(p => { const o = orderOf(p.id); return `<tr><td><input type="checkbox" checked data-pick="${p.id}" aria-label="${esc(p.name)}を発注する"></td>${nm(p, p.spec)}${td('在庫', num(p.stock))}${td('目安', num(p.reorder))}${td('適正', num(p.target))}<td data-l="頼む数"><input class="num enter" type="number" min="0" step="any" data-qty="${p.id}" value="${Math.max((p.target || 0) - (p.stock || 0), 1)}" aria-label="発注数"> ${esc(p.unit)}</td><td>${o ? tag('発注箱', 'blue') + ` <button class="plain" data-act="cancel" data-id="${o.id}">外す</button>` : ''}</td></tr>`; }), '')}</section>`).join('') || '<div class="wrap"><p class="empty">発注が必要な商品はありません。</p></div>'}
    <h3>一覧にない商品も頼むとき</h3>
    <div class="bar"><select id="box" aria-label="発注箱に入れる商品">${`<option value="">発注箱に入れる商品を選ぶ</option>` + items().filter(p => !orderOf(p.id)).map(p => `<option value="${p.id}">${esc(p.name + ' ' + p.spec)}</option>`).join('')}</select><button data-act="box">発注箱に入れる</button></div>
    <p class="note">届くのを待っている商品が${wait.length}件あります。<a href="#arrive">届いた商品を入れる</a></p>`;
  },
  items() {
    const a = S.products.filter(p => (F.st === '削除済み' ? !p.active : p.active) && hit(p) && (!F.loc || p.location === F.loc) && (!F.cat || p.category === F.cat) && (!F.st || F.st === '削除済み' || (F.st === '期限が近い' ? nearExpiry(p) : F.st === '在庫未入力' ? p.stock == null : status(p) === F.st)));
    return `<div class="top"><h2>商品</h2><button class="main" data-act="edit">商品を登録する</button></div><div class="bar">${search}${sel('cat', 'category', '分類')}${sel('loc', 'location', '置き場所')}<select data-f="st" aria-label="状態">${opts(['発注', 'そろそろ', '期限が近い', '在庫未入力', '削除済み'], F.st, '状態:すべて')}</select><span class="sub">${a.length}件</span></div>
    ${table(['商品', '置き場所', '>在庫', '>使える数', '>目安 / 適正', '状態', '期限', '>在庫金額', ''], a.slice(0, limit).map(p => `<tr>${nm(p, [p.code, p.spec, p.supplier].filter(Boolean).join(' / '))}<td>${esc(p.location)}</td>${td('在庫', num(p.stock) + ' ' + esc(p.unit))}${td('使える数', p.stock == null ? '' : num(p.stock - p.reserved))}${td('目安/適正', `${num(p.reorder) || '—'} / ${num(p.target) || '—'}`)}<td>${stTag(p)}${orderOf(p.id)?.status === 'ordered' ? ' ' + tag('納品待ち', 'blue') : ''}</td><td>${exTag(p)}</td>${td('金額', p.stock == null || p.cost == null ? '—' : yen(p.stock * p.cost))}<td>${p.active ? `<button data-act="move" data-id="${p.id}">入出庫</button>` : ''}</td></tr>`), '条件に合う商品がありません。')}${more(a.length)}`;
  },
  price() {
    const k = {thin: thin, stale: stale, draft: p => p.price_draft != null, none: p => p.price == null || p.cost == null};
    const a = items().filter(p => hit(p) && (!F.cat || p.category === F.cat) && (!F.pf || k[F.pf](p))).sort((x, y) => (margin(x) ?? 1e9) - (margin(y) ?? 1e9));
    const names = {thin: `粗利率${set('thin_margin')}%未満`, stale: `原価が${set('cost_stale_days')}日以上前`, draft: '価格案あり', none: '原価か価格が未入力'};
    return `<div class="top"><h2>原価・販売価格</h2><button data-act="pricelist">販売価格表を印刷</button></div><p class="lead">利益が薄い順に並びます。価格案は誰でも入れられます。確定は院長PINが必要です。</p><div class="bar">${search}${sel('cat', 'category', '分類')}<select data-f="pf" aria-label="絞り込み"><option value="">すべての商品</option>${Object.entries(names).map(([v, t]) => `<option value="${v}"${F.pf === v ? ' selected' : ''}>${t}(${items().filter(k[v]).length})</option>`).join('')}</select></div>
    ${table(['商品', '>原価', '原価の更新日', '>販売価格', '>粗利', '>粗利率', `>粗利${set('target_margin')}%の価格`, '価格案', ''], a.slice(0, limit).map(p => `<tr class="${thin(p) ? 'bad' : ''}">${nm(p)}${td('原価', `<button class="plain" data-act="cost" data-id="${p.id}">${p.cost == null ? '入力' : yen(p.cost)}</button>`)}<td>${stale(p) ? tag(day(p.cost_date), 'amber') : day(p.cost_date)}</td>${td('価格', yen(p.price))}${td('粗利', margin(p) == null ? '—' : yen(p.price - p.cost))}${td('粗利率', mTag(p))}${td('目標価格', yen(suggest(p)))}<td><input class="num enter" type="number" min="0" step="any" data-draft="${p.id}" value="${p.price_draft ?? ''}" aria-label="${esc(p.name)}の価格案"></td><td><button data-act="confirm" data-id="${p.id}"${p.price_draft == null ? ' disabled' : ''}>院長が確定</button></td></tr>`), '条件に合う商品がありません。')}${more(a.length)}`;
  },
  stocktake() {
    const s = S.stocktake;
    if (!s) return `<div class="top"><h2>棚卸(年1回)</h2><button class="main" data-act="st-start">棚卸を始める</button></div><p class="lead">すべての商品の一覧に、数えた実数を入れるだけです。差異と金額は自動で計算されます。数日に分けて、複数の端末で同時に進められます。</p><h3>これまでの棚卸</h3>${table(['期間', '>数えた商品', '>在庫金額', '>差異金額', ''], past.map(x => `<tr><td class="name">${day(x.started_at)} 〜 ${day(x.closed_at)}</td>${td('商品', num(x.n))}${td('在庫金額', yen(x.value))}${td('差異', yen(x.diff))}<td>${S.demo ? '' : `<a class="btn" href="/api/export/stocktake?id=${x.id}">CSV</a>`}</td></tr>`), 'まだ棚卸の記録はありません。')}`;
    const L = new Map(s.lines.map(l => [l.product_id, l])), all = items(), n = all.filter(p => L.has(p.id)).length;
    const df = s.lines.reduce((t, l) => t + (l.theory == null ? 0 : (l.actual - l.theory) * (l.cost || 0)), 0);
    const a = all.filter(p => hit(p) && (!F.loc || p.location === F.loc) && (!F.sf || (F.sf === '差異あり' ? L.has(p.id) && L.get(p.id).theory != null && L.get(p.id).actual !== L.get(p.id).theory : !L.has(p.id) || F.keep?.has(p.id)))).sort((x, y) => x.location.localeCompare(y.location, 'ja') || x.id - y.id);
    return `<div class="top"><h2>棚卸(${day(s.started_at)}〜)</h2><div>${S.demo ? '' : `<a class="btn" href="/api/export/stocktake?id=${s.id}">途中経過CSV</a>`} <button class="main" data-act="st-close">棚卸を終了する</button></div></div><p><strong>${n} / ${all.length} 件</strong> 差異金額の合計 <strong>${yen(df)}</strong></p><progress max="${all.length || 1}" value="${n}"></progress>
    <div class="bar">${sel('loc', 'location', '置き場所')}${search}<select data-f="sf" aria-label="表示">${opts(['未入力だけ', '差異あり'], F.sf, 'すべて表示')}</select></div>
    ${table(['商品', '置き場所', '>理論在庫', '実際の在庫', '>差異', '>差異金額'], a.slice(0, limit).map(p => { const l = L.get(p.id), d = l && l.theory != null ? l.actual - l.theory : null; return `<tr class="${l ? 'done' : ''}">${nm(p, p.spec)}<td>${esc(p.location)}</td>${td('理論', num(l ? l.theory : p.stock) || '—')}<td><input class="num enter" type="number" min="0" step="any" inputmode="decimal" data-count="${p.id}" value="${l ? l.actual : ''}" aria-label="${esc(p.name)}の実際の在庫数"> ${esc(p.unit)}</td>${td('差異', d == null ? '' : d ? tag((d > 0 ? '+' : '') + num(d), 'red') : '0')}${td('差異金額', d == null ? '' : p.cost == null && l.cost == null ? '原価なし' : yen(d * (l.cost || 0)))}</tr>`; }), '条件に合う商品がありません。')}${more(a.length)}`;
  },
  config() {
    const c = (k, t, note) => `<section><h3>${t}</h3><form class="bar" data-choice="${k}"><input name="name" placeholder="名前" required aria-label="${t}の名前">${note ? '<input name="note" placeholder="発注方法・FAX番号など" aria-label="発注方法">' : ''}<button>追加</button></form><div class="bar">${choices(k).map(x => `<span class="tag blue">${esc(x.name)}${x.note ? '(' + esc(x.note) + ')' : ''} <a href="#" data-act="del" data-kind="${k}" data-name="${esc(x.name)}" aria-label="${esc(x.name)}を外す">外す</a></span>`).join('') || '<span class="sub">まだありません</span>'}</div></section>`;
    const f = [['clinic', '病院名', 'text'], ['thin_margin', '「利益が薄い」とする粗利率(%未満)'], ['target_margin', '価格の目安に使う粗利率(%)'], ['expiry_days', '期限を知らせる日数(日以内)'], ['cost_stale_days', '原価が古いとみなす日数'], ['delivery_days', '納品の目安(日)']];
    return `<h2>設定</h2><div class="cols">${c('staff', 'スタッフ(記入者)')}${c('supplier', '仕入先', 1)}${c('location', '置き場所')}${c('category', '分類')}</div>
    ${S.demo ? '' : `<h3>CSVの取り込み・書き出し</h3><p class="lead">Excelの「商品マスタ」「在庫管理」シートを、それぞれCSVで保存すると取り込めます。商品マスタ、在庫管理の順に入れてください。</p><div class="bar"><input type="file" id="csv" accept=".csv" aria-label="CSVファイル"><button data-act="import">内容を確認して取り込む</button><a class="btn" href="/api/export/products">商品リストを書き出す</a></div>`}
    <h3>基準と病院名</h3><form id="conf"><div class="form">${f.map(([k, t, ty]) => `<label>${t}<input name="${k}" type="${ty || 'number'}" min="0" value="${esc(S.settings[k])}" required></label>`).join('')}</div><button class="main">設定を保存</button></form>`;
  }
};
// 初めての人向けの、1商品ずつの在庫チェック
function one() {
  const w = items().filter(p => p.weekly), dn = w.filter(checked).length, skip = F.skip ||= new Set();
  const rest = w.filter(p => !checked(p) && (!F.loc || p.location === F.loc)).sort((x, y) => x.location.localeCompare(y.location, 'ja') || x.id - y.id);
  const p = F.redo ? byId(F.redo) : rest.find(p => !skip.has(p.id)), later = rest.filter(p => skip.has(p.id)).length, od = toOrder().length;
  const head = `<div class="top"><h2>在庫を数える</h2><strong>${dn} / ${w.length} 件</strong></div><progress max="${w.length || 1}" value="${dn}" aria-label="今週の進み具合"></progress>`;
  const foot = `<div class="bar foot2">${F.prev && !F.redo ? '<button class="plain" data-act="back">ひとつ前に戻る</button>' : ''}<button class="plain" data-act="mode">一覧でまとめて入力</button></div>`;
  const loc = `<div class="bar">${sel('loc', 'location', '置き場所')}</div>`;
  if (!p) return head + loc + `<div class="one end"><h3>${later ? `あとにした商品が${later}件あります` : F.loc ? `${esc(F.loc)}は終わりです` : '今週の分は終わりです。お疲れさまでした。'}</h3>${later ? '<button class="main" data-act="unskip">続きを数える</button>' : od ? `<p>少なくなった商品が${od}件あります。</p><a class="btn" href="#order">発注リストを見る</a>` : '<a class="btn" href="#home">ホームに戻る</a>'}</div>` + foot;
  return head + `<form class="one" data-check="${p.id}"><p class="place">${esc(p.location || '置き場所の登録なし')}</p><h3>${esc(p.name)}</h3><p class="sub">${esc(p.spec)} / 前回 ${p.stock == null ? '記録なし' : num(p.stock) + esc(p.unit)}${p.reserved ? ` / 取り置き${num(p.reserved)}${esc(p.unit)}も含めて数えます` : ''}</p>
    ${step('stock', p.stock ?? '', p.unit, `${p.name}の実数`)}
    <label class="exp">いちばん近い期限<input name="expiry" type="date" value="${p.expiry || ''}">${nearExpiry(p) ? exTag(p) : ''}</label>
    <button class="main big">この数で記録</button>${F.redo ? '' : `<button type="button" class="plain" data-act="skip" data-id="${p.id}">あとで数える</button>`}</form>` + loc + foot;
}
const step = (name, v, unit, label) => `<div class="step"><button type="button" data-step="-1" aria-label="1つ減らす">−</button><input name="${name}" type="number" min="0" step="any" inputmode="decimal" value="${v}" required aria-label="${esc(label)}"><span>${esc(unit)}</span><button type="button" data-step="1" aria-label="1つ増やす">+</button></div>`;
const page = () => V[location.hash.slice(1)] ? location.hash.slice(1) : 'home';
function nav() { const n = toOrder().length; $('#nav').innerHTML = TABS.map(([k, t]) => `<a href="#${k}" class="${k === (UNDER[page()] || page()) ? 'on' : ''}">${t}${k === 'order' && n ? `<b>${n}</b>` : ''}</a>`).join(''); }
function shell() {
  $('#clinic').textContent = S.settings.clinic + ' 在庫管理'; document.title = $('#clinic').textContent;
  const cur = local.get('staff') || $('#staff').value || (S.demo ? 'スタッフA' : ''), names = choices('staff').map(c => c.name);
  $('#staff').innerHTML = opts(names, cur, '選んでください') + '<option value="+">+ 追加する</option>'; nav();
}
function render() {
  const act = document.activeElement, f = act?.dataset?.f, pos = f === 'q' ? act.selectionStart : 0;
  $('#main').innerHTML = V[page()]();
  $$('[data-f]').forEach(e => e.type === 'checkbox' ? e.checked = !!F[e.dataset.f] : e.value = F[e.dataset.f] || '');
  if (f) { const e = $(`[data-f="${f}"]`); e?.focus(); if (f === 'q') e?.setSelectionRange(pos, pos); }
  nav();
}
const keep = id => (F.keep ||= new Set()).add(+id);

// ---- 商品の登録・編集 ----
async function edit(id) {
  const p = id ? byId(id) : {weekly: 1, active: 1, reserved: 0};
  const h = id ? await get('/api/history?id=' + id) : null;
  const i = (k, t, ty = 'text', x = '') => `<label>${t}<input name="${k}" type="${ty}" ${ty === 'number' ? 'min="0" step="any"' : ''} value="${esc(p[k] ?? '')}" ${x}></label>`;
  const s = (k, t, kind) => `<label>${t}<select name="${k}">${opts(withCur(kind, p[k]), p[k], '未設定')}</select></label>`;
  const d = await ask(id ? `${p.code} ${p.name}` : '商品を登録する', `<div class="form"><label class="wide">商品名<input name="name" value="${esc(p.name)}" required></label>${i('spec', '容量・規格')}${s('category', '分類', 'category')}${s('supplier', '仕入先', 'supplier')}${i('unit', '単位(袋・箱・本など)')}${s('location', '置き場所', 'location')}${id ? '' : i('stock', '現在の在庫数', 'number')}${i('reserved', '取り置き数', 'number')}${i('target', '適正在庫数', 'number')}${i('reorder', '発注の目安', 'number')}${i('cost', '原価(最新)', 'number')}${i('cost_date', '原価の更新日', 'date')}${i('price', '販売価格' + (id && p.price != null ? '(変更は院長)' : ''), 'number')}${i('expiry', 'いちばん近い期限', 'date')}${i('lot', 'ロット')}<label class="wide">備考<input name="note" value="${esc(p.note)}"></label><label><input type="checkbox" name="weekly" ${p.weekly ? 'checked' : ''}> 週1回のチェック対象</label>${id ? `<label><input type="checkbox" name="active" ${p.active ? 'checked' : ''}> 使用中(外すと削除扱い)</label>` : ''}</div>${h ? `<details><summary>履歴</summary>${table(['日時', '内容', '>増減', '>在庫', '記入者', 'メモ'], h.moves.map(m => `<tr><td>${when(m.at)}</td><td>${esc(m.kind)}</td>${td('増減', (m.delta > 0 ? '+' : '') + num(m.delta))}${td('在庫', num(m.stock_after))}<td>${esc(m.staff)}</td><td>${esc(m.note)}</td></tr>`), '在庫の記録はありません。')}<h3>原価・価格の変更</h3>${table(['日時', '項目', '>変更前', '>変更後', '記入者'], h.prices.map(m => `<tr><td>${when(m.at)}</td><td>${m.field === 'cost' ? '原価' : '販売価格'}</td>${td('前', yen(m.old))}${td('後', yen(m.new))}<td>${esc(m.staff)}</td></tr>`), '変更はありません。')}</details>` : ''}`);
  if (!d) return;
  const fields = {};
  for (const [k, v] of Object.entries(d)) if (!id || (typeof v === 'boolean' ? v !== !!p[k] : v !== String(p[k] ?? ''))) fields[k] = v;
  if (!Object.keys(fields).length) return;
  if (id && p.price != null && 'price' in fields && !await needAdmin()) return;
  await post('product/save', {id: id && +id, fields}); toast('保存しました');
}
function printPage(html) {
  if (S.demo) { ask('印刷の見本', `<div class="sheet">${html}</div>`, ''); return; }
  $('.print')?.remove(); const e = document.createElement('div'); e.className = 'print'; e.innerHTML = html; document.body.append(e); window.print(); }

const A = {
  async edit(e) { await edit(e.dataset.id); },
  more() { limit += 200; },
  'go-exp'() { location.hash = 'items'; setTimeout(() => { F.st = '期限が近い'; render(); }, 50); },
  mode() { F = {list: !F.list, loc: F.loc}; },
  skip(e) { F.skip.add(+e.dataset.id); },
  unskip() { F.skip.clear(); },
  back() { F.redo = F.prev; },
  help() { ask('使い方', `<ol class="help">${HELP[page()].map(x => `<li>${x}</li>`).join('')}</ol>`, ''); return false; },
  async use(e) {
    const p = byId(e.dataset.id), d = await ask(p.name, `<p>使った数、売れた数を入れてください。今の在庫は${num(p.stock)}${esc(p.unit)}です。</p>${step('qty', 1, p.unit, '数')}${orderOf(p.id) ? '' : '<p><label><input type="checkbox" name="box"> 発注箱にも入れる</label></p>'}`, '記録する');
    if (!d) return false;
    await post('stock/move', {id: p.id, kind: '出庫', qty: d.qty}); if (d.box) await post('order/add', {id: p.id});
    toast(`記録しました。残りは${num(byId(p.id).stock)}${p.unit}です`);
  },
  async same(e) { keep(e.dataset.id); await post('stock/check', {id: +e.dataset.id, stock: byId(e.dataset.id).stock}); toast('記録しました'); },
  async box() { const v = $('#box').value; if (!v) throw Error('商品を選んでください'); await post('order/add', {id: +v}); toast('発注箱に入れました'); },
  picked(e) { const s = e.closest('[data-sup]'); return $$('[data-pick]:checked', s).map(c => ({id: +c.dataset.pick, qty: $(`[data-qty="${c.dataset.pick}"]`, s).value})); },
  async place(e) { const it = A.picked(e); await post('order/place', {items: it}); toast(`${it.length}件を発注済みにしました`); },
  fax(e) {
    const s = e.closest('[data-sup]').dataset.sup, it = A.picked(e); if (!it.length) throw Error('印刷する商品を選んでください');
    printPage(`<h2>発注書</h2><p>${esc(s)} 御中<br>${esc(choices('supplier').find(c => c.name === s)?.note)}</p><p>発注日 ${day(S.today)}<br>${esc(S.settings.clinic)} 担当 ${esc($('#staff').value)}</p><table><thead><tr><th>商品名</th><th>容量・規格</th><th class="r">数量</th></tr></thead><tbody>${it.map(x => { const p = byId(x.id); return `<tr><td>${esc(p.name)}</td><td>${esc(p.spec)}</td><td class="r">${esc(x.qty)} ${esc(p.unit)}</td></tr>`; }).join('')}</tbody></table>`); return false;
  },
  async cancel(e) { if (await sure('この商品の発注を取り消しますか?')) await post('order/cancel', {id: +e.dataset.id}); },
  async receive(e) {
    const o = S.orders.find(x => x.id === +e.dataset.id), p = byId(o.product_id);
    const d = await ask(p.name + ' の納品', `<div class="form"><label>届いた数<input name="qty" type="number" min="0" step="any" value="${o.qty}" required></label><label>納品書の原価(1${esc(p.unit || '個')}あたり)<input name="cost" type="number" min="0" step="any" placeholder="${p.cost ?? ''}"></label><label>使用期限<input name="expiry" type="date"></label><label>ロット<input name="lot"></label><label class="wide"><input type="checkbox" name="wait_rest"> 届いた数が足りないとき、残りを納品待ちのままにする</label></div><p class="sub">原価は、変わったときだけ入れてください。${p.stock == null ? '在庫数が未入力の商品です。納品後に在庫チェックで実数を入れてください。' : ''}</p>`, '在庫に入れる');
    if (d) { await post('order/receive', {id: o.id, ...d}); toast('在庫に入れました'); }
  },
  async move(e) {
    const p = byId(e.dataset.id), d = await ask(`${p.name}(在庫 ${num(p.stock) || '未入力'})`, `<div class="form"><label>種類<select name="kind"><option>出庫</option><option>入庫</option><option>廃棄</option></select></label><label>数量<input name="qty" type="number" min="0" step="any" value="1" required></label><label>メモ<input name="note"></label></div>`, '記録');
    if (d) { await post('stock/move', {id: p.id, ...d}); toast('記録しました'); }
  },
  async cost(e) {
    const p = byId(e.dataset.id), d = await ask(p.name + ' の原価', `<div class="form"><label>新しい原価<input name="cost" type="number" min="0" step="any" value="${p.cost ?? ''}" required></label><label>更新日(請求書の日付)<input name="cost_date" type="date" value="${S.today}" required></label></div>`);
    if (d) { await post('product/save', {id: p.id, fields: d}); toast('原価を更新しました'); }
  },
  async confirm(e) {
    const p = byId(e.dataset.id), n = p.price_draft; if (!await needAdmin()) return;
    if (!await sure(`${p.name} の販売価格を ${yen(p.price)} から ${yen(n)} に変更します。よろしいですか?`)) return;
    await post('price/confirm', {id: p.id, price: n}); toast('販売価格を確定しました');
  },
  pricelist() {
    const g = {}; items().filter(p => p.price != null && (!F.cat || p.category === F.cat)).forEach(p => (g[p.category || '未分類'] ||= []).push(p));
    printPage(`<h2>販売価格表</h2><p>${esc(S.settings.clinic)} ${day(S.today)}現在</p>` + Object.entries(g).map(([c, ps]) => `<h3>${esc(c)}</h3><table><thead><tr><th>商品名</th><th>容量・規格</th><th class="r">販売価格</th></tr></thead><tbody>${ps.map(p => `<tr><td>${esc(p.name)}</td><td>${esc(p.spec)}</td><td class="r">${yen(p.price)}</td></tr>`).join('')}</tbody></table>`).join('')); return false;
  },
  async 'st-start'() { if (await sure('棚卸を始めますか?')) await post('stocktake/start'); },
  async 'st-close'() {
    const r = items().length - S.stocktake.lines.filter(l => byId(l.product_id)?.active).length;
    if (await sure((r ? `まだ ${r} 件が未入力です。` : '') + '棚卸を終了しますか?終了後は修正できません。')) { await post('stocktake/close'); past = await get('/api/stocktakes'); }
  },
  async del(e) { if (await sure(`「${e.dataset.name}」を選択肢から外しますか?登録済みの商品の表示は変わりません。`)) await post('choice/delete', {kind: e.dataset.kind, name: e.dataset.name}); },
  async import() {
    const f = $('#csv').files[0]; if (!f) throw Error('CSVファイルを選んでください');
    const b = await f.arrayBuffer(); let csv;
    try { csv = new TextDecoder('utf-8', {fatal: true}).decode(b); } catch { csv = new TextDecoder('shift_jis').decode(b); }
    if (!await needAdmin()) return;
    const r = await post('import', {csv, dry: true});
    const go = await ask('取り込みの確認', `<p>新しく登録 ${r.added}件、更新 ${r.updated}件</p>${r.error_count ? `<p><strong>${r.error_count}件に問題があります。直してからもう一度選んでください。</strong></p><ul>${r.errors.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : '<p class="sub">空欄のセルは、今の値をそのまま残します。</p>'}`, r.error_count || !(r.added + r.updated) ? '' : '取り込む');
    if (go) { const x = await post('import', {csv}); if (x.preview) throw Error('取り込めませんでした。もう一度確認してください'); toast(`${x.added + x.updated}件を取り込みました`); }
  }
};

// ---- イベント ----
let busy = false;
async function run(fn, draw = true) {
  if (busy) return; busy = true;
  try { if (await fn() === false) draw = false; } catch (e) { toast(e.message, true); if (e.status === 409) await load().catch(() => {}); else draw = false; }
  busy = false; if (draw) render();
}
document.addEventListener('click', e => { const b = e.target.closest('[data-step]'); if (b) { const i = $('input', b.parentNode); i.value = Math.max(0, +((+i.value || 0) + +b.dataset.step).toFixed(3)); } });
document.addEventListener('click', e => { const t = e.target.closest('[data-act]'); if (!t) return; if (t.tagName === 'A') e.preventDefault(); run(() => A[t.dataset.act](t)); });
document.addEventListener('submit', e => {
  const t = e.target; if (t.closest('dialog')) return; e.preventDefault(); const d = Object.fromEntries(new FormData(t));
  if (t.dataset.check) run(async () => {
    const next = t.nextElementSibling?.dataset?.check; keep(t.dataset.check);
    await post('stock/check', {id: +t.dataset.check, ...d}); toast(`${byId(t.dataset.check).name}を記録しました`); if (!F.list) { F.redo = null; F.prev = +t.dataset.check; render(); scrollTo(0, 0); return false; } render(); $(`[data-check="${next}"] [name=stock]`)?.focus(); return false;
  });
  else if (t.dataset.choice) run(async () => { const first = t.dataset.choice === 'staff' && !$('#staff').value; if (first) return addStaff(d.name); await post('choice/save', {kind: t.dataset.choice, ...d}); });
  else if (t.id === 'conf') run(async () => { if (!await needAdmin()) return false; await post('settings/save', {settings: d}); toast('設定を保存しました'); });
});
async function addStaff(name) { await post('choice/save', {staff: name, kind: 'staff', name}); local.set('staff', name); shell(); }
// 数の入力欄。書きかけの隣の欄を消さないよう、棚卸は該当行だけ描き直す。
const queue = []; let sending = false;
async function drain() {
  if (sending) return; sending = true;
  while (queue.length) {
    const t = queue.shift();
    try {
      if (t.dataset.count) {
        const id = t.dataset.count; keep(id); await post('stocktake/count', {id: +id, actual: t.value});
        const v = document.createElement('div'); v.innerHTML = V.stocktake();
        const row = $(`[data-count="${id}"]`, v)?.closest('tr'), old = $(`[data-count="${id}"]`)?.closest('tr');
        if (row && old && !old.contains(document.activeElement)) old.replaceWith(row);
        const p = $('#main>p'), np = $(':scope>p', v); if (p && np) p.replaceWith(np);
        const g = $('#main>progress'); if (g) g.value = $('progress', v).value;
      } else {
        await post('product/save', {id: +t.dataset.draft, fields: {price_draft: t.value}});
        const b = $(`[data-act=confirm][data-id="${t.dataset.draft}"]`); if (b) b.disabled = t.value === '';
      }
      toast('保存しました');
    } catch (e) { toast(e.message, true); t.value = ''; if (t.dataset.count) t.value = S.stocktake?.lines.find(l => l.product_id === +t.dataset.count)?.actual ?? ''; }
  }
  sending = false;
}
document.addEventListener('change', e => {
  const t = e.target;
  if (t.id === 'staff') {
    if (t.value !== '+') { local.set('staff', t.value); return; }
    t.value = ''; run(async () => { const d = await ask('スタッフを追加', '<div class="form"><label class="wide">名前<input name="name" required></label></div>', '追加'); if (d) await addStaff(d.name); });
  } else if (t.dataset.count || t.dataset.draft) { queue.push(t); drain(); }
  else if (t.dataset.f && t.dataset.f !== 'q') { F[t.dataset.f] = t.type === 'checkbox' ? t.checked : t.value; F.keep = F.redo = null; limit = 100; render(); }
});
document.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.dataset?.count) { e.preventDefault(); const all = $$('[data-count]'); (all[all.indexOf(e.target) + 1] || e.target).focus(); if (document.activeElement === e.target) e.target.blur(); } });
document.addEventListener('input', e => { if (e.target.dataset.f === 'q' && !e.isComposing) { F.q = e.target.value; limit = 100; render(); } });
document.addEventListener('compositionend', e => { if (e.target.dataset.f === 'q') { F.q = e.target.value; setTimeout(render); } });
async function open() { F = {}; limit = 100; if (page() === 'stocktake') past = await get('/api/stocktakes').catch(() => []); render(); scrollTo(0, 0); }
addEventListener('hashchange', open);
// 他の端末での変更を取り込む。入力の途中では画面を描き直さない。
setInterval(async () => {
  try {
    if (document.hidden || busy || sending || $('#dlg').open) return;
    const r = await get('/api/rev'); if (r.rev === S.rev && r.today === S.today) return;
    const typing = () => /INPUT|SELECT/.test(document.activeElement?.tagName) || $$('.check [name=stock]').some(i => i.value) || page() === 'config' || page() === 'order';
    if (typing()) return;
    await load(); if (!typing()) render();
  } catch { }
}, 15000);
load().then(open).catch(e => { $('#main').textContent = 'サーバーにつながりません。' + e.message; });
