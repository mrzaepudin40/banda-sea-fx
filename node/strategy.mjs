// Banda Sea FX — strategy core (pure functions, no I/O).
// A diversified major-pair forex trend desk for a five-trading-day paper race
// scored by annualized MPPM (gamma = 10). Gamma 10 taxes daily variance about
// five times harder than it rewards daily return, so the book is built for a
// steady, repeatable daily edge: many small, volatility-scaled, long/short
// trend positions instead of one leveraged coin flip.

// One venue per pair (Massive FX list, verified live against
// GET /v1/instruments?asset_class=fx): seven dollar pairs plus the EUR/GBP
// and EUR/JPY crosses, which carry trend exposure without adding to the
// net dollar bloc.
export const UNIVERSE = [
  { symbol: 'EUR-USD.MASSIVE_FX', yahoo: 'EURUSD=X', base: 'EUR', quote: 'USD', qtyIncrement: 1 },
  { symbol: 'GBP-USD.MASSIVE_FX', yahoo: 'GBPUSD=X', base: 'GBP', quote: 'USD', qtyIncrement: 1 },
  { symbol: 'AUD-USD.MASSIVE_FX', yahoo: 'AUDUSD=X', base: 'AUD', quote: 'USD', qtyIncrement: 1 },
  { symbol: 'USD-CAD.MASSIVE_FX', yahoo: 'USDCAD=X', base: 'USD', quote: 'CAD', qtyIncrement: 1 },
  { symbol: 'USD-CHF.MASSIVE_FX', yahoo: 'USDCHF=X', base: 'USD', quote: 'CHF', qtyIncrement: 1 },
  { symbol: 'USD-JPY.MASSIVE_FX', yahoo: 'USDJPY=X', base: 'USD', quote: 'JPY', qtyIncrement: 1 },
  { symbol: 'USD-MXN.MASSIVE_FX', yahoo: 'USDMXN=X', base: 'USD', quote: 'MXN', qtyIncrement: 1 },
  { symbol: 'EUR-GBP.MASSIVE_FX', yahoo: 'EURGBP=X', base: 'EUR', quote: 'GBP', qtyIncrement: 1 },
  { symbol: 'EUR-JPY.MASSIVE_FX', yahoo: 'EURJPY=X', base: 'EUR', quote: 'JPY', qtyIncrement: 1 },
];

export const PARAMS = {
  // Joining mid-race with two flat splits already banked, a 1.8x book cannot
  // reach a paid place: the live cutoff already needs roughly +2.3% total.
  // A diversified 4.6x book with a capped dollar bloc targets +0.7% to +1.4%
  // on each remaining trading day while the guard keeps the left tail thin.
  grossBudget: 4.6, // target gross exposure as a multiple of equity
  perPairCap: 1.0, // max |weight| per pair, multiple of equity
  netUsdCap: 2.8, // max |net dollar-bloc exposure|, multiple of equity
  orderCap: 0.19, // one opening order may add at most 25% of equity; stay inside
  rebalanceBand: 0.03, // ignore deltas smaller than 3% of equity
  maxOrdersPerPair: 6,
  dayLossCut: 0.01, // cut gross hard after a -1.0% trading day
  dayLossStop: 0.018, // flatten and pause after a -1.8% trading day
  dayGainLock: 0.012, // de-risk to lock a +1.2% trading day
  dayGainLockHard: 0.022, // de-risk further after +2.2%
};

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

export function ema(values, span) {
  if (!values.length) return NaN;
  const k = 2 / (span + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i++) out = values[i] * k + out * (1 - k);
  return out;
}

export function stdev(xs) {
  if (xs.length < 2) return 0;
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (xs.length - 1));
}

