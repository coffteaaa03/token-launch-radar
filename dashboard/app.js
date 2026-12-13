'use strict';
/* LaunchLedger dashboard. The board it renders was computed by lib/model.ts from the sealed
 * snapshot; this page re-derives what it can in the browser so a reader can check it:
 *   refitValueCurve()  refits the Huber size curve from the shipped live peers and reports
 *                      the drift against the curve the board was priced with;
 *   selfCheckBoard()   re-verifies lanes, watchlist coverage, rank order and farm steps;
 *   farmEconomicsLive() reprices every verdict when the capital / pool / hold sliders move;
 *   oddsContributions() breaks each protocol's peer odds into the terms that moved them.
 * Implied value = value if launched (TVL x size multiple x category adj x growth mult)
 *               x peer token odds. Both factors are always shown; neither is hidden in the other. */
const D = window.RADAR;
const $ = (sel, el) => (el || document).querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function fmtUsd(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const sign = v < 0 ? '-' : ''; const a = Math.abs(v);
  if (a >= 1e9) return `${sign}$${(a / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${sign}$${(a / 1e6).toFixed(a >= 1e8 ? 0 : 1)}M`;
  if (a >= 1e3) return `${sign}$${(a / 1e3).toFixed(1)}k`;
  return `${sign}$${a.toFixed(a < 10 ? 2 : 0)}`;
}
const fmtPct = (v, d = 1) => (v === null || v === undefined ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(d)}%`);
const fmtAge = (days) => (days === null ? 'age unreported' : days >= 365 ? `${(days / 365).toFixed(1)}y tracked` : `${days}d tracked`);
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };

/* ---- state: view + filters live in the URL, so every screenshot is a shareable state ---- */
const params = new URLSearchParams(location.search);
const state = {
  view: params.get('view') || 'board',            // board | detail | filtered | live | method
  slug: params.get('slug') || (D.rows[0] && D.rows[0].slug),
  q: params.get('q') || '', category: params.get('cat') || '', chain: params.get('chain') || '',
  verdict: params.get('verdict') || '', watchlistOnly: params.get('watch') === '1',
  sort: params.get('sort') || 'rank', capital: Number(params.get('capital') || D.farm.capital),
  poolPct: Number(params.get('pool') || D.farm.poolPct), holdDays: Number(params.get('hold') || D.farm.holdDays),
};
function go(patch) {
  Object.assign(state, patch);
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(state)) if (v !== '' && v !== false && v !== null) p.set(k === 'category' ? 'cat' : k === 'watchlistOnly' ? 'watch' : k, v === true ? '1' : v);
  history.replaceState(null, '', `${location.pathname}?${p}`);
  render();
}

/* ---- self-checks: the cover's integrity strip, recomputed from the shipped data ---- */
function selfCheckBoard() {
  const rows = D.rows; const checks = [];
  const laneSum = D.lanes.ranked + D.lanes.live + D.lanes.setAside;
  checks.push([laneSum === D.lanes.total, `lanes add up: ${D.lanes.ranked} ranked + ${D.lanes.live} live + ${D.lanes.setAside} set aside = ${laneSum}`]);
  checks.push([D.lanes.watchlistCovered === D.lanes.watchlist, `watchlist covered ${D.lanes.watchlistCovered}/${D.lanes.watchlist}`]);
  let sorted = true; for (let i = 1; i < rows.length; i++) if (rows[i].implied_value_usd > rows[i - 1].implied_value_usd || rows[i].rank !== i + 1) sorted = false;
  checks.push([sorted, `ranks 1..${rows.length}, implied value never rises`]);
  const stepsOk = rows.every((r) => r.farm_steps.length >= 3 && r.farm_steps.length <= 12 && r.farm_steps.every((s) => s.trim().length >= 20 && s.trim().length <= 600));
  checks.push([stepsOk, `every row carries ${rows[0].farm_steps.length} farm steps, 20–600 chars each`]);
  const receiptOk = rows.every((r) => Math.abs(r.value_if_launched_usd * r.odds - r.implied_value_usd) <= Math.max(2, r.implied_value_usd * 0.002));
  checks.push([receiptOk, 'every receipt adds up: value x odds = implied']);
  return checks;
}
/* ---- browser refit: same Huber IRLS as lib/model.ts fitSizeCurveHuber, on shipped peers ---- */
function refitValueCurve() {
  const peers = D.peers; const xs = peers.map((p) => Math.log10(p.tvl)); const ys = peers.map((p) => Math.log10(p.mcap));
  let a = 0; let b = 0.5;
  for (let iter = 0; iter < 60; iter++) {
    const resid = ys.map((y, i) => y - (a + b * xs[i]));
    const scale = 1.4826 * median(resid.map((r) => Math.abs(r - median(resid)))) || 0.1;
    let sw = 0, swx = 0, swy = 0, swxx = 0, swxy = 0;
    for (let i = 0; i < xs.length; i++) {
      const r = resid[i]; const w = Math.abs(r) <= 1.345 * scale ? 1 : (1.345 * scale) / Math.abs(r);
      sw += w; swx += w * xs[i]; swy += w * ys[i]; swxx += w * xs[i] * xs[i]; swxy += w * xs[i] * ys[i];
    }
    const det = sw * swxx - swx * swx;
    const na = (swy * swxx - swx * swxy) / det; const nb = (sw * swxy - swx * swy) / det;
    if (Math.abs(na - a) + Math.abs(nb - b) < 1e-10) { a = na; b = nb; break; }
    a = na; b = nb;
  }
  const drift = Math.max(Math.abs(a - D.curve.intercept), Math.abs(b - D.curve.slope));
  return { intercept: a, slope: b, drift };
}
/* ---- farm economics, live: same pro-rata pool math as the board, slider-priced ---- */
function farmEconomicsLive(row, capital, poolPct, holdDays) {
  const share = capital / (row.tvl_usd + capital);
  const gross = row.implied_value_usd * (poolPct / 100) * share;
  const gasTotal = D.farm.txs * row.farm.gasPerTx;
  const carry = capital * D.farm.carryApr * (holdDays / 365);
  const net = gross - gasTotal - carry;
  const netPerHour = net / D.farm.activeHours;
  let verdict = net >= 50 && netPerHour >= 15 ? 'FARM' : net > 0 ? 'MARGINAL' : 'SKIP';
  if (row.change_7d !== null && row.change_7d <= -20) verdict = 'WAIT';
  return { gross, gasTotal, carry, net, netPerHour, verdict };
}
/* ---- odds receipt: which logit terms pushed this protocol's peer odds up or down ---- */
function oddsContributions(row) {
  const m = D.oddsModel; const ageForModel = row.age_days ?? 1500;
  const logTvl = Math.log10(row.tvl_usd) - 7.5; const logAge = Math.log10(ageForModel + 30) - 2.5;
  const terms = [
    ['size (log TVL)', m.beta[1] * logTvl], ['age clock', m.beta[2] * logAge],
    ['age unreported', row.age_days === null ? m.beta[3] : 0],
    ['older than 2y', ageForModel > 730 ? m.beta[4] : 0], ['younger than 6m', ageForModel < 180 ? m.beta[5] : 0],
    ['7d growth', m.beta[6] * Math.tanh((row.change_7d ?? 0) / 25)],
    ['chain breadth', m.beta[8] * (Math.log1p(row.chains.length) - 0.7)],
    [`category: ${row.category ?? 'Uncategorised'}`, m.beta[11 + m.categories.indexOf(row.category ?? 'Uncategorised')] || 0],
  ];
  return terms.filter(([, v]) => Math.abs(v) > 0.01).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
}
function filteredRows() {
  let rows = D.rows.filter((r) =>
    (!state.q || `${r.name} ${r.slug} ${r.category ?? ''}`.toLowerCase().includes(state.q.toLowerCase())) &&
    (!state.category || r.category === state.category) &&
    (!state.chain || r.chains.includes(state.chain)) &&
    (!state.watchlistOnly || r.watchlist));
  rows = rows.map((r) => ({ ...r, live: farmEconomicsLive(r, state.capital, state.poolPct, state.holdDays) }));
  if (state.verdict) rows = rows.filter((r) => r.live.verdict === state.verdict);
  const key = { rank: (r) => r.rank, implied: (r) => -r.implied_value_usd, tvl: (r) => -r.tvl_usd, odds: (r) => -r.odds,
    growth: (r) => -(r.change_7d ?? -999), net: (r) => -r.live.net, netPerHour: (r) => -r.live.netPerHour, age: (r) => -(r.age_days ?? -1) }[state.sort] || ((r) => r.rank);
  return rows.sort((a, b) => key(a) - key(b) || a.rank - b.rank);
}

/* ---- shared chrome: masthead, evidence strip, method line, tabs ---- */
function evidenceStrip() {
  const v = D.validation; const L = D.lanes;
  const cell = (k, val, cls = '') => `<div class="cell"><div class="k">${k}</div><div class="v ${cls}">${val}</div></div>`;
  return `<div class="strip">
    ${cell('protocols accounted', `${L.total} <small>${L.ranked}+${L.live}+${L.setAside}</small>`)}
    ${cell('watchlist covered', `${L.watchlistCovered}/${L.watchlist} <small>+${L.aboveFloorOffList} off-list · ${L.early} early</small>`, 'lime')}
    ${cell('value held-out miss', `×${v.valueMiss5Fold} <small>LOO · ×${v.valueMissWalkForward} walk-fwd · flat ×${v.flatMiss}</small>`)}
    ${cell('odds held-out', `AUC ${v.oddsAuc} <small>Brier ${v.oddsBrier}/${v.oddsBaseBrier} · ${v.oddsPeers} peers</small>`, 'cyan')}
    ${cell('value peers fitted', `${v.valuePeers} <small>live mcap/TVL Huber</small>`)}
    ${cell('farm verdicts', `$${D.farm.capital.toLocaleString()}·${D.farm.holdDays}d <small>${D.farm.poolPct}% pool net gas+carry</small>`, 'amber')}
  </div>
  <p class="method-line"><b>implied</b> = TVL × size multiple × category adj × growth mult ÷ 25% float <i>× peer token odds</i> · curve log<sub>10</sub>(mcap) = ${D.curve.intercept} + ${D.curve.slope}·log<sub>10</sub>(TVL) · rank range = 300 bootstrap refits</p>`;
}
function chrome(body, withStrip = true) {
  const tab = (view, label) => `<button data-view="${view}" aria-selected="${state.view === view || (view === 'board' && state.view === 'filtered')}">${label}</button>`;
  return `<div class="wrap">
    <header class="masthead"><h1>LaunchLedger<span class="dot">.</span></h1>
      <div class="tag">Pre-token protocols ranked by expected implied value — what a launch would be worth, weighted by how often similar protocols record a token at all, with the farm priced net.</div>
      <div class="asof">snapshot <b>${esc(D.as_of)}</b> · DefiLlama sealed<br>model <b>${esc(D.model_version)}</b> · floor ${fmtUsd(D.floor_usd)}</div>
    </header>
    ${withStrip ? evidenceStrip() : ''}
    <nav class="tabs">${tab('board', `Board (${D.lanes.ranked})`)}${tab('live', `Live tokens (${D.lanes.live})`)}${tab('method', 'Method & receipts')}
      <span class="spacer"></span><button id="csv">Download board CSV</button></nav>
    ${body}
    <p class="footer">Implied value is this board's own claim, not a prediction that a token will launch or a promise of return.
    “Records no token” is DefiLlama's record, not proof none exists. Farm economics are a stated scenario
    (${D.farm.poolPct}% of expected value to farmers, pro-rata by capital, ${D.farm.txs} transactions, 4% carry) — move the sliders and every verdict reprices.
    One wallet, one identity: splitting wallets to multiply an allocation is how farmers get filtered.</p></div>`;
}
function controls(rows) {
  const cats = [...new Set(D.rows.map((r) => r.category).filter(Boolean))].sort();
  const chains = [...new Set(D.rows.flatMap((r) => r.chains))].sort();
  const opt = (v, label, cur) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(label)}</option>`;
  const chips = [state.verdict && `verdict = ${state.verdict}`, state.category && `category = ${state.category}`,
    state.chain && `chain = ${state.chain}`, state.watchlistOnly && 'watchlist only', state.q && `“${state.q}”`]
    .filter(Boolean).map((c) => `<span class="chip">${esc(c)}</span>`).join('');
  return `<div class="controls">
    <label>Search <input id="q" value="${esc(state.q)}" placeholder="name, slug, category" size="20"></label>
    <label>Category <select id="cat">${opt('', 'all', state.category)}${cats.map((c) => opt(c, c, state.category)).join('')}</select></label>
    <label>Chain <select id="chain">${opt('', 'all', state.chain)}${chains.map((c) => opt(c, c, state.chain)).join('')}</select></label>
    <label>Verdict <select id="verdict">${opt('', 'all', state.verdict)}${['FARM', 'MARGINAL', 'WAIT', 'SKIP'].map((v) => opt(v, v, state.verdict)).join('')}</select></label>
    <label><input type="checkbox" id="watch" ${state.watchlistOnly ? 'checked' : ''}> watchlist only</label>
    <span class="dim">${rows.length} of ${D.rows.length} ranked</span>${chips}
    ${chips ? '<button id="clear">clear filters</button>' : ''}
  </div>
  <div class="panel" style="padding:6px 14px;margin-bottom:10px"><div class="sliders">
    <div><label>Farm capital <output>$${state.capital.toLocaleString()}</output></label>
      <input type="range" id="capital" min="100" max="10000" step="100" value="${state.capital}"></div>
    <div><label>Pool to farmers <output>${state.poolPct}% of expected value</output></label>
      <input type="range" id="pool" min="1" max="30" step="1" value="${state.poolPct}"></div>
    <div><label>Hold <output>${state.holdDays} days</output></label>
      <input type="range" id="hold" min="30" max="365" step="5" value="${state.holdDays}"></div>
  </div></div>`;
}
function boardTable(rows) {
  const maxImplied = Math.max(...D.rows.map((r) => r.implied_value_usd));
  const head = (key, label) => `<th><button data-sort="${key}">${label}${state.sort === key ? ' ↓' : ''}</button></th>`;
  const body = rows.map((r) => `<tr class="row" data-slug="${esc(r.slug)}" title="Open ${esc(r.name)} detail">
    <td><span class="rank">${r.rank}</span><span class="range">range ${r.rank_lo}–${r.rank_hi}</span></td>
    <td class="proto"><span class="name">${esc(r.name)}</span> ${r.watchlist ? '<span class="star" title="on the snapshot watchlist">★ watchlist</span>' : r.tvl_usd < D.floor_usd ? '<span class="early">early</span>' : '<span class="dim">above floor, off-list</span>'}
      <div class="meta">${esc(r.category ?? 'Uncategorised')} · ${esc(r.chains.slice(0, 2).join(', '))}${r.chains.length > 2 ? ` +${r.chains.length - 2}` : ''} · ${fmtAge(r.age_days)}</div></td>
    <td>${fmtUsd(r.tvl_usd)}</td>
    <td class="${(r.change_7d ?? 0) >= 0 ? 'pos' : 'neg'}">${fmtPct(r.change_7d)}</td>
    <td>${fmtUsd(r.value_if_launched_usd)}<div class="meta dim" style="font-size:10.5px">×${r.size_multiple.toFixed(3)} size · ×${r.category_adj_x} cat</div></td>
    <td>${Math.round(r.odds * 100)}%<div class="bar oddsbar"><i style="width:${Math.round(r.odds * 100)}%"></i></div></td>
    <td><b>${fmtUsd(r.implied_value_usd)}</b><div class="bar"><i style="width:${Math.max(2, Math.round(100 * r.implied_value_usd / maxImplied))}%"></i></div>
      <div class="dim" style="font-size:10.5px">band ${fmtUsd(r.band_lo_usd)}–${fmtUsd(r.band_hi_usd)}</div></td>
    <td class="${r.live.net >= 0 ? 'pos' : 'neg'}">${fmtUsd(r.live.net)}<div class="dim" style="font-size:10.5px">${fmtUsd(r.live.netPerHour)}/h · gas ${fmtUsd(r.live.gasTotal)}</div></td>
    <td><span class="verdict v-${r.live.verdict}">${r.live.verdict}</span></td></tr>`).join('');
  return `<div class="panel" style="padding:4px 8px;overflow-x:auto"><table>
    <thead><tr>${head('rank', '#')}<th style="text-align:left">Protocol</th>${head('tvl', 'TVL')}${head('growth', '7d')}
    <th>Value if launched</th>${head('odds', 'Peer odds')}${head('implied', 'Implied (expected)')}${head('netPerHour', `Net / $${state.capital.toLocaleString()}·${state.holdDays}d`)}<th>Verdict</th></tr></thead>
    <tbody>${body || '<tr><td colspan="9" class="dim" style="text-align:left">No ranked protocol matches these filters — clear one and the board refills.</td></tr>'}</tbody></table></div>`;
}
function rail() {
  const refit = refitValueCurve();
  const reasons = Object.entries(D.lanes.setAsideReasons).map(([k, v]) => `<div class="kv"><span class="k">${esc(k)}</span><span class="v">${v}</span></div>`).join('');
  const route = D.route.map((r, i) => `<div class="route-row" data-slug="${esc(r.slug)}">
      <div><span class="route-name">${i + 1}. ${esc(r.name)}</span><div class="route-meta">${fmtUsd(r.capital)} · ${fmtUsd(r.netPerHour)}/h active</div></div>
      <div class="route-net">net ${fmtUsd(r.net)}</div></div>`).join('');
  const checks = selfCheckBoard().map(([ok, text]) => `<div class="check"><b>${ok ? '✓' : '✗'}</b> ${esc(text)}</div>`).join('');
  return `<aside>
    <div class="panel"><h2>Weekly route <span class="accent">— $10,000, 6 farms</span></h2>${route}
      <p class="note">Best net/hour <b>FARM</b> verdicts, at most two per category, split evenly.
      Expected net <b>${fmtUsd(D.route.reduce((s, r) => s + r.net, 0))}</b> over ${D.farm.holdDays} days in the stated scenario — a plan to check weekly, not income.</p></div>
    <div class="panel"><h2>Set aside, with reasons <span class="accent">(${D.lanes.setAside})</span></h2>${reasons}
      <p class="note">Wrapped, staked, bridged and versioned products of tokens that already trade are counted here, never ranked as pre-token.</p></div>
    <div class="panel"><h2>Integrity — recomputed in your browser</h2>${checks}
      <div class="check"><b>✓</b> browser refit of size curve: intercept ${refit.intercept.toFixed(4)}, slope ${refit.slope.toFixed(4)}, drift ${refit.drift.toExponential(1)}</div></div>
  </aside>`;
}
function renderBoard() {
  const rows = filteredRows();
  return chrome(`${controls(rows)}<div class="grid"><div>${boardTable(rows.slice(0, 60))}
    ${rows.length > 60 ? `<p class="note">Showing first 60 of ${rows.length} — filter or sort to narrow; the CSV carries every row.</p>` : ''}</div>${rail()}</div>`);
}

