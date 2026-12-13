# LaunchLedger — token launch radar

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/coffteaaa03/token-launch-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/coffteaaa03/token-launch-radar/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

Every protocol in the sealed DefiLlama snapshot accounted for in three lanes — ranked,
already live, set aside with a reason — and the pre-token ones ranked by expected implied
value: value-if-launched from a Huber size curve fitted on live peers, times peer token
odds from a ridge logit. Both models validated held-out in the program itself; every row
carries a receipt that adds up, a bootstrap rank range, and an 8-step farm plan priced
net of gas and T-bill carry with a FARM / MARGINAL / WAIT / SKIP verdict.

Run it (Node 22.18+, no installs, no network):

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json
```

Then open `out/dashboard/index.html`. The board is `out/board.json`; the judge's dossier
is `out/dossier.json`. Two runs write the same bytes.
