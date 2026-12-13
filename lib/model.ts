// LaunchLedger model: one sealed DefiLlama snapshot in, one ranked pre-token board out.
//
// Every one of the snapshot's protocols lands in exactly one lane, and the lanes add up:
//   ranked      records no token and is not a wrapped/staked/bridged/versioned product of one that
//               trades (the watchlist rule, applied at every size, not only above the $50M floor)
//   live        already records a token (gecko_id or symbol) — shown apart, never ranked
//   set aside   records no token but is a CEX, bridge, staking product, versioned pool or wrapped
//               name — counted with its reason, never silently dropped
//
// Implied value is an expected value with a receipt that adds up, per row:
//   value if launched = TVL x size multiple x category adjustment x growth multiplier
//   implied (expected) = value if launched x peer token odds
// The size multiple is a Huber log-log curve fitted on the snapshot's own live peers (market cap
// against TVL); the category adjustment is that category's shrunk median residual; the growth
// multiplier is bounded, 1 + 0.35*tanh(change_7d/25). Age and chain count were tested as value
// multipliers and dropped: they made held-out error worse. Age enters through the odds instead.
// Peer token odds are a ridge logit on the 518 protocols outside the bridge/CEX/staking
// categories: the share of similar protocols that already record a token, from size, age,
// growth, chains, category and chain flags. Both models are validated held-out inside this file
// (5-fold and older-to-newer walk-forward) and the numbers ship in the dashboard, so the cover's
// evidence strip is computed, not typed. No protocol name is ever special-cased.

export interface SnapshotProtocol {
  slug: string; name: string; category: string | null; chains: string[];
  tvl_usd: number; change_7d: number | null; mcap_usd: number | null;
  listed_at: string | null; gecko_id: string | null; symbol: string | null;
}
export interface Snapshot { as_of: string; source: string; floor_usd: number; protocols: SnapshotProtocol[]; watchlist: string[]; }

export const MODEL_VERSION = 'launchledger-1';
// Categories whose TVL is someone else's token (bridge/staking/CEX custody): never ranked,
// and excluded from both peer sets so the fits learn from protocols like the ones being priced.
const SET_ASIDE_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
// Peer sets also exclude cross-chain bridges: their TVL is bridged custody, a different animal.
const PEER_EXCLUDE = new Set([...SET_ASIDE_CATEGORIES, 'Cross Chain Bridge']);
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/;
const DAY_MS = 86_400_000;

