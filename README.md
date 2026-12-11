# Pump.fun Paper Sprint Bot

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/shincanx/pumpfun-paper-sprint-bot/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/shincanx/pumpfun-paper-sprint-bot/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

An autonomous paper-trading bot for the [Pump.fun Paper Sprint](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) bounty on [make.fun](https://make.fun). It trades pump.fun tokens with paper money on a replay of Solana chain data, reading the market as it unfolds and deciding when to buy, hold or exit. Entries are ranked on Net PnL over the six-hour final.

## Strategy

Two legs share the 5-position cap, tuned on the kit's dev window (1,222 coins, 35 completers):

- **Whale leg (PnL):** buys when a coin is +200% from its birth price and the triggering buy itself is >= 8 SOL. Data: coins that 3x within 30 minutes hold all completers, and a big crossing buy lifts the completer share of entries to ~84%. Size 0.15 SOL, take-profit +100%, stop-loss -12%.
- **Broad leg (guardrail bar):** same momentum trigger at +150%, small 0.0105 SOL size, take-profit +15%, stop-loss -8%. It banks the >= 20 coins x 0.01 SOL round-trip bar cheaply so the whale leg's handful of big bets is not disqualified for it.

Exits: per-leg take-profit / stop-loss / 1-hour time stop. The tight -12% stop is the separator the data supports: after the +200% crossing, 91% of completers never dip -12% again, while 0% of dead coins survive it. Fully deterministic — every decision is a pure function of the hello message and the batches seen.

## Local results (kit dev window, `grade-local --driver process`)

- Net PnL **-0.130 SOL** (return -1.3%, 90% interval -0.188..-0.076 SOL)
- 332 fills over 157 coins, 166 round trips, win rate 34.9%, max drawdown 1.4%
- Guardrails met (157 coins with a round trip >= 0.01 SOL)
- Stress (8 rebuilt copies): median -0.11, p10 -0.18, p90 +0.03 SOL

## Layout

- `main.ts` — the bot (TypeScript, runs on Node 22 via type stripping).
- `vendor/makefun-bot.ts` — the kit's agent-fun/replay/v2 SDK shim, vendored unchanged.
- `prompt.txt` — the bounty brief.
- `LICENSE` — MIT.

## Grade locally

From the unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process --worktree
```