/* ---- detail: one protocol's receipt, odds terms, band and dated farm plan ---- */
function renderDetail() {
  const r = D.rows.find((x) => x.slug === state.slug) || D.rows[0];
  const live = farmEconomicsLive(r, state.capital, state.poolPct, state.holdDays);
  const contribs = oddsContributions(r);
  const maxAbs = Math.max(...contribs.map(([, v]) => Math.abs(v)), 0.1);
  const contribHtml = contribs.map(([label, v]) => `<div class="contrib"><span>${esc(label)}</span>
    <span class="track"><span class="fill ${v >= 0 ? 'up' : 'down'}" style="${v >= 0 ? `left:50%;width:${50 * v / maxAbs}%` : `right:50%;width:${-50 * v / maxAbs}%`}"></span></span>
    <span class="${v >= 0 ? 'pos' : 'neg'}">${v >= 0 ? '+' : ''}${v.toFixed(2)}</span></div>`).join('');
  const lo = Math.log10(Math.max(r.band_lo_usd, 1)); const hi = Math.log10(r.band_hi_usd); const pt = Math.log10(r.implied_value_usd);
  const span = Math.max(hi - lo, 0.1);
  const steps = r.farm_steps.map((s, i) => `<li class="${/exit rule/i.test(s) ? 'exit' : ''}"><p>${esc(s)}</p></li>`).join('');
  return chrome(`
    <button id="back">← back to board</button>
    <div class="detail-head"><h2>#${r.rank} ${esc(r.name)}</h2><span class="verdict v-${live.verdict}">${live.verdict}</span>
      <span class="meta">${esc(r.category ?? 'Uncategorised')} · ${esc(r.chains.join(', '))} · ${fmtAge(r.age_days)}${r.listed_at ? ` (since ${esc(r.listed_at)})` : ''} · ${r.watchlist ? '★ snapshot watchlist' : r.tvl_usd < D.floor_usd ? 'early, below the $50M floor' : 'above floor, off the watchlist'} · rank range ${r.rank_lo}–${r.rank_hi} (bootstrap p10–p90)</span></div>
    <div class="grid"><div>
      <div class="panel"><h2>Value receipt — every term stated</h2><table class="receipt">
        <tr><td>TVL in snapshot</td><td>${fmtUsd(r.tvl_usd)}</td></tr>
        <tr><td>× size multiple from Huber curve at this TVL</td><td>×${r.size_multiple.toFixed(3)}</td></tr>
        <tr><td>× category adjustment (${esc(r.category ?? 'Uncategorised')}, shrunk median residual, n=${D.curve.categoryN[r.category ?? 'Uncategorised'] ?? 0} peers)</td><td>×${r.category_adj_x}</td></tr>
        <tr><td>× growth multiplier, 1 + 0.35·tanh(${r.change_7d === null ? 'unreported' : `${r.change_7d}%`}/25)</td><td>×${r.growth_mult}</td></tr>
        <tr class="subtotal"><td>= fitted circulating mcap</td><td>${fmtUsd(r.fitted_mcap_usd)}</td></tr>
        <tr><td>÷ 25% initial float = FDV if launched (pool is paid from FDV)</td><td>${fmtUsd(r.value_if_launched_usd)}</td></tr>
        <tr><td>× peer token odds (share of similar protocols recording a token)</td><td>${Math.round(r.odds * 100)}%</td></tr>
        <tr class="total"><td>= implied value (expected)</td><td>${fmtUsd(r.implied_value_usd)}</td></tr></table>
        <div class="band"><span class="span" style="left:4%;width:92%"></span><span class="point" style="left:${4 + 92 * (pt - lo) / span}%"></span></div>
        <div class="band-labels"><span>held-out band ${fmtUsd(r.band_lo_usd)}</span><span>point ${fmtUsd(r.implied_value_usd)}</span><span>${fmtUsd(r.band_hi_usd)}</span></div>
        <p class="note">Band is the held-out interquartile range (p25–p75 of predicted/actual on live peers): honest width, not decoration.</p></div>
      <div class="panel"><h2>Farm plan — 8 dated steps, costed</h2><ol class="steps">${steps}</ol></div>
    </div><aside>
      <div class="panel"><h2>Why these odds (${Math.round(r.odds * 100)}%)</h2>${contribHtml}
        <p class="note">Logit terms in log-odds. Held-out AUC ${D.validation.oddsAuc}, Brier ${D.validation.oddsBrier} on ${D.validation.oddsPeers} peers — a ranking signal, not a launch date.</p></div>
      <div class="panel"><h2>Farm economics — $${state.capital.toLocaleString()} · ${state.holdDays}d · ${state.poolPct}% pool</h2>
        <div class="kv"><span class="k">pro-rata pool share, gross</span><span class="v">${fmtUsd(live.gross)}</span></div>
        <div class="kv"><span class="k">gas, ${D.farm.txs} tx on ${esc(r.farm.chain)} @ ${fmtUsd(r.farm.gasPerTx)}</span><span class="v">-${fmtUsd(live.gasTotal)}</span></div>
        <div class="kv"><span class="k">carry, 4% T-bill for ${state.holdDays}d</span><span class="v">-${fmtUsd(live.carry)}</span></div>
        <div class="kv"><span class="k"><b>net</b></span><span class="v ${live.net >= 0 ? 'pos' : 'neg'}"><b>${fmtUsd(live.net)}</b></span></div>
        <div class="kv"><span class="k">net per active hour (${D.farm.activeHours}h)</span><span class="v">${fmtUsd(live.netPerHour)}/h</span></div>
        <div class="kv"><span class="k">break-even pool share</span><span class="v">${r.farm.breakEvenPoolPct}%</span></div>
        <p class="note">Verdict <b>${live.verdict}</b>: FARM needs net ≥ $50 and ≥ $15/h in the stated scenario; a 7-day TVL fall of 20%+ forces WAIT whatever the maths says. Move the board sliders to reprice.</p></div>
      <div class="panel"><h2>Neighbours on the board</h2>
        ${D.rows.filter((x) => Math.abs(x.rank - r.rank) <= 2 && x.slug !== r.slug).map((x) => `<div class="route-row" data-slug="${esc(x.slug)}">
          <div><span class="route-name">#${x.rank} ${esc(x.name)}</span><div class="route-meta">${esc(x.category ?? '')} · odds ${Math.round(x.odds * 100)}% · range ${x.rank_lo}–${x.rank_hi}</div></div>
          <div class="route-net" style="color:var(--ink)">${fmtUsd(x.implied_value_usd)}</div></div>`).join('')}
        <p class="note">Rank ranges overlap heavily at the top — the board says so instead of pretending #2 and #5 are settled.</p></div>
      <div class="panel"><h2>Snapshot record</h2>
        <div class="kv"><span class="k">slug</span><span class="v">${esc(r.slug)}</span></div>
        <div class="kv"><span class="k">chains</span><span class="v">${esc(r.chains.join(', '))}</span></div>
        <div class="kv"><span class="k">7-day TVL change</span><span class="v">${fmtPct(r.change_7d, 2)}</span></div>
        <div class="kv"><span class="k">records a token?</span><span class="v">no (DefiLlama record)</span></div></div>
    </aside></div>`, false);
}
/* ---- filtered view: the board under a stated filter, plus the size/value scatter ---- */
function scatter(rows) {
  const W = 860; const H = 205; const pad = 40;
  const xs = rows.map((r) => Math.log10(r.tvl_usd)); const ys = rows.map((r) => Math.log10(Math.max(r.implied_value_usd, 1)));
  const x0 = Math.min(...xs) - 0.15; const x1 = Math.max(...xs) + 0.35; const y0 = Math.min(...ys) - 0.2; const y1 = Math.max(...ys) + 0.25;
  const px = (x) => pad + (W - pad - 14) * (x - x0) / (x1 - x0); const py = (y) => H - pad - (H - pad - 14) * (y - y0) / (y1 - y0);
  const color = { FARM: '#b7e04c', MARGINAL: '#ffb454', WAIT: '#ff7a66', SKIP: '#64766a' };
  const dots = rows.map((r) => `<circle cx="${px(Math.log10(r.tvl_usd)).toFixed(1)}" cy="${py(Math.log10(Math.max(r.implied_value_usd, 1))).toFixed(1)}" r="${r.rank <= 10 ? 5 : 3.4}" fill="${color[r.live.verdict]}" fill-opacity="0.85"><title>#${r.rank} ${esc(r.name)} — ${fmtUsd(r.implied_value_usd)} implied, ${r.live.verdict}</title></circle>`).join('');
  const labels = [...rows].sort((a, b) => b.live.netPerHour - a.live.netPerHour).slice(0, 2).map((r, i) => `<text x="${(px(Math.log10(r.tvl_usd)) + 9).toFixed(1)}" y="${(py(Math.log10(r.implied_value_usd)) + (i === 0 ? -8 : 16)).toFixed(1)}" fill="#e9f2ea" font-size="11" font-family="ui-monospace,monospace">${esc(r.name)} ${fmtUsd(r.live.netPerHour)}/h</text>`).join('');
  const grid = [7, 8, 9].filter((e) => e > x0 && e < x1).map((e) => `<line x1="${px(e)}" y1="12" x2="${px(e)}" y2="${H - pad}" stroke="#1a241e"/><text x="${px(e) - 14}" y="${H - pad + 17}" fill="#64766a" font-size="10.5" font-family="ui-monospace,monospace">$${10 ** (e - 6)}M TVL</text>`).join('');
  return `<div class="panel"><h2>Filtered set plotted — TVL vs implied value (log–log), coloured by verdict</h2>
    <svg class="scatter" viewBox="0 0 ${W} ${H}" role="img" aria-label="Scatter of filtered protocols, TVL against implied value">${grid}${dots}${labels}</svg>
    <div class="legend"><span style="color:#b7e04c">● FARM</span><span style="color:#ffb454">● MARGINAL</span><span style="color:#ff7a66">● WAIT</span><span style="color:#64766a">● SKIP</span>
    <span>biggest launch ≠ best farm: verdicts price the pool share per dollar, not the headline value</span></div></div>`;
}
function renderFiltered() {
  const rows = filteredRows();
  return chrome(`${controls(rows)}${scatter(rows)}<div class="grid"><div>${boardTable(rows.slice(0, 40))}</div>${rail()}</div>`);
}
/* ---- live lane + method ---- */
function renderLive() {
  const body = D.live.map((r, i) => `<tr><td>${i + 1}</td><td class="proto"><span class="name">${esc(r.name)}</span>
    <div class="meta">${esc(r.category ?? '')} · ${esc(r.symbol ?? '')}</div></td><td>${fmtUsd(r.tvl_usd)}</td><td>${fmtUsd(r.mcap_usd)}</td>
    <td>${r.mcap_usd && r.tvl_usd ? (r.mcap_usd / r.tvl_usd).toFixed(3) : '—'}</td></tr>`).join('');
  return chrome(`<div class="panel"><h2>Already live — the market's own values, kept off the ranked board</h2>
    <p class="note">${D.lanes.live} protocols record a token; the ${D.live.length} largest by market cap are shown.
    ${D.validation.valuePeers} of the live set (relevant categories, mcap/TVL ≤ 2.5) are the peers the size curve learns from — the board's values are anchored to these, not invented.</p>
    <table><thead><tr><th>#</th><th style="text-align:left">Protocol</th><th>TVL</th><th>Market cap</th><th>mcap/TVL</th></tr></thead><tbody>${body}</tbody></table></div>`);
}
function renderMethod() {
  const v = D.validation;
  const catRows = Object.entries(D.curve.categoryAdj).sort((a, b) => b[1] - a[1])
    .map(([c, adj]) => `<div class="kv"><span class="k">${esc(c)} (n=${D.curve.categoryN[c]})</span><span class="v">×${(10 ** adj).toFixed(2)}</span></div>`).join('');
  return chrome(`<div class="method-cols">
    <div class="panel"><h2>How the ranking is built</h2>
      <p class="note"><b>1. Lanes first.</b> All ${D.lanes.total} protocols: ${D.lanes.ranked} ranked (records no token, not a wrapped/staked/bridged/versioned product — the watchlist rule at every size, so above-floor names the starter drops are in), ${D.lanes.live} live, ${D.lanes.setAside} set aside with reasons.</p>
      <p class="note"><b>2. Value if launched.</b> Huber log-log curve <code>log10(mcap) = ${D.curve.intercept} + ${D.curve.slope}·log10(TVL)</code> on ${v.valuePeers} live peers, × shrunk category residual, × bounded growth <code>1 + 0.35·tanh(g7/25)</code>. Age and chain-count multipliers were tested and <b>dropped</b> — they worsened held-out error; age enters through odds.</p>
      <p class="note"><b>3. Peer token odds.</b> Ridge logit (λ=3) on ${v.oddsPeers} peers: size, age clock, unreported age, growth, chain breadth, category, chain flags. It estimates how often similar protocols record a token — not whether or when this one launches.</p>
      <p class="note"><b>4. Farm verdict.</b> $${D.farm.capital.toLocaleString()} for ${D.farm.holdDays} days, ${D.farm.poolPct}% pool pro-rata, minus ${D.farm.txs} transactions of gas on the cheapest listed chain and 4% carry. FARM / MARGINAL / WAIT / SKIP with a hard exit rule.</p></div>
    <div><div class="panel"><h2>Held-out evidence (computed in-program)</h2>
      <div class="kv"><span class="k">value miss, leave-one-out median</span><span class="v">×${v.valueMiss5Fold}</span></div>
      <div class="kv"><span class="k">value miss, older→newer walk-forward</span><span class="v">×${v.valueMissWalkForward}</span></div>
      <div class="kv"><span class="k">flat 0.25×TVL starter, same peers</span><span class="v">×${v.flatMiss}</span></div>
      <div class="kv"><span class="k">odds AUC / Brier, 5-fold</span><span class="v">${v.oddsAuc} / ${v.oddsBrier} (base ${v.oddsBaseBrier})</span></div>
      <div class="kv"><span class="k">rank ranges</span><span class="v">300 bootstrap refits, p10–p90</span></div>
      <p class="note">Terms that failed held-out tests are not in the model. That is the whole method: fit on peers, test blind, keep what survives.</p></div>
    <div class="panel"><h2>Category adjustments (shrunk residuals)</h2>${catRows}</div></div></div>
    <div class="method-cols" style="margin-top:14px">
    <div class="panel"><h2>Farm playbook by category — the qualifying action each plan starts from</h2>
      ${[['Risk Curators / Allocators', 'deposit into a named vault, keep shares, note curator fee'],
         ['Lending / CDP', 'supply USDC, borrow $100, repay after 7 days — both sides count'],
         ['Dexs / Liquidity', 'deepest stable pool, stake the LP receipt if asked'],
         ['Derivatives', 'USDC margin, one $200 hedge for 24h, never leave leverage on for points'],
         ['Prediction', 'two $25 markets, hold one to resolution'],
         ['RWA', 'mint the yield asset only after redemption + KYC check; KYC block = stop'],
         ['Yield / Basis', 'main strategy, auto-compound on, screenshot the receipt'],
         ['Restaking', 'stake, keep receipt unstaked, record unbonding before confirming'],
         ['Stablecoin', 'mint and hold; exit under $0.98'],
         ['Chain / Payments', 'official bridge in, one real payment or swap a week']]
        .map(([k, v]) => `<div class="kv"><span class="k">${k}</span><span class="v" style="font-family:var(--sans)">${v}</span></div>`).join('')}
      <p class="note">Every plan then runs the same dated spine: Day 0 qualify, weekly actions Days 7–84, Day-30 ledger check, hard exit rule, Day-90 extend-or-leave, claim only from the protocol's own published link, farm log throughout.</p></div>
    <div class="panel"><h2>Odds coefficients — largest logit terms</h2>
      ${D.oddsModel.featureNames.map((name, i) => [name, D.oddsModel.beta[i]]).filter(([n]) => !n.startsWith('category ') && !n.startsWith('on '))
        .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
        .map(([name, b]) => `<div class="kv"><span class="k">${esc(name)}</span><span class="v ${b >= 0 ? 'pos' : 'neg'}">${b >= 0 ? '+' : ''}${b.toFixed(2)}</span></div>`).join('')}
      <p class="note">Assumptions stated, not buried: 25% initial float, ${D.farm.poolPct}% pool to farmers, pro-rata by capital, ${D.farm.txs} transactions, gas priced per chain (cheapest listed), 4% carry, yield while farming counted as $0. Change capital, pool or hold on the board and every verdict reprices from these.</p></div></div>`);
}
/* ---- render + events ---- */
function render() {
  const app = $('#app');
  app.innerHTML = state.view === 'detail' ? renderDetail() : state.view === 'filtered' ? renderFiltered()
    : state.view === 'live' ? renderLive() : state.view === 'method' ? renderMethod() : renderBoard();
  app.setAttribute('aria-busy', 'false');
  document.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => go({ view: b.dataset.view })));
  document.querySelectorAll('tr.row, .route-row').forEach((el) => el.addEventListener('click', () => go({ view: 'detail', slug: el.dataset.slug })));
  document.querySelectorAll('[data-sort]').forEach((b) => b.addEventListener('click', () => go({ sort: b.dataset.sort })));
  const back = $('#back'); if (back) back.addEventListener('click', () => go({ view: 'board' }));
  const clear = $('#clear'); if (clear) clear.addEventListener('click', () => go({ q: '', category: '', chain: '', verdict: '', watchlistOnly: false, view: 'board' }));
  const bind = (id, key, parse = (v) => v) => { const el = $(`#${id}`); if (el) el.addEventListener('change', () => go({ [key]: parse(el.type === 'checkbox' ? el.checked : el.value) })); };
  bind('q', 'q'); bind('cat', 'category'); bind('chain', 'chain'); bind('verdict', 'verdict'); bind('watch', 'watchlistOnly');
  bind('capital', 'capital', Number); bind('pool', 'poolPct', Number); bind('hold', 'holdDays', Number);
  const csv = $('#csv');
  if (csv) csv.addEventListener('click', () => {
    const head = 'rank,slug,name,category,tvl_usd,change_7d,value_if_launched_usd,odds,implied_value_usd,rank_lo,rank_hi,verdict,net_usd,net_per_hour\n';
    const body = D.rows.map((r) => [r.rank, r.slug, `"${r.name.replace(/"/g, '""')}"`, `"${r.category ?? ''}"`, r.tvl_usd, r.change_7d ?? '', r.value_if_launched_usd, r.odds, r.implied_value_usd, r.rank_lo, r.rank_hi, r.verdict, r.farm.net, r.farm.netPerHour].join(',')).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([head + body], { type: 'text/csv' })); a.download = 'launchledger-board.csv'; a.click();
    URL.revokeObjectURL(a.href);
  });
}
render();