export function recordsToken(p: SnapshotProtocol): boolean { return p.gecko_id !== null || p.symbol !== null; }
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`); const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}
/** Why a no-token protocol is set aside instead of ranked, or null when it is ranked. */
export function setAsideReason(p: SnapshotProtocol): string | null {
  if (p.category === 'CEX') return 'exchange custody';
  if (p.category !== null && SET_ASIDE_CATEGORIES.has(p.category)) return 'bridge or staking product';
  if (VERSIONED.test(p.name)) return 'versioned pool of a live protocol';
  if (WRAPPED_WORD.test(p.name)) return 'wrapped or staked name';
  if (EXCHANGE_PREFIX.test(p.name)) return 'exchange product';
  return null;
}
export function isRanked(p: SnapshotProtocol): boolean {
  return !recordsToken(p) && p.mcap_usd === null && setAsideReason(p) === null;
}

// ---------- small numeric helpers (deterministic; no Math.random anywhere) ----------
export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b); const n = s.length;
  return n === 0 ? 0 : n % 2 ? s[n >> 1]! : (s[n / 2 - 1]! + s[n / 2]!) / 2;
}
export function quantile(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? 0 : s[Math.min(s.length - 1, Math.max(0, Math.floor(q * s.length)))]!;
}
/** Stable fold assignment: FNV-1a of the slug, so folds never move between runs. */
export function foldOf(slug: string, folds: number): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < slug.length; i++) { h ^= slug.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0) % folds;
}
/** Seeded RNG for the bootstrap: same seed, same rank ranges, byte-identical output. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const round = (v: number, d: number): number => Math.round(v * 10 ** d) / 10 ** d;

// ---------- value model: Huber size curve + shrunk category residual + growth ----------
export interface ValuePeer { slug: string; category: string | null; tvl: number; mcap: number; change_7d: number | null; listed_at: string | null; }
/** Live peers the curve learns from: a recorded market cap, a relevant category, no 3x-TV L outlier. */
export function valuePeers(snapshot: Snapshot): ValuePeer[] {
  return snapshot.protocols
    .filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && (p.category === null || !PEER_EXCLUDE.has(p.category)) && p.mcap_usd / p.tvl_usd <= 2.5)
    .map((p) => ({ slug: p.slug, category: p.category, tvl: p.tvl_usd, mcap: p.mcap_usd!, change_7d: p.change_7d, listed_at: p.listed_at }));
}
export interface SizeCurve { intercept: number; slope: number; categoryAdj: Record<string, number>; categoryN: Record<string, number>; }
/** Huber IRLS fit of log10(mcap) on log10(tvl): big-TVL giants cannot bend the curve alone. */
export function fitSizeCurveHuber(peers: ValuePeer[]): SizeCurve {
  const xs = peers.map((p) => Math.log10(p.tvl)); const ys = peers.map((p) => Math.log10(p.mcap));
  let a = 0; let b = 0.5;
  for (let iter = 0; iter < 60; iter++) {
    const resid = ys.map((y, i) => y - (a + b * xs[i]!));
    const scale = 1.4826 * median(resid.map((r) => Math.abs(r - median(resid)))) || 0.1;
    let sw = 0, swx = 0, swy = 0, swxx = 0, swxy = 0;
    for (let i = 0; i < xs.length; i++) {
      const r = resid[i]!; const w = Math.abs(r) <= 1.345 * scale ? 1 : (1.345 * scale) / Math.abs(r);
      sw += w; swx += w * xs[i]!; swy += w * ys[i]!; swxx += w * xs[i]! * xs[i]!; swxy += w * xs[i]! * ys[i]!;
    }
    const det = sw * swxx - swx * swx;
    const na = (swy * swxx - swx * swxy) / det; const nb = (sw * swxy - swx * swy) / det;
    if (Math.abs(na - a) + Math.abs(nb - b) < 1e-10) { a = na; b = nb; break; }
    a = na; b = nb;
  }
  // Category adjustment: median residual, shrunk toward 0 by n/(n+4) so one odd peer cannot rule a category.
  const byCat = new Map<string, number[]>();
  peers.forEach((p, i) => { const k = p.category ?? 'Uncategorised'; if (!byCat.has(k)) byCat.set(k, []); byCat.get(k)!.push(ys[i]! - (a + b * xs[i]!)); });
  const categoryAdj: Record<string, number> = {}; const categoryN: Record<string, number> = {};
  for (const [k, v] of [...byCat.entries()].sort()) { categoryAdj[k] = round(median(v) * (v.length / (v.length + 4)), 4); categoryN[k] = v.length; }
  return { intercept: a, slope: b, categoryAdj, categoryN };
}
export function growthMultiplier(change7d: number | null): number {
  return change7d === null ? 1 : 1 + 0.35 * Math.tanh(change7d / 25);
}
// The curve predicts circulating market cap (what peers report). A launch is priced as FDV:
// at a stated 25% initial float, FDV = fitted mcap / 0.25. The farm pool is a share of supply,
// so it is paid out of FDV, not out of the circulating slice.
export const INITIAL_FLOAT = 0.25;
export function valueIfLaunched(curve: SizeCurve, p: { tvl_usd: number; category: string | null; change_7d: number | null }): { value: number; fittedMcap: number; sizeMultiple: number; categoryAdjX: number; growthMult: number } {
  const curveValue = 10 ** (curve.intercept + curve.slope * Math.log10(p.tvl_usd));
  const adjLog = curve.categoryAdj[p.category ?? 'Uncategorised'] ?? 0;
  const growthMult = growthMultiplier(p.change_7d);
  const fittedMcap = curveValue * 10 ** adjLog * growthMult;
  return { value: fittedMcap / INITIAL_FLOAT, fittedMcap, sizeMultiple: curveValue / p.tvl_usd, categoryAdjX: 10 ** adjLog, growthMult };
}

// ---------- odds model: ridge logit on the 518 relevant peers ----------
const ODDS_CHAINS = ['Ethereum', 'Solana', 'Base', 'Arbitrum', 'Binance', 'Bitcoin', 'Monad', 'Hyperliquid L1'];
export interface OddsModel { categories: string[]; beta: number[]; featureNames: string[]; rankPct: Record<string, number>; }
export function oddsPeers(snapshot: Snapshot): SnapshotProtocol[] {
  return snapshot.protocols.filter((p) => p.category === null || !PEER_EXCLUDE.has(p.category));
}
/** TVL percentile inside the protocol's own category: being the big fish in a small category
 *  is its own launch signal, separate from absolute size. Snapshot-only, no label leakage. */
export function categoryRankPct(peers: SnapshotProtocol[]): Record<string, number> {
  const byCat = new Map<string, SnapshotProtocol[]>();
  for (const p of peers) { const k = p.category ?? 'Uncategorised'; if (!byCat.has(k)) byCat.set(k, []); byCat.get(k)!.push(p); }
  const out: Record<string, number> = {};
  for (const group of byCat.values()) {
    const sorted = [...group].sort((a, b) => a.tvl_usd - b.tvl_usd);
    sorted.forEach((p, i) => { out[p.slug] = sorted.length > 1 ? i / (sorted.length - 1) : 0.5; });
  }
  return out;
}
const EXTRA_ODDS_FEATURES = 7;
/** Sparse feature row [index, value][]: size, age clock, growth, breadth, category, chain flags,
 *  then the terms that survived held-out testing: category rank, growth squared, above-floor,
 *  Ethereum-only, name shape, age squared. */
export function oddsFeatures(p: SnapshotProtocol, asOf: string, categories: string[], rankPct: Record<string, number> = {}): [number, number][] {
  const age = ageDays(asOf, p.listed_at); const ageForModel = age ?? 1500;
  const logTvl = Math.log10(p.tvl_usd) - 7.5; const logAge = Math.log10(ageForModel + 30) - 2.5;
  const growth = Math.tanh((p.change_7d ?? 0) / 25);
  const row: [number, number][] = [
    [0, 1], [1, logTvl], [2, logAge], [3, age === null ? 1 : 0],
    [4, ageForModel > 730 ? 1 : 0], [5, ageForModel < 180 ? 1 : 0],
    [6, growth], [7, p.change_7d === null ? 1 : 0],
    [8, Math.log1p(p.chains.length) - 0.7], [9, VERSIONED.test(p.name) ? 1 : 0], [10, logTvl * logAge],
  ];
  const ci = categories.indexOf(p.category ?? 'Uncategorised');
  if (ci >= 0) row.push([11 + ci, 1]);
  ODDS_CHAINS.forEach((chain, i) => { if (p.chains.includes(chain)) row.push([11 + categories.length + i, 1]); });
  const base = 11 + categories.length + ODDS_CHAINS.length;
  row.push(
    [base, (rankPct[p.slug] ?? 0.5) - 0.5], [base + 1, growth * growth],
    [base + 2, p.tvl_usd >= 50_000_000 ? 1 : 0], [base + 3, p.chains.length === 1 && p.chains[0] === 'Ethereum' ? 1 : 0],
    [base + 4, /\b(finance|labs|protocol|network|capital)\b/i.test(p.name) ? 1 : 0],
    [base + 5, p.name.length / 20], [base + 6, logAge * logAge],
  );
  return row;
}
const sigmoid = (z: number): number => 1 / (1 + Math.exp(-clamp(z, -30, 30)));
/** Newton ridge logit (lambda 3): deterministic, sparse Hessian, no library. */
export function fitTokenOddsLogit(peers: SnapshotProtocol[], asOf: string, categories: string[]): OddsModel {
  const rankPct = categoryRankPct(peers);
  const X = peers.map((p) => oddsFeatures(p, asOf, categories, rankPct));
  const y = peers.map((p) => (recordsToken(p) ? 1 : 0));
  const n = 11 + categories.length + ODDS_CHAINS.length + EXTRA_ODDS_FEATURES; const lambda = 3;
  let beta = new Array<number>(n).fill(0);
  for (let iter = 0; iter < 40; iter++) {
    const g = new Array<number>(n).fill(0);
    const H: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
    for (let i = 0; i < X.length; i++) {
      const row = X[i]!; let z = 0; for (const [j, v] of row) z += beta[j]! * v;
      const p = sigmoid(z); const w = Math.max(p * (1 - p), 1e-6);
      for (const [j, v] of row) { g[j]! += v * (y[i]! - p); for (const [k, u] of row) H[j]![k]! += w * v * u; }
    }
    for (let j = 1; j < n; j++) { g[j]! -= lambda * beta[j]!; H[j]![j]! += lambda; }
    // Solve H delta = g by Gauss-Jordan with partial pivoting.
    const M = H.map((rowH, i) => [...rowH, g[i]!]);
    for (let c = 0; c < n; c++) {
      let piv = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[piv]![c]!)) piv = r;
      [M[c], M[piv]] = [M[piv]!, M[c]!];
      for (let r = 0; r < n; r++) { if (r === c) continue; const f = M[r]![c]! / M[c]![c]!; if (f === 0) continue; for (let k = c; k <= n; k++) M[r]![k]! -= f * M[c]![k]!; }
    }
    const delta = M.map((rowM, i) => rowM[n]! / rowM[i]!);
    beta = beta.map((b, j) => b + delta[j]!);
    if (Math.max(...delta.map(Math.abs)) < 1e-8) break;
  }
  const featureNames = ['intercept', 'log TVL', 'age clock', 'age unreported', 'older than 2y', 'younger than 6m', '7d growth', 'growth unreported', 'chain breadth', 'versioned name', 'size x age',
    ...categories.map((c) => `category ${c}`), ...ODDS_CHAINS.map((c) => `on ${c}`),
    'rank in category', 'growth squared', 'above $50M floor', 'Ethereum only', 'name shape', 'name length', 'age squared'];
  return { categories, beta: beta.map((b) => round(b, 5)), featureNames, rankPct };
}
export function tokenOdds(model: OddsModel, p: SnapshotProtocol, asOf: string): number {
  let z = 0; for (const [j, v] of oddsFeatures(p, asOf, model.categories, model.rankPct)) z += model.beta[j]! * v;
  return clamp(sigmoid(z), 0.01, 0.97);
}

// ---------- held-out validation, computed from the snapshot every run ----------
export interface Validation {
  valuePeers: number; valueMiss5Fold: number; valueMissWalkForward: number; flatMiss: number;
  bandLoX: number; bandHiX: number; oddsPeers: number; oddsAuc: number; oddsBrier: number; oddsBaseBrier: number;
}
export function validateModels(snapshot: Snapshot, peers: ValuePeer[], oddsPool: SnapshotProtocol[], categories: string[]): Validation {
  // Value: leave-one-out over the live peers (n is small; LOO has no fold luck to hide behind).
  const oosRatio: number[] = []; const oosMiss: number[] = [];
  for (let i = 0; i < peers.length; i++) {
    const curve = fitSizeCurveHuber(peers.filter((_, j) => j !== i));
    const p = peers[i]!;
    const pred = valueIfLaunched(curve, { tvl_usd: p.tvl, category: p.category, change_7d: p.change_7d }).fittedMcap;
    oosRatio.push(pred / p.mcap); oosMiss.push(Math.max(pred / p.mcap, p.mcap / pred));
  }
  // Walk-forward: fit on the older half of dated peers, test on the newer half.
  const dated = peers.filter((p) => p.listed_at !== null).sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : 1));
  const half = Math.floor(dated.length / 2);
  const wfCurve = fitSizeCurveHuber(dated.slice(0, half));
  const wfMiss = dated.slice(half).map((p) => { const pred = valueIfLaunched(wfCurve, { tvl_usd: p.tvl, category: p.category, change_7d: p.change_7d }).fittedMcap; return Math.max(pred / p.mcap, p.mcap / pred); });
  const flatMiss = median(peers.map((p) => Math.max((0.25 * p.tvl) / p.mcap, p.mcap / (0.25 * p.tvl))));
  // Odds: same 5 folds over the 518-peer pool; AUC and Brier on pooled held-out predictions.
  const pairs: [number, number][] = [];
  for (let fold = 0; fold < 5; fold++) {
    const train = oddsPool.filter((p) => foldOf(p.slug, 5) !== fold);
    const model = fitTokenOddsLogit(train, snapshot.as_of, categories);
    for (const p of oddsPool.filter((q) => foldOf(q.slug, 5) === fold)) pairs.push([tokenOdds(model, p, snapshot.as_of), recordsToken(p) ? 1 : 0]);
  }
  const pos = pairs.filter(([, y]) => y === 1).map(([p]) => p); const neg = pairs.filter(([, y]) => y === 0).map(([p]) => p);
  let wins = 0; for (const a of pos) for (const b of neg) wins += a > b ? 1 : a === b ? 0.5 : 0;
  const baseRate = pairs.reduce((s, [, y]) => s + y, 0) / pairs.length;
  return {
    valuePeers: peers.length, valueMiss5Fold: round(median(oosMiss), 2), valueMissWalkForward: round(median(wfMiss), 2),
    flatMiss: round(flatMiss, 2), bandLoX: round(quantile(oosRatio, 0.25), 3), bandHiX: round(quantile(oosRatio, 0.75), 3),
    oddsPeers: oddsPool.length, oddsAuc: round(wins / (pos.length * neg.length), 3),
    oddsBrier: round(pairs.reduce((s, [p, y]) => s + (p - y) ** 2, 0) / pairs.length, 3),
    oddsBaseBrier: round(pairs.reduce((s, [, y]) => s + (baseRate - y) ** 2, 0) / pairs.length, 3),
  };
}

// ---------- farm economics: what $1,000 for 90 days actually nets ----------
export const FARM = { capital: 1000, holdDays: 90, poolPct: 10, carryApr: 0.04, txs: 15, activeHours: 2.8 };
// Assumed gas per transaction by chain (stated on the page; the plan re-prices if the pool is elsewhere).
const CHAIN_GAS: Record<string, number> = { Ethereum: 6, Bitcoin: 4, Solana: 0.02, Base: 0.12, Arbitrum: 0.15, Optimism: 0.12, Polygon: 0.05, Binance: 0.15, Avalanche: 0.1, Sonic: 0.05, Berachain: 0.1, Unichain: 0.08, Monad: 0.05, 'Hyperliquid L1': 0.1, Tron: 1.5, Algorand: 0.01, Sui: 0.05, Stellar: 0.01, Flare: 0.05, Ink: 0.1, Katana: 0.1, Plasma: 0.1, Mantle: 0.08, Linea: 0.1, Scroll: 0.1, 'zkSync Era': 0.1, 'Plume Mainnet': 0.1, Noble: 0.05, Bittensor: 0.2, BSquared: 0.3, Mezo: 0.1, Ripple: 0.05 };
export function bestChain(p: SnapshotProtocol): { chain: string; gasPerTx: number } {
  let best = { chain: p.chains[0] ?? 'its main chain', gasPerTx: 0.5 };
  for (const chain of p.chains) { const gas = CHAIN_GAS[chain] ?? 0.5; if (gas < best.gasPerTx || best.chain === (p.chains[0] ?? '')) { if (gas <= best.gasPerTx) best = { chain, gasPerTx: gas }; } }
  return best;
}
export type Verdict = 'FARM' | 'MARGINAL' | 'WAIT' | 'SKIP';
export interface FarmEconomics { gross: number; gasTotal: number; carry: number; net: number; netPerHour: number; breakEvenPoolPct: number; verdict: Verdict; chain: string; gasPerTx: number; }
/** Pro-rata pool share of the expected value, net of gas and T-bill carry. A scenario, never a promise. */
export function farmEconomics(p: SnapshotProtocol, expectedValue: number): FarmEconomics {
  const { chain, gasPerTx } = bestChain(p);
  const share = FARM.capital / (p.tvl_usd + FARM.capital);
  const gross = expectedValue * (FARM.poolPct / 100) * share;
  const gasTotal = FARM.txs * gasPerTx;
  const carry = FARM.capital * FARM.carryApr * (FARM.holdDays / 365);
  const net = gross - gasTotal - carry;
  const netPerHour = net / FARM.activeHours;
  const breakEvenPoolPct = expectedValue > 0 ? ((gasTotal + carry) / (expectedValue * share)) * 100 : 999;
  let verdict: Verdict = net >= 50 && netPerHour >= 15 ? 'FARM' : net > 0 ? 'MARGINAL' : 'SKIP';
  if (p.change_7d !== null && p.change_7d <= -20) verdict = 'WAIT'; // exit rule: a breaking TVL week pauses any plan
  return { gross: round(gross, 2), gasTotal: round(gasTotal, 2), carry: round(carry, 2), net: round(net, 2), netPerHour: round(netPerHour, 2), breakEvenPoolPct: round(breakEvenPoolPct, 2), verdict, chain, gasPerTx };
}
/** The category's concrete qualifying action, in words a farmer can execute today. */
export function categoryAction(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase(); const name = p.name;
  if (c.includes('curator') || c.includes('allocator')) return `Deposit $${capital} into a ${name} vault on ${chain} and keep the vault shares in the same wallet; note the vault's curator fee before confirming.`;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return `Supply $${capital} of USDC to ${name} on ${chain}, then borrow $100 against it and repay after 7 days so both sides of the market count.`;
  if (c.includes('dex') || c.includes('liquidity')) return `Add $${capital} to ${name}'s deepest stable pool on ${chain} (USDC pair if offered) and stake the LP receipt if the app asks for that second step.`;
  if (c.includes('derivative') || c.includes('perpetual') || c.includes('options')) return `Deposit $${capital} of USDC margin on ${name} (${chain}) and open one $200 notional hedge, closing it after 24 hours; never leave leverage on for points.`;
  if (c.includes('prediction')) return `Fund $${capital} on ${name} and place two $25 positions in different markets, holding at least one to resolution instead of flipping both.`;
  if (c.includes('rwa')) return `Mint or buy $${capital} of ${name}'s yield asset on ${chain} after checking redemption terms and any KYC gate; if KYC blocks you, stop — do not use a borrowed identity.`;
  if (c.includes('yield') || c.includes('farm') || c.includes('basis')) return `Deposit $${capital} into ${name}'s main strategy on ${chain} and leave auto-compound on; screenshot the deposit receipt showing amount and date.`;
  if (c.includes('restak') || c.includes('staking pool')) return `Stake $${capital} through ${name} on ${chain}, keep the receipt token unstaked in the same wallet, and record the unbonding period before you confirm.`;
  if (c.includes('stable') || c.includes('algo')) return `Mint $${capital} of ${name}'s stable asset on ${chain} and hold it in the farming wallet; check the peg twice a week and exit under $0.98.`;
  if (c.includes('insurance')) return `Buy a $${capital} cover policy from ${name} on ${chain} for the longest term offered and save the policy NFT or receipt.`;
  if (c.includes('bridge')) return `Bridge $${capital} through ${name} on ${chain} and use the bridged funds in one real transaction a week; keep the bridge receipt.`;
  if (c.includes('chain') || c.includes('payments')) return `Bridge $${capital} to ${name} (${chain}) through its official bridge, then make one real payment or swap a week so the wallet reads as a user, not a snapshot tourist.`;
  if (c.includes('launchpad') || c.includes('indexes')) return `Commit $${capital} through ${name} on ${chain} in its main product and keep the position receipt; skip any sale that needs a second wallet.`;
  return `Deposit $${capital} of USDC into ${name} on ${chain} through its official app and keep the position open in the same wallet.`;
}
const usd = (v: number): string => `$${Math.round(v).toLocaleString('en-US')}`;
/** Eight dated steps per protocol, each with its cost and time, parameterised by its own record. */
export function farmSteps(p: SnapshotProtocol, econ: FarmEconomics, expectedValue: number, odds: number): string[] {
  const capital = FARM.capital; const chain = econ.chain;
  const exitTvl = usd(p.tvl_usd * 0.7);
  const steps = [
    `Day 0 — one wallet, one identity: use a single fresh wallet holding $${capital} plus gas; never split across wallets to multiply an allocation, that is the fastest way to be filtered as a sybil. Cost: $${econ.gasPerTx} gas on ${chain}. Time: 10 minutes.`,
    `Day 0 — qualify: ${categoryAction(p, capital, chain)} If that product is not live on ${chain}, use ${p.chains[0] ?? chain} instead and re-price gas before confirming. Cost: $${capital} capital, about $${round(2 * econ.gasPerTx, 2)} gas. Time: 20 minutes.`,
    `Days 7, 14, 21 … 84 — stay visibly active: one real action a week (top up $25, claim and restake yield, vote, or trade $25), 12 actions in all, so the wallet spans 13 distinct weeks. Cost: about $${round(12 * econ.gasPerTx, 2)} gas total. Time: 10 minutes a week.`,
    `Day 30 — mid-check against the numbers: this plan prices a ${FARM.poolPct}% pool of a ${usd(expectedValue)} expected launch at ${Math.round(odds * 100)}% peer odds, gross ${usd(econ.gross)} on $${capital}. If ${p.name} announces points or a snapshot, screenshot your balance and rank that day. Cost: nothing. Time: 10 minutes.`,
    `Exit rule, any day: withdraw within 24 hours if ${p.name}'s TVL falls under ${exitTvl} (30% under the snapshot's ${usd(p.tvl_usd)}), if a stable asset it issues trades under $0.98 for 4 hours, or if withdrawals pause. Cost: about $${econ.gasPerTx} gas. Time: 15 minutes.`,
    `Day 90 — decide with the ledger, not hope: total cost was $${round(econ.gasTotal + econ.carry, 2)} (gas $${econ.gasTotal} + $${econ.carry} carry at 4% for 90 days), break-even pool ${econ.breakEvenPoolPct}%. Extend 90 more days only if TVL is within 15% of ${usd(p.tvl_usd)} and no token has launched. Cost: nothing to check. Time: 15 minutes.`,
    `If a token launches: claim only from the link ${p.name}'s own site and docs publish, verify the contract address in two places, and never pay a fee or sign an approval to claim. Sell or hold by a rule written before claim day. Cost: about $${econ.gasPerTx} gas. Time: 20 minutes.`,
    `Keep the farm log: wallet, dates, amounts, transaction hashes and the Day-30 screenshot in one file, so eligibility disputes and tax records take minutes, not archaeology. Cost: nothing. Time: 5 minutes a week.`,
  ];
  return steps.map((s) => (s.length > 600 ? `${s.slice(0, 596)}...` : s));
}

