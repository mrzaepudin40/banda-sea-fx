// Deterministic synthetic check of the sizing choice (not a forecast).
// Correlated daily forex returns with persistent trends: a shared dollar
// factor plus pair noise. Compares a small 4-pair book with the shipped
// 9-pair, dollar-capped book over the race shape actually faced: two flat
// splits already banked, then three live trading days.
// Run: node node/simulate.mjs
import { mppmGamma10 } from './strategy.mjs';

// mulberry32: small deterministic PRNG so every run prints the same numbers.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normal(rand) {
  const u = Math.max(rand(), 1e-12);
  const v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

const PAIRS = [
  { name: 'EUR-USD', usd: -1, vol: 0.0045 },
  { name: 'GBP-USD', usd: -1, vol: 0.005 },
  { name: 'AUD-USD', usd: -1, vol: 0.0055 },
  { name: 'USD-CAD', usd: 1, vol: 0.004 },
  { name: 'USD-CHF', usd: 1, vol: 0.0045 },
  { name: 'USD-JPY', usd: 1, vol: 0.0055 },
  { name: 'USD-MXN', usd: 1, vol: 0.007 },
  { name: 'EUR-GBP', usd: 0, vol: 0.003 },
  { name: 'EUR-JPY', usd: 0, vol: 0.005 },
];

function runBook({ pairCount, gross, netUsdCap, trials = 4000, seed = 20261230 }) {
  const rand = rng(seed);
  const pairs = PAIRS.slice(0, pairCount);
  const scores = [];
  const profits = [];
  for (let t = 0; t < trials; t++) {
    // Persistent latent trend per pair, refreshed slowly.
    const trend = pairs.map(() => normal(rand) * 0.55);
    const daily = [0, 0]; // two flat splits before joining
    for (let day = 0; day < 3; day++) {
      const usdShock = normal(rand) * 0.0035;
      // Signal the bot would see: latent trend plus estimation noise.
      const raw = pairs.map((p, i) => Math.tanh(trend[i] + normal(rand) * 0.7) / p.vol);
      const grossRaw = raw.reduce((a, x) => a + Math.abs(x), 0);
      let weights = raw.map((x) => (x / grossRaw) * gross);
      const netUsd = weights.reduce((a, w, i) => a + pairs[i].usd * w, 0);
      if (Math.abs(netUsd) > netUsdCap) {
        const scale = netUsdCap / Math.abs(netUsd);
        weights = weights.map((w, i) => (pairs[i].usd !== 0 ? w * scale : w));
      }
      let ret = 0;
      pairs.forEach((p, i) => {
        const pairRet = trend[i] * p.vol * 0.55 + p.usd * usdShock + normal(rand) * p.vol * 0.8;
        ret += weights[i] * pairRet;
        trend[i] = trend[i] * 0.75 + normal(rand) * 0.35;
      });
      ret -= 0.0004; // spread/financing drag on a leveraged book
      daily.push(Math.max(ret, -0.025)); // guard stop approximates the left tail
    }
    scores.push(mppmGamma10(daily));
    profits.push(daily.reduce((a, r) => a * (1 + r), 1) - 1);
  }
  const quantile = (xs, q) => [...xs].sort((a, b) => a - b)[Math.floor(q * xs.length)];
  return {
    medianMppm: quantile(scores, 0.5),
    p75Mppm: quantile(scores, 0.75),
    medianProfitPct: quantile(profits, 0.5) * 100,
    p75ProfitPct: quantile(profits, 0.75) * 100,
    beatParShare: scores.filter((s) => s > 0).length / scores.length,
  };
}

for (const cfg of [
  { label: 'small book  (4 pairs, gross 1.8x, no bloc cap)', pairCount: 4, gross: 1.8, netUsdCap: 99 },
  { label: 'shipped v2  (9 pairs, gross 4.6x, bloc cap 2.8x)', pairCount: 9, gross: 4.6, netUsdCap: 2.8 },
  { label: 'hot book    (9 pairs, gross 5.5x, bloc cap 3.5x)', pairCount: 9, gross: 5.5, netUsdCap: 3.5 },
]) {
  const r = runBook(cfg);
  console.log(
    `${cfg.label}: median MPPM ${r.medianMppm.toFixed(3)}, p75 ${r.p75Mppm.toFixed(3)}, ` +
    `median profit ${r.medianProfitPct.toFixed(2)}%, p75 ${r.p75ProfitPct.toFixed(2)}%, ` +
    `beat par ${(r.beatParShare * 100).toFixed(0)}%`,
  );
}
