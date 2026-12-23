# Fast Washout Rider

[![make.fun · u-bryanphan-solana-1h-bar-paper-1071b92d](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/wantorieta15/solana-1hbar23-akun2/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/wantorieta15/solana-1hbar23-akun2/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)

A deterministic, causal, long-only bot for the `agent-fun/bars-replay/v1`
protocol, written for a 72-bar forward replay of hourly bars. It runs with
`node main.ts` and speaks to the harness through the vendored shim in
`vendor/makefun-bars.ts`.

## How it decides

Every decision uses only information already delivered: closes from warm-up
and scored bars alike, the current account snapshot, and fills reported so
far. Bars are counted as `rel`, starting at 0 on the first non-warm-up
batch; no orders are placed during warm-up. All return comparisons are exact
bigint cross-multiplications, ties break alphabetically, and nothing reads
the clock or a random source, so repeat runs produce identical orders.

Each bar is handled in a fixed order:

1. **Exits first**, in alphabetical symbol order. A position is sold in full
   when any of these triggers fires:
   - take profit: close at least +3% above the fill price;
   - trailing stop: the peak close since entry rose more than +2% above the
     fill price and the close has since fallen to at most 98.5% of that peak;
   - stop loss: close at least 7% below the fill price;
   - time stop: held for 36 bars or more (counted from the fill bar);
   - filler positions (below) are closed after 2 bars.
   A sold symbol then sits out a 2-bar cooldown before it can be bought again.
2. **Washout entries** while `rel < 68`: symbols whose trailing 12-bar return
   (using the earliest close when fewer than 13 closes exist, minimum 4) is
   −5% or worse are bought deepest-fall-first, alphabetical on exact ties,
   at 25% of equity each.
3. **Bull rider** while `rel < 64`, only when the book is completely flat
   (no open positions and nothing bought earlier that bar): if SOL's close
   is at least +4% above its close 24 bars earlier, the two strongest
   12-bar momentum symbols are bought at 20% of equity each.
4. **Filler entries** for `54 <= rel < 64`: if total activity — orders made
   on earlier bars, plus currently open positions, plus orders decided this
   bar — is still below eight, the strongest remaining 12-bar momentum
   symbols are bought at 3% of equity each until that gap closes. Filler
   positions are flagged and exited after 2 bars by the rule above.

## Risk and protocol guards

- At most 4 open positions, and never more than the harness caps allow
  (`max_open_positions`, `max_orders_per_bar`).
- Buy sizes are clipped by the per-symbol weight room
  (`max_weight_bps`), by cash actually on hand, and skipped entirely below
  the minimum notional. Proceeds from sells decided on the same bar never
  fund buys in that reply.
- Every order carries `max_slippage_bps: 300`.
- A batch arriving with no bars is answered with no orders, so stale closes never trigger a trade.
- Long only: buys are notional-sized, sells always close the full held
  quantity, and a symbol already held is never added to.

## Layout

- `main.ts` — the strategy.
- `vendor/makefun-bars.ts` — the official protocol shim, copied unchanged.
- `LICENSE` — MIT.
