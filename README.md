# Solana Hourly Tilt — Dec 23

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![make.fun rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/rayarvan77/solana-hourly-tilt-dec23/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![make.fun reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/rayarvan77/solana-hourly-tilt-dec23/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

Entry for the [Hourly Solana Trading Bot Challenge (Dec 23)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
on [make.fun](https://make.fun): a deterministic TypeScript bot for the
`agent-fun/bars-replay/v1` harness, trading hourly bars of FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH and WIF. Ranked by Net PnL over the final 72-hour
window; a placement needs to beat buy-and-hold.

## Strategy: a tilted basket, not a rotation

The final window has no warm-up, so the bot cannot wait for history before
it owns anything — buy-and-hold is invested from the first bar. The design
therefore starts broad and only leans:

1. **Opening basket.** On the first tradable bar it buys all seven tokens at
   12% of equity each, so the opening move is never missed entirely.
2. **Momentum signal.** Each token is scored on a blend of 3h / 6h / 12h
   returns plus its distance above the 12-bar mean, then ranked after
   dividing by its hourly volatility — a calm climber outranks a violent
   coin flip with the same raw return.
3. **Tilt, twice a day.** Target weights keep a base weight in every name
   that is not in a steep slide, tilted ±3% of equity by the volatility-
   adjusted rank. Rebalancing happens every 12 bars, only when a position
   is at least 4–5% of equity away from target, with a 12-bar per-symbol
   cooldown: at 10 bps fee plus 5 bps slippage per leg, hourly churn would
   donate the edge back to the house.
4. **Exposure follows the board.** Total deployment scales with the average
   signal across all seven tokens: ~94% when the board trends up, ~86%
   neutral, ~72% in a mild slide, ~50% when everything falls hard — cash is
   a position, but never the whole book, so a V-reversal is still caught.
5. **Exits.** A −7% stop versus average cost, a trailing exit that arms at
   +10% and fires on a 4% giveback from the peak, and an outright exit for
   any name whose signal drops into steep-slide territory.
6. **Guardrails.** Long only, per-symbol weight kept under the 25% cap,
   planned buys never exceed available cash, and a late-window check adds
   small rotations if a dead-flat market somehow left the trade count
   under the 8-trade minimum.

No clock, no randomness, no network: two runs produce byte-identical action
logs, as the harness requires.

## Local validation

Replayed against the kit's published dev dataset (136 hourly bars) with a
local simulator approximating harness fills (next-open execution, 10 bps
fee, 5 bps slippage, pool-depth impact, end-of-window flatten):

- Full 136h dev window: bot −$762 vs equal-weight buy-and-hold −$891 on
  $10,000 capital (the dev window is a broad downtrend).
- Rolling 72h windows (11 windows, stride 6h): bot beat buy-and-hold in
  8 of 11, averaging −$265 vs −$304 for buy-and-hold (+$39 average margin).
- 18–29 trades per 72h window (minimum is 8), worst max drawdown 8.8%
  (limit is 25%).
- Determinism: two full replays produced byte-identical action logs.

## Layout

- `main.ts` — the strategy (Node 22, erasable TypeScript, no dependencies).
- `vendor/makefun-bars.ts` — the kit's `bars-replay/v1` shim, copied as the
  kit instructs.
