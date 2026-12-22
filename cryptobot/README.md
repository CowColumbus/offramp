# Crypto bot (fake money)

Holds BTC and ETH while they are trending up and moves to cash when they aren't. It cannot place real orders and needs no API keys. It is separate from the Offramp app.

You need Python 3.9 or newer. Nothing else to install.

```
python3 bot.py fetch              # download price history (about 30 seconds)
python3 bot.py backtest           # see how it would have done
python3 bot.py paper --cash 1000  # make today's decision with fake money
python3 bot.py status             # check the fake account
```

Run `paper` once a day, any time after midnight UTC. Running it again the same day does nothing. The account is saved in `paper_state.json` and each decision is added to `paper_log.csv`.

## How it decides
- Price above its 50-day average: hold the coin. Below: hold cash.
- Holds less when the price is swinging hard (aims for 40% yearly volatility).
- Money starts split evenly between BTC and ETH.

## Backtest
The settings were chosen on April 2018 to December 2021, then scored on January 2022 to December 21, 2026. Costs are 0.40% in fees and 0.05% in slippage per trade.

| 2022 to 2026 | Bot | Buy and hold |
|---|---|---|
| Total return | +107.9% | -31.3% |
| Per year | +15.9% | -7.3% |
| Worst drop from a peak | -31.8% | -68.9% |

Read it with care:
- It lost 31% in 2022. It earned about half of what holding did in 2023 and 2024.
- The 20-day version lost money over the same years, so the result depends on the settings.
- At a 1% fee the total return falls from 108% to 31%.
- BTC and ETH are two coins that survived. Taxes are not counted.
- Past results do not mean it will make money from here.

Tests: `python3 -m unittest`
