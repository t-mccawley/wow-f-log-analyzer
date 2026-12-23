# WoW Forever log analyzer

Open a World of Warcraft: Forever combat log, pick your character (Zebraji by default), and see what to change to beat the other players of your class. You get suggestions for every boss pull, for each main trash mob, and for the whole night, such as:

> **Put Serpent Sting on more targets** (+135 DPS). Hunter X casts Serpent Sting 2.4× as often as you and gets 129 more DPS from it. They keep it on 2.3 targets on average, you on 1.1. The biggest difference is on Treant.

The page is static. The log is read in the browser and never uploaded.

## Put it online

In the repository settings, open **Pages** and set **Source** to **GitHub Actions**. Every push to `main` then runs the tests and publishes the page at `https://t-mccawley.github.io/wow-f-log-analyzer/`.

## Record a log

Turn on Advanced Combat Logging in the game's network settings, then type `/combatlog` before the raid. The file ends up in the game folder under `Logs`.

## How the comparison works

- **Fights.** Bosses come from the log's encounter markers. Everything else is split into pulls wherever nothing was hit for 8 seconds. A trash mob gets its own entry when it took at least a quarter of a pull's damage, so a pull with two big mob types counts for both.
- **Who you're compared with.** Everyone of your class is ranked, but suggestions only come from players whose damage comes from similar abilities. A melee hunter's Raptor Strikes are no use to a ranged hunter.
- **DPS** is damage, pets included and overkill left out, divided by the length of the fight. Casts per minute only count the time you were alive. Healers are compared on effective healing.
- **The estimate on each suggestion** is the extra casts (or debuff ticks) times *your* average damage for them, so better gear on the other player doesn't inflate it. It is lowered when the other player got less out of those casts, and when the casts would have to replace something else. Each estimate stands alone: they don't add up.
- **Limits.** One short fight is a small sample, and crits are luck. The log doesn't show why somebody stopped casting, such as an assignment or having to move.

## Development

There is no build step and there are no dependencies.

```bash
npm start
```

```bash
npm test
```

```bash
npm run analyze -- WoWCombatLog.txt Zebraji "Bandalar"
```

| File | What it does |
| --- | --- |
| `js/parser.js` | Reads the log as a stream and turns it into fights and events |
| `js/analyze.js` | Works out each player's statistics for a set of fights |
| `js/advice.js` | Compares players and writes the suggestions |
| `js/worker.js`, `js/app.js` | Run that off the main thread and draw the page |
