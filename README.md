[![make.fun](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/dokdo2013/calm-tide-options/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard)
[![reward](https://make.fun/badge/predicted-options-all-week-01/dokdo2013/calm-tide-options/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01)

# calm-tide-options

Autonomous options trading bot for the `predicted-options-all-week-01` competition on make.fun / predicted.gg, built with Node.js 22+ standard libraries and zero external dependencies.

## Strategy

1. **Short Strangle on Crypto USDC Options (`ETH_USDC`, `BTC_USDC`)**
   - Polls Deribit public USDC option book summaries (`bid_price`, `ask_price`, `mark_iv`, `underlying_price`).
   - Selects the nearest expiry between 8 and 72 hours to 08:00 UTC expiration.
   - Computes Black-Scholes delta (`r = 0`, `q = 0`) and filters liquid contracts (`bid > 0`, `ask > 0`, `ask - bid <= 0.08 * mid`).
   - Targets ~`+0.15` delta calls (within `[0.05, 0.22]`) and ~`-0.15` delta puts (within `[-0.22, -0.05]`).
   - Enters only when net spread-adjusted credit is at least `1.5%` of estimated `0.29 * S` margin and no live short (`>= 2h` to expiry) already exists on the underlying.
   - Sizes to `15%` equity target margin and splits orders within `20%` equity notional cap and per-order quantity limits (`ETH`: `10`, `BTC`: `0.3`).
   - Manages open short positions by buying to close at `<= 0.4 * avg_cost` (take profit) or `>= 1.8 * avg_cost` (stop loss).

2. **US Listed Option Participation (`SPY`)**
   - During weekday US market hours (`14:35` to `20:30` UTC), buys 1 OTM `SPY` call expiring today (`1.025 * S` to `1.045 * S`) once per UTC day.
   - Closes open US option positions at or after `20:30` UTC or on `cost <= 0.5 * avg_cost`.

## Running

```bash
export CT_API_KEY="your-api-key"
export RACE_COMMIT8="1234abcd"
npm start
```

Single-cycle smoke run:

```bash
ONCE=1 CT_API_KEY="your-api-key" RACE_COMMIT8="1234abcd" node bot.mjs
```

Sandbox entrypoint (`main.ts`):

```bash
node main.ts
```

## Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `CT_API_KEY` | Yes | - | Bearer API key for `predicted.gg` |
| `RACE_COMMIT8` | Yes | - | 8-character hex commit prefix for `client_order_id` (`mf1.<RACE_COMMIT8>.<seq>`) |
| `PREDICTED_API_URL` | No | `https://api.predicted.gg` | Predicted API base URL |
| `DERIBIT_API_URL` | No | `https://www.deribit.com/api/v2/public` | Deribit public API base URL |
| `POLL_INTERVAL_SEC` | No | `120` | Loop sleep interval in seconds (minimum `20`) |
| `STATE_PATH` | No | `~/.hana/moneyhunter/predictedbot-options-state.json` | Persistent JSON state path |
| `ORDERS_LOG` | No | `~/.hana/moneyhunter/predictedbot-options-orders.jsonl` | Append-only JSONL order log path |
| `ONCE` | No | - | Set to `1` to run one cycle and exit `0` |
| `MAKEFUN_BOT_DIR` | No | `/bot` | Source directory containing `PREDICTED.json` (`main.ts`) |
| `MAKEFUN_OUTPUT_DIR` | No | `/output` | Output directory for copied `PREDICTED.json` (`main.ts`) |
