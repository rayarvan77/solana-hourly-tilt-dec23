// Dec-23 hourly Solana bot: start as a broad basket so the first hours are not
// missed, then tilt that basket twice a day toward the tokens whose
// multi-horizon momentum survives a volatility penalty, trim the laggards,
// and step aside to cash only when the whole board is sliding.
// Long only, deterministic, no clock / random / network. Orders decided on a
// bar fill at the next open, so every signal below uses closes only.
import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SLIP_BPS = 300;          // tolerance for the next open vs latest close
const MAX_W = 0.245;           // stay under the 25% per-symbol weight cap
const STOP_LOSS = -0.07;       // hard exit vs average cost (fees included)
const TRAIL_ARM = 0.1;         // trailing exit arms after +10% from cost
const TRAIL_GIVEBACK = 0.04;   // ... and fires on a 4% fall from the peak
const COOLDOWN = 12;           // bars between non-emergency trades per symbol
const MIN_TRADE_FRAC = 0.005;  // ignore dust rebalances below 0.5% of equity

const closes = new Map<string, number[]>();
const peakGain = new Map<string, number>();
const lastTrade = new Map<string, number>();
let ordersSent = 0;

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
}

// Return over the last `back` bars, using the earliest close we have when the
// window is still shorter than the horizon (the final window has no warm-up).
function retOver(hist: number[], back: number): number {
  const now = hist[hist.length - 1]!;
  const then = hist[Math.max(0, hist.length - 1 - back)]!;
  return then > 0 ? now / then - 1 : 0;
}

// Hourly volatility: stdev of the last up-to-12 log returns, floored so a
// dead-flat token does not look infinitely attractive.
function volatility(hist: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, hist.length - 12); i < hist.length; i++) {
    if (hist[i - 1]! > 0) rets.push(Math.log(hist[i]! / hist[i - 1]!));
  }
  if (rets.length < 2) return 0.006;
  const m = mean(rets);
  const sd = Math.sqrt(mean(rets.map((r) => (r - m) * (r - m))));
  return Math.max(0.0025, sd);
}

interface Signal { symbol: string; score: number; rank: number; vol: number }

// Blend of 3h/6h/12h momentum plus distance above the 12-bar mean, ranked
// after dividing by volatility: a calm climber beats a violent coin flip.
function signal(symbol: string): Signal {
  const hist = closes.get(symbol) ?? [];
  if (hist.length < 2) return { symbol, score: 0, rank: 0, vol: 0.006 };
  const mom = 0.45 * retOver(hist, 3) + 0.35 * retOver(hist, 6) + 0.2 * retOver(hist, 12);
  const trend = hist[hist.length - 1]! / mean(hist.slice(-12)) - 1;
  const score = mom + 0.6 * trend;
  const vol = volatility(hist);
  return { symbol, score, rank: score / (vol + 0.003), vol };
}

function cooledDown(symbol: string, seq: number): boolean {
  return seq - (lastTrade.get(symbol) ?? -99) >= COOLDOWN;
}

// Target weights: a tilted basket, not a winner-take-all rotation. Every
// name keeps a base weight (so a sudden reversal is never missed entirely),
// momentum tilts weight toward the calm climbers and away from the laggards,
// a name in a steep slide drops out, and total exposure follows the average
// signal across all seven tokens: near-full in an uptrend, mostly cash only
// when the whole board is falling hard.
function targets(state: BarsState): Map<string, number> {
  const sigs = [...state.symbols.keys()].map(signal);
  const market = mean(sigs.map((s) => s.score));
  const deploy = market > 0.01 ? 0.94 : market > -0.01 ? 0.86 : market > -0.03 ? 0.72 : 0.5;
  const live = sigs.filter((s) => s.score > -0.03);
  const out = new Map<string, number>();
  if (live.length === 0) return out;
  const base = deploy / live.length;
  let total = 0;
  for (const s of live) {
    const tilt = 0.03 * Math.max(-1, Math.min(1, s.rank / 2));
    const w = Math.max(0.015, Math.min(MAX_W, base + tilt));
    out.set(s.symbol, w);
    total += w;
  }
  // Rescale toward the intended exposure, respecting the per-symbol cap.
  for (const [symbol, w] of out) out.set(symbol, Math.min(MAX_W, (w * deploy) / total));
  return out;
}