/** Hourly log-return volatility, annualized to a trading-day scale. */
export function dailyVol(closes) {
  const rets = [];
  for (let i = Math.max(1, closes.length - 72); i < closes.length; i++) {
    if (closes[i] > 0 && closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  return stdev(rets) * Math.sqrt(24);
}

/**
 * Composite trend score in [-1, 1] from hourly closes. Four lenses, all in
 * daily-vol units: fast/slow EMA separation, 24h and 72h momentum, and
 * position inside the 48h range (breakout pressure). A stretch fade trims
 * the score when price sits more than 2.5 daily vols from its 48h mean, so
 * the book stops chasing a move that has already paid.
 */
export function trendScore(closes) {
  if (!Array.isArray(closes) || closes.length < 80) return 0;
  const price = closes[closes.length - 1];
  const vol = Math.max(dailyVol(closes), 0.0015);
  const emaGap = (ema(closes.slice(-96), 8) - ema(closes.slice(-160), 32)) / price;
  const mom24 = Math.log(price / closes[closes.length - 25]);
  const mom72 = Math.log(price / closes[closes.length - 73]);
  const window48 = closes.slice(-48);
  const hi = Math.max(...window48);
  const lo = Math.min(...window48);
  const rangePos = hi > lo ? (2 * (price - lo)) / (hi - lo) - 1 : 0;
  const mean48 = window48.reduce((a, b) => a + b, 0) / window48.length;
  const stretch = Math.log(price / mean48) / vol;
  const fade = Math.abs(stretch) > 2.5 ? -Math.sign(stretch) * (Math.abs(stretch) - 2.5) * 0.35 : 0;
  const z = (emaGap / vol) * 1.5 + (mom24 / vol) * 0.8 + (mom72 / vol) * 0.55 + rangePos * 0.35 + fade;
  return Math.tanh(z);
}

/** Signed dollar-bloc exposure of a weight: long EUR/USD is short dollars. */
export function usdExposure(pair, weight) {
  if (pair.quote === 'USD') return -weight;
  if (pair.base === 'USD') return weight;
  return 0;
}

/** US-dollar value of one unit of the pair, using reference prices for crosses. */
export function unitValueUsd(pair, price, refPrices = {}) {
  if (pair.quote === 'USD') return price;
  if (pair.base === 'USD') return 1;
  if (pair.quote === 'GBP' && refPrices['GBP-USD'] > 0) return price * refPrices['GBP-USD'];
  if (pair.quote === 'JPY' && refPrices['USD-JPY'] > 0) return price / refPrices['USD-JPY'];
  throw new Error(`No USD conversion for ${pair.symbol}`);
}

/**
 * Target weights (signed, multiple of equity) for every pair in the universe.
 * Weight is proportional to trend score divided by daily volatility, scaled
 * so the gross book meets the budget, then capped per pair.
 */
export function targetWeights(seriesBySymbol, params = PARAMS) {
  const rows = [];
  for (const pair of UNIVERSE) {
    const closes = seriesBySymbol[pair.symbol] ?? [];
    const score = trendScore(closes);
    const vol = Math.max(dailyVol(closes), 0.002);
    rows.push({ symbol: pair.symbol, score, vol, raw: score / vol });
  }
  const grossRaw = rows.reduce((a, r) => a + Math.abs(r.raw), 0);
  const weights = {};
  if (grossRaw <= 0) {
    for (const r of rows) weights[r.symbol] = 0;
    return { weights, rows, gross: 0 };
  }
  // Conviction scaling: a tape where every pair agrees earns the full
  // budget; a muddled tape trades smaller instead of forcing exposure.
  const conviction = rows.reduce((a, r) => a + Math.abs(r.score), 0) / Math.max(rows.length, 1);
  const budget = params.grossBudget * clamp(0.45 + conviction, 0.45, 1);
  for (const r of rows) {
    weights[r.symbol] = clamp((r.raw / grossRaw) * budget, -params.perPairCap, params.perPairCap);
  }
  // Dollar-bloc cap: seven of the nine pairs are the same dollar trade in
  // different clothes. Scale that bloc down together, keep the crosses.
  const pairBySymbol = Object.fromEntries(UNIVERSE.map((p) => [p.symbol, p]));
  const netUsd = Object.entries(weights).reduce(
    (a, [symbol, w]) => a + usdExposure(pairBySymbol[symbol], w), 0,
  );
  if (Math.abs(netUsd) > params.netUsdCap) {
    const scale = params.netUsdCap / Math.abs(netUsd);
    for (const pair of UNIVERSE) {
      if (usdExposure(pair, 1) !== 0) weights[pair.symbol] *= scale;
    }
  }
  const gross = Object.values(weights).reduce((a, w) => a + Math.abs(w), 0);
  const netUsdAfter = Object.entries(weights).reduce(
    (a, [symbol, w]) => a + usdExposure(pairBySymbol[symbol], w), 0,
  );
  return { weights, rows, gross, conviction, netUsd: netUsdAfter };
}

/** Equity guard: returns a gross multiplier and whether to flatten. */
export function guardState({ equity, dayStartEquity, peakEquity }, params = PARAMS) {
  if (!(equity > 0) || !(dayStartEquity > 0)) return { multiplier: 1, flatten: false, dayReturn: 0 };
  const dayReturn = equity / dayStartEquity - 1;
  const drawdown = peakEquity > 0 ? equity / peakEquity - 1 : 0;
  if (dayReturn <= -params.dayLossStop || drawdown <= -0.03) {
    return { multiplier: 0, flatten: true, dayReturn, drawdown };
  }
  if (dayReturn <= -params.dayLossCut) return { multiplier: 0.35, flatten: false, dayReturn, drawdown };
  // Gamma 10 pays for steady days, not heroic ones: bank a strong day by
  // shrinking the book instead of giving the split back in the last hours.
  if (dayReturn >= params.dayGainLockHard) return { multiplier: 0.3, flatten: false, dayReturn, drawdown };
  if (dayReturn >= params.dayGainLock) return { multiplier: 0.55, flatten: false, dayReturn, drawdown };
  return { multiplier: 1, flatten: false, dayReturn, drawdown };
}

// --- Race calendar (New York time) -------------------------------------------
// Trading days end 17:00 New York: Dec 28, 29, 30, 31 and Jan 4.
// Closed Dec 31 17:00 -> Jan 3 17:00; daily rollover pause 16:55-17:15.
export function nyParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: (Number(parts.hour) % 24) * 60 + Number(parts.minute),
  };
}

