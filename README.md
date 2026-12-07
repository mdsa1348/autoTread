# AutoTread

Paper-trading terminal for crypto: multi-timeframe rules, optional TensorFlow helper, trailing stops, and a live dashboard. It is **not** a proven edge and it is **not** autonomous deep reinforcement learning.

## What it actually is
- Weighted indicator + SMC rules on 1m entries with 5m/1h/4h vetoes
- Simulated (or optional live futures) broker with fees, ATR stops, and 1R trailing
- A small neural net that stays **out of scoring** until it has a saved model or 20 trained samples
- A 5m walk-forward backtest (`npm run backtest` or the dashboard button)

## Quick Start
```bash
npm install
npm start
```
Open `http://localhost:3000`. Quality filters are on by default (fewer trades).

```bash
npm run backtest
```
Walks BTC/ETH/SOL/BNB on ~400 five-minute bars. Treat a losing backtest as the real answer, not the UI win rate.

## Live futures (optional)
Paper is the default. See `.env.example`. Keep `BINANCE_TESTNET=true` until you have a backtest you accept and have watched paper live.

## How the bot learns (v2)
- **Trade-win filter** (`meta_filter.js`): the rules propose a trade; a small model, trained only on closed-trade outcomes with direction-aware inputs, estimates P(win after fees). It gates entries **only after** it beats a coin flip *and* improves win rate/avg PnL on the newest unseen slice of data. A new model replaces the current one only if it does better on that slice (champion/challenger). It retrains every 6h and on `POST /api/meta/retrain`.
- **Walk-forward test**: `npm run walkforward` replays history with the live exit rules (SL/TP/trailing/fees) and trains only on the past. `npm run walkforward:save` also adds those rows to the filter's dataset and runs promotion. Compare 5m vs 15m entries in its output.
- **Dashboard**: the filter cut-off slider trades quantity for quality (higher = fewer trades, higher win rate). It does nothing until a model is promoted.
- **Per-side guard**: if the last 30+ trades on one side average a loss with <40% wins, that side pauses (one probe trade every 2h).
- The legacy net and RL policy no longer vote in scoring (they measured ~coin-flip). Re-enable with `NN_SCORING=1` / `RL_INFLUENCE=1` only after re-validating them.
- Indicator/confirmation weights were reset once (`learnVersion 2`) and now update by trade direction and measured win rate.

## Swing mode (paper only)
`swing.js` scans 40 liquid pairs once per completed 4h bar and trades the engine's signal with a 3% stop, 6% target, scaled trailing ladder and 72h time exit. Shorts only by default. Intraday 1m/5m entries are off by default (no edge before fees in 800 live trades). Status: `GET /api/swing` and the dashboard settings panel. Replay benchmark to compare against: ~49% wins, about +0.36% per trade after fees on 20 unseen coins over 2 years. Judge it on its first ~30 closed trades before trusting it; it never runs with a live-money broker.
