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

## Phone page
`index.html` is the same bot as a web page. Once this folder is on GitHub Pages, open `/cryptobot/` in Safari, tap Share, then Add to Home Screen.

It doesn't need to stay open. Each time you open it, it downloads real prices from Kraken and Coinbase and works through every day since you started. Only the start date, the starting amount and finished TJR-style trades are saved on the phone. A run can go back about 670 days.

## TJR-style test account
A separate fake account on the phone page. It never affects the trend bot.

The rules come from other people's notes on TJR's strategy, not from TJR: price takes out yesterday's, Asia's or London's high or low between 9:30 and 11:30 am New York time, breaks 5-minute structure the other way, then pulls back into a fair value gap. The stop goes past the sweep, the target is twice the risk, and each trade risks 1%.

On BTC and ETH from January 2023 to November 2026 these rules returned about -3% before costs, -17% at 0.10% per round trip and -76% at the 0.90% this bot assumes. TJR also uses judgment that fixed rules can't copy.

Tests: `python3 -m unittest` in this folder, and `node --test test_engine.js`