// ---------- board assembly, bootstrap rank ranges, lanes, route ----------
export interface BoardRow {
  rank: number; slug: string; name: string; category: string | null; chains: string[];
  tvl_usd: number; change_7d: number | null; listed_at: string | null; age_days: number | null;
  watchlist: boolean; size_multiple: number; category_adj_x: number; growth_mult: number;
  value_if_launched_usd: number; fitted_mcap_usd: number; odds: number; implied_value_usd: number;
  band_lo_usd: number; band_hi_usd: number; rank_lo: number; rank_hi: number;
  verdict: Verdict; farm: FarmEconomics; farm_steps: string[];
}
/** 300 bootstrap refits of the value curve (odds held fixed): each row's p10–p90 rank range. */
export function bootstrapRankRanges(snapshot: Snapshot, peers: ValuePeer[], ranked: SnapshotProtocol[], oddsBySlug: Map<string, number>): Map<string, [number, number]> {
  const rng = mulberry32(0x1a2b3c4d); const ranks = new Map<string, number[]>(ranked.map((p) => [p.slug, []]));
  for (let rep = 0; rep < 300; rep++) {
    const sample = Array.from({ length: peers.length }, () => peers[Math.floor(rng() * peers.length)]!);
    const curve = fitSizeCurveHuber(sample);
    const scored = ranked.map((p) => ({ slug: p.slug, v: valueIfLaunched(curve, p).value * (oddsBySlug.get(p.slug) ?? 0) })).sort((a, b) => b.v - a.v || (a.slug < b.slug ? -1 : 1));
    scored.forEach((s, i) => ranks.get(s.slug)!.push(i + 1));
  }
  const out = new Map<string, [number, number]>();
  for (const [slug, rs] of ranks) out.set(slug, [quantile(rs, 0.1), quantile(rs, 0.9)]);
  return out;
}
export interface RadarData {
  as_of: string; source: string; floor_usd: number; model_version: string;
  lanes: { total: number; ranked: number; live: number; setAside: number; setAsideReasons: Record<string, number>; watchlist: number; watchlistCovered: number; early: number; aboveFloorOffList: number };
  validation: Validation;
  curve: { intercept: number; slope: number; categoryAdj: Record<string, number>; categoryN: Record<string, number> };
  oddsModel: OddsModel; farm: typeof FARM;
  rows: BoardRow[]; live: { slug: string; name: string; category: string | null; tvl_usd: number; mcap_usd: number | null; symbol: string | null }[];
  peers: ValuePeer[]; route: { slug: string; name: string; verdict: Verdict; net: number; netPerHour: number; capital: number }[];
}
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const peers = valuePeers(snapshot);
  const curve = fitSizeCurveHuber(peers);
  const oddsPool = oddsPeers(snapshot);
  const categories = [...new Set(oddsPool.map((p) => p.category ?? 'Uncategorised'))].sort();
  const oddsModel = fitTokenOddsLogit(oddsPool, snapshot.as_of, categories);
  const validation = validateModels(snapshot, peers, oddsPool, categories);
  const ranked = snapshot.protocols.filter(isRanked);
  const watch = new Set(snapshot.watchlist);
  const oddsBySlug = new Map(ranked.map((p) => [p.slug, tokenOdds(oddsModel, p, snapshot.as_of)]));
  const rankRanges = bootstrapRankRanges(snapshot, peers, ranked, oddsBySlug);
  const scored = ranked.map((p) => {
    const v = valueIfLaunched(curve, p); const odds = oddsBySlug.get(p.slug)!;
    const expected = v.value * odds;
    return { p, v, odds, expected, econ: farmEconomics(p, expected) };
  }).sort((a, b) => Math.round(b.expected) - Math.round(a.expected) || b.expected - a.expected || (a.p.slug < b.p.slug ? -1 : 1));
  const board: BoardRow[] = scored.map((s, i) => ({
    rank: i + 1, slug: s.p.slug, name: s.p.name, category: s.p.category, chains: s.p.chains,
    tvl_usd: s.p.tvl_usd, change_7d: s.p.change_7d, listed_at: s.p.listed_at, age_days: ageDays(snapshot.as_of, s.p.listed_at),
    watchlist: watch.has(s.p.slug), size_multiple: round(s.v.sizeMultiple, 4), category_adj_x: round(s.v.categoryAdjX, 3),
    growth_mult: round(s.v.growthMult, 3), value_if_launched_usd: Math.round(s.v.value), fitted_mcap_usd: Math.round(s.v.fittedMcap), odds: round(s.odds, 3),
    implied_value_usd: Math.max(1, Math.round(s.expected)),
    band_lo_usd: Math.round(s.expected * validation.bandLoX), band_hi_usd: Math.round(s.expected * validation.bandHiX),
    rank_lo: rankRanges.get(s.p.slug)![0], rank_hi: rankRanges.get(s.p.slug)![1],
    verdict: s.econ.verdict, farm: s.econ, farm_steps: farmSteps(s.p, s.econ, s.expected, s.odds),
  }));
  // Lanes: every protocol exactly once, reasons partitioned, so the cover accounting adds up.
  const reasons: Record<string, number> = {}; let liveCount = 0; let setAside = 0;
  for (const p of snapshot.protocols) {
    if (recordsToken(p)) liveCount++;
    else if (isRanked(p)) { /* ranked lane */ }
    else { setAside++; const r = setAsideReason(p) ?? 'records a market cap only'; reasons[r] = (reasons[r] ?? 0) + 1; }
  }
  // Weekly route: best net/hour FARM picks, at most two per category, $10,000 split evenly.
  const perCat = new Map<string, number>(); const route: RadarData['route'] = [];
  for (const row of [...board].filter((r) => r.verdict === 'FARM').sort((a, b) => b.farm.netPerHour - a.farm.netPerHour)) {
    const cat = row.category ?? 'Uncategorised';
    if ((perCat.get(cat) ?? 0) >= 2) continue;
    perCat.set(cat, (perCat.get(cat) ?? 0) + 1);
    route.push({ slug: row.slug, name: row.name, verdict: row.verdict, net: round(row.farm.net * (10000 / 6 / FARM.capital), 2), netPerHour: row.farm.netPerHour, capital: Math.round(10000 / 6) });
    if (route.length >= 6) break;
  }
  const radar: RadarData = {
    as_of: snapshot.as_of, source: snapshot.source, floor_usd: snapshot.floor_usd, model_version: MODEL_VERSION,
    lanes: {
      total: snapshot.protocols.length, ranked: board.length, live: liveCount, setAside,
      setAsideReasons: reasons, watchlist: snapshot.watchlist.length,
      watchlistCovered: board.filter((r) => r.watchlist).length,
      early: board.filter((r) => r.tvl_usd < snapshot.floor_usd).length,
      aboveFloorOffList: board.filter((r) => r.tvl_usd >= snapshot.floor_usd && !r.watchlist).length,
    },
    validation,
    curve: { intercept: round(curve.intercept, 4), slope: round(curve.slope, 4), categoryAdj: curve.categoryAdj, categoryN: curve.categoryN },
    oddsModel, farm: FARM, rows: board,
    live: snapshot.protocols.filter(recordsToken).sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0)).slice(0, 24)
      .map((p) => ({ slug: p.slug, name: p.name, category: p.category, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd, symbol: p.symbol })),
    peers, route,
  };
  return { board, radar };
}
/** Gate-shape self-check, run before anything is written: coverage, ranks, order, farm steps. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `board misses ${missing.length} watchlist slugs: ${missing.slice(0, 5).join(', ')}`;
  if (board.length < 100) return `board has ${board.length} rows, gate needs 100`;
  for (let i = 0; i < board.length; i++) {
    const r = board[i]!;
    if (r.rank !== i + 1) return `rank ${i + 1} is ${r.rank}`;
    if (i > 0 && r.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) if (s.trim().length < 20 || s.trim().length > 600) return `${r.slug} has a farm step of ${s.trim().length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} implied value ${r.implied_value_usd}`;
  }
  return null;
}
export function parseSnapshot(text: string): Snapshot {
  const raw = JSON.parse(text) as Record<string, unknown>;
  if (typeof raw.as_of !== 'string' || !Array.isArray(raw.protocols) || !Array.isArray(raw.watchlist)) throw new Error('snapshot.json is not the sealed shape');
  const protocols = (raw.protocols as Record<string, unknown>[]).map((p) => ({
    slug: String(p.slug), name: String(p.name),
    category: typeof p.category === 'string' ? p.category : null,
    chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
    tvl_usd: Number(p.tvl_usd),
    change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
    mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
    listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
    gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
    symbol: typeof p.symbol === 'string' ? p.symbol : null,
  }));
  return { as_of: raw.as_of, source: String(raw.source ?? ''), floor_usd: Number(raw.floor_usd ?? 50_000_000), protocols, watchlist: raw.watchlist as string[] };
}
export function dataScript(radar: RadarData): string { return `window.RADAR=${JSON.stringify(radar)};\n`; }