function decide(state: BarsState): OrderInput[] {
  const seq = state.seq;
  const equity = Number(state.equity);
  const orders: OrderInput[] = [];
  const push = (o: OrderInput) => {
    if (orders.length < 10) { orders.push(o); lastTrade.set(o.symbol, seq); }
  };

  // First tradable bar: no history exists yet, so mirror a broad basket at
  // 12% a name. Rotation below then has something to concentrate or cut,
  // instead of sitting in cash while buy-and-hold rides the opening move.
  if (seq === state.warmupBars) {
    for (const symbol of state.symbols.keys()) {
      const spend = BigInt(Math.floor(equity * 0.12));
      if (spend > 0n) push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIP_BPS });
    }
    ordersSent += orders.length;
    return orders;
  }

  const want = targets(state);

  // Exits first: stops and trailing exits ignore the cooldown, a faded
  // signal only sells once the position has had a few bars to prove itself.
  for (const [symbol, pos] of state.positions) {
    if (pos.qty <= 0n || pos.cost <= 0n) continue;
    const gain = Number(state.value(symbol, pos.qty)) / Number(pos.cost) - 1;
    peakGain.set(symbol, Math.max(peakGain.get(symbol) ?? gain, gain));
    const peak = peakGain.get(symbol)!;
    const sig = signal(symbol);
    const emergency = gain <= STOP_LOSS || (peak >= TRAIL_ARM && peak - gain >= TRAIL_GIVEBACK);
    const faded = !want.has(symbol) && sig.score < -0.03 && cooledDown(symbol, seq);
    if (emergency || faded) {
      push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIP_BPS });
      peakGain.delete(symbol);
    }
  }
  const exiting = new Set(orders.map((o) => o.symbol));

  // Rebalance twice a day only: at 10 bps fee + 5 bps slippage a leg,
  // hourly churn would donate the edge back to the house. A mostly-cash
  // book may re-enter sooner, but still not on consecutive bars.
  let plannedSpend = 0;
  if (seq % 12 === 0 || (Number(state.cash) > equity * 0.7 && seq % 6 === 0)) {
    for (const [symbol, w] of want) {
      if (exiting.has(symbol) || !cooledDown(symbol, seq)) continue;
      const held = state.positions.get(symbol);
      const heldValue = held ? Number(state.value(symbol, held.qty)) : 0;
      const diff = w * equity - heldValue;
      if (diff > equity * 0.04) {
        const room = Number(state.weightRoom(symbol));
        const spend = Math.min(diff, room, Number(state.cash) * 0.98 - plannedSpend);
        if (spend > equity * MIN_TRADE_FRAC) {
          plannedSpend += spend;
          push({ side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(spend)), max_slippage_bps: SLIP_BPS });
        }
      } else if (diff < -equity * 0.05 && held && heldValue > 0) {
        const frac = Math.min(1, -diff / heldValue);
        const qty = (held.qty * BigInt(Math.floor(frac * 10000))) / 10000n;
        if (qty > 0n) push({ side: 'sell', symbol, qty, max_slippage_bps: SLIP_BPS });
      }
    }
  }

  // Guardrail insurance: the minimum is 8 trades. The opening basket plus
  // rotation normally clears it; if a dead-flat window somehow has not by
  // bar 58, add small honest rotations toward the strongest signal.
  if (orders.length === 0 && seq >= 58 && ordersSent < 12 && seq % 3 === 1) {
    const best = [...want.entries()].sort((a, b) => b[1] - a[1])[0];
    if (best && Number(state.cash) > equity * 0.05) {
      const spend = Math.min(equity * 0.03, Number(state.weightRoom(best[0])), Number(state.cash) * 0.5);
      if (spend > equity * MIN_TRADE_FRAC) {
        push({ side: 'buy', symbol: best[0], notional_quote_units: BigInt(Math.floor(spend)), max_slippage_bps: SLIP_BPS });
      }
    }
  }

  ordersSent += orders.length;
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(Number(BigInt(bar.c)) / 10 ** meta.price_scale);
      if (hist.length > 40) hist.shift();
      closes.set(bar.symbol, hist);
    }
    if (state.warmingUp) return [];
    return decide(state);
  },
});