export function sessionPhase(date = new Date()) {
  const { date: d, minutes } = nyParts(date);
  const closeStart = '2026-12-31';
  const reopen = '2027-01-03';
  if ((d === closeStart && minutes >= 17 * 60) || (d > closeStart && d < reopen) || (d === reopen && minutes < 17 * 60)) {
    return 'closed';
  }
  if (d > '2027-01-04' || (d === '2027-01-04' && minutes >= 16 * 60 + 55)) return 'closed';
  if (minutes >= 16 * 60 + 55 && minutes < 17 * 60 + 15) return 'rollover';
  if ((d === '2026-12-31' || d === '2027-01-04') && minutes >= 16 * 60 + 20) return 'flatten';
  return 'trade';
}

/** Trading-day key: the 17:00 New York cut starts the next trading day. */
export function tradingDayKey(date = new Date()) {
  const { date: d, minutes } = nyParts(date);
  if (minutes < 17 * 60) return d;
  const next = new Date(`${d}T12:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
}

/**
 * Plan the orders that move current positions toward target weights.
 * Each opening tranche stays under the 25%-of-equity single-order cap;
 * a sign flip closes the old position exactly before opening the new one.
 */
export function planOrders({ equity, positions, weights, prices, refPrices = {}, params = PARAMS }) {
  const orders = [];
  for (const pair of UNIVERSE) {
    const price = prices[pair.symbol];
    if (!(price > 0)) continue;
    let unit;
    try {
      unit = unitValueUsd(pair, price, refPrices);
    } catch {
      continue; // no USD conversion reference this tick: sit this pair out
    }
    const pos = positions[pair.symbol] ?? { qty: 0, qtyText: '0' };
    const currentUsd = pos.qty * unit;
    const targetUsd = (weights[pair.symbol] ?? 0) * equity;
    let delta = targetUsd - currentUsd;
    if (Math.abs(delta) < params.rebalanceBand * equity && targetUsd !== 0) continue;
    if (targetUsd === 0 && pos.qty === 0) continue;

    // Sign flip or full close: close exactly first.
    if (pos.qty !== 0 && (targetUsd === 0 || Math.sign(targetUsd) !== Math.sign(currentUsd))) {
      orders.push({
        symbol: pair.symbol,
        side: pos.qty > 0 ? 'sell' : 'buy',
        qty: Math.abs(pos.qty),
        qtyText: String(Math.abs(Number(pos.qtyText ?? pos.qty))),
        usd: Math.abs(currentUsd),
        kind: 'close',
      });
      delta = targetUsd;
      if (targetUsd === 0) continue;
    }

    let remaining = Math.abs(delta);
    let placed = 0;
    while (remaining > params.rebalanceBand * equity * 0.5 && placed < params.maxOrdersPerPair) {
      const tranche = Math.min(remaining, params.orderCap * equity);
      orders.push({
        symbol: pair.symbol,
        side: delta > 0 ? 'buy' : 'sell',
        qty: tranche / unit,
        usd: tranche,
        kind: 'open',
      });
      remaining -= tranche;
      placed += 1;
    }
  }
  return orders;
}

export function formatQty(qty, increment = 1) {
  if (!(qty > 0)) return '0';
  if (increment >= 1) return String(Math.max(1, Math.floor(qty)));
  const decimals = Math.min(8, Math.max(0, Math.round(-Math.log10(increment))));
  return qty.toFixed(decimals);
}

/** Annualized MPPM at gamma = 10 over daily splits (260 trading days/year). */
export function mppmGamma10(dailyReturns) {
  if (!dailyReturns.length) return 0;
  const sum = dailyReturns.reduce((a, r) => a + Math.pow(1 + r, -9), 0);
  return (260 / -9) * Math.log(sum / dailyReturns.length);
}
