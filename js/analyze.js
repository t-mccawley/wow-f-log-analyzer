// Per-player statistics over a "scope" (one boss attempt, or a set of trash pulls).

const SEC = 1000;
const GCD = 1.5;

/** Casts that don't cost a global cooldown (auto-attacks, next-swing attacks, cooldowns). */
const OFF_GCD = new Set([
  'Auto Shot', 'Shoot', 'Raptor Strike', 'Heroic Strike', 'Cleave', 'Maul', 'Rapid Fire', 'Berserking',
  'Blood Fury', 'Bloodrage', 'Inner Focus', 'Divine Favor', 'Restore Mana', 'Healing Potion', 'Demonic Rune',
  'Dark Rune', "Blackhand's Breadth", 'Missile Barrage', 'Premeditation', 'Cold Blood', 'Combustion', 'Skinning',
]);

export const AUTO_ATTACKS = new Set(['Auto Shot', 'Melee', 'Shoot']);

export const ENCHANT_SLOTS = {
  0: 'Head', 2: 'Shoulders', 4: 'Chest', 6: 'Legs', 7: 'Feet', 8: 'Wrists', 9: 'Hands', 14: 'Back', 15: 'Main hand', 17: 'Ranged',
};
export const SLOTS = [
  'Head', 'Neck', 'Shoulders', 'Shirt', 'Chest', 'Waist', 'Legs', 'Feet', 'Wrists', 'Hands',
  'Ring 1', 'Ring 2', 'Trinket 1', 'Trinket 2', 'Back', 'Main hand', 'Off hand', 'Ranged', 'Tabard',
];

export const unitName = (log, guid) => log.units.get(guid)?.name ?? guid;
export const short = (log, guid) => unitName(log, guid).split('-')[0];

// --- interval helpers ------------------------------------------------------

export function unionLength(intervals) {
  const list = intervals.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  let total = 0;
  let end = -Infinity;
  for (const [a, b] of list) {
    if (b <= end) continue;
    total += b - Math.max(a, end);
    end = b;
  }
  return total;
}

export const median = (values) => {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[s.length >> 1];
};

// --- scopes ----------------------------------------------------------------

/** Build the list of things a player can be judged on: bosses, trash mobs, overall. */
export function buildScopes(log) {
  const scopes = [];
  const attempts = new Map();
  for (const f of log.fights.filter((x) => x.type === 'boss')) {
    const n = (attempts.get(f.name) || 0) + 1;
    attempts.set(f.name, n);
    scopes.push({ id: `boss-${scopes.length}`, type: 'boss', name: f.name, attempt: n, kill: f.kill, fights: [f] });
  }
  for (const s of scopes) s.attempts = attempts.get(s.name);

  // A trash mob gets its own entry, made of every pull where it was a big part of the pull.
  const mobs = new Map();
  for (const f of log.fights.filter((x) => x.type === 'trash')) {
    const byMob = new Map();
    let total = 0;
    for (const e of f.damage) {
      const n = unitName(log, e.d);
      byMob.set(n, (byMob.get(n) || 0) + e.a);
      total += e.a;
    }
    for (const [n, a] of byMob) {
      if (a / total < 0.25) continue;
      if (!mobs.has(n)) mobs.set(n, { fights: [], total: 0 });
      mobs.get(n).fights.push(f);
      mobs.get(n).total += a;
    }
  }
  let i = 0;
  for (const [name, m] of [...mobs].sort((a, b) => b[1].total - a[1].total)) {
    scopes.push({ id: `trash-${i++}`, type: 'trash', name, fights: m.fights });
  }
  const bosses = log.fights.filter((f) => f.type === 'boss');
  const trash = log.fights.filter((f) => f.type === 'trash');
  if (bosses.length > 1) scopes.unshift({ id: 'all-boss', type: 'all', name: 'All bosses', fights: bosses });
  if (trash.length > 1) scopes.splice(bosses.length > 1 ? 1 : 0, 0, { id: 'all-trash', type: 'all', name: 'All trash', fights: trash });
  return scopes;
}

export const tookPart = (fight, guid, metric) => (
  fight[metric].some((e) => e.s === guid) && fight.casts.some((e) => e.s === guid)
);

// --- stats -----------------------------------------------------------------

/** [start,end] spans where the player was really dead (Feign Death doesn't count). */
export function deadSpans(fight, guid) {
  const spans = [];
  for (const d of fight.deaths) {
    if (d.s !== guid || d.feign) continue;
    const back = fight.casts.find((c) => c.s === guid && c.t > d.t + 1000);
    const rez = fight.rez.find((r) => r.s === guid && r.t > d.t);
    spans.push([d.t, Math.min(back?.t ?? fight.end, rez?.t ?? fight.end, fight.end)]);
  }
  return spans;
}

const newAbility = (name) => ({
  name, total: 0, hits: 0, crits: 0, hitTotal: 0, critTotal: 0, tickTotal: 0, ticks: 0, casts: 0, misses: 0, pet: 0, castIds: {}, byMob: new Map(),
});

/**
 * @param log result of parseChunks
 * @param metric 'damage' | 'heals'
 */
export function playerStats(log, guid, fights, metric = 'damage') {
  const st = {
    guid, dur: 0, alive: 0, deaths: [], total: 0, abilities: new Map(), idle: 0, busy: 0,
    endMana: [], debuffs: new Map(), buffs: new Map(), targets: new Map(), cooldowns: new Map(), lowMana: 0, manaKnown: 0,
    fights: fights.length,
  };
  const ab = (n) => {
    let a = st.abilities.get(n);
    if (!a) st.abilities.set(n, (a = newAbility(n)));
    return a;
  };
  const castTimes = new Map();

  for (const f of fights) {
    const dead = deadSpans(f, guid);
    const deadMs = unionLength(dead);
    st.dur += (f.end - f.start) / SEC;
    const alive = (f.end - f.start - deadMs) / SEC;
    st.alive += alive;
    for (const d of f.deaths) {
      if (d.s === guid && !d.feign) st.deaths.push({ at: (d.t - f.start) / SEC, left: (f.end - d.t) / SEC, hits: d.hits });
    }

    for (const e of f[metric]) {
      if (e.s !== guid) continue;
      const a = ab(e.pet ? `Pet: ${e.n}` : e.n);
      a.total += e.a;
      st.total += e.a;
      if (e.p) { a.ticks++; a.tickTotal += e.a; } else {
        a.hits++;
        if (e.c) { a.crits++; a.critTotal += e.a; } else a.hitTotal += e.a;
      }
      const mob = unitName(log, e.d);
      a.byMob.set(mob, (a.byMob.get(mob) || 0) + e.a);
      st.targets.set(mob, (st.targets.get(mob) || 0) + e.a);
    }
    if (metric === 'damage') for (const e of f.misses) if (e.s === guid && !e.pet && !e.p) ab(e.n).misses++;

    // Casts, cast times, and how much of the time they were actually doing something.
    const casts = f.casts.filter((c) => c.s === guid && c.t <= f.end);
    const starts = f.starts.filter((c) => c.s === guid);
    const lastStart = new Map();
    let si = 0;
    const busy = [];
    for (const c of casts) {
      while (si < starts.length && starts[si].t <= c.t) { lastStart.set(starts[si].n, starts[si].t); si++; }
      const a = ab(c.n);
      a.casts++;
      a.castIds[c.id] = (a.castIds[c.id] || 0) + 1;
      const began = lastStart.get(c.n);
      const ct = began && c.t - began < 8000 ? (c.t - began) / SEC : 0;
      lastStart.delete(c.n);
      if (!castTimes.has(c.n)) castTimes.set(c.n, []);
      castTimes.get(c.n).push(ct);
      if (OFF_GCD.has(c.n)) continue;
      const from = c.t - ct * SEC;
      busy.push([Math.max(from, f.start), Math.min(Math.max(c.t, from + GCD * SEC, c.t + channelMs(log, guid, c)), f.end)]);
    }
    const busyS = unionLength(busy) / SEC;
    st.busy += Math.min(busyS, alive);
    st.idle += Math.max(0, alive - busyS);

    // Mana, weighted by time between casts.
    for (let i = 0; i < casts.length; i++) {
      if (casts[i].mana === undefined) continue;
      const span = Math.min(((casts[i + 1]?.t ?? f.end) - casts[i].t) / SEC, 10);
      st.manaKnown += span;
      if (casts[i].mana < 0.1) st.lowMana += span;
    }

    const withMana = casts.filter((c) => c.mana !== undefined && c.t > f.start);
    if (withMana.length) st.endMana.push(withMana.at(-1).mana);

    // Buffs on the player.
    const buffSpans = new Map();
    for (const a of log.auras.get(guid) || []) {
      if (a.end <= f.start || a.start >= f.end) continue;
      if (!buffSpans.has(a.n)) buffSpans.set(a.n, { self: false, spans: [] });
      const b = buffSpans.get(a.n);
      b.spans.push([Math.max(a.start, f.start), Math.min(a.end, f.end)]);
      if (a.s === guid) b.self = true;
    }
    for (const x of f.combatants.get(guid)?.auras || []) {
      const n = log.spellNames.get(x.id);
      // Up at the pull, but its start was never logged (e.g. a flask drunk before logging began).
      if (n && !buffSpans.has(n)) buffSpans.set(n, { self: x.src === guid, spans: [[f.start, f.end]] });
    }
    for (const [n, b] of buffSpans) {
      const cur = st.buffs.get(n) || { up: 0, self: false };
      cur.up += unionLength(b.spans) / SEC;
      cur.self ||= b.self;
      st.buffs.set(n, cur);
    }

    // First use of everything, for cooldown timing.
    for (const c of casts) {
      const cd = st.cooldowns.get(c.n) || { uses: 0, first: [], seen: new Set() };
      cd.uses++;
      if (!cd.seen.has(f)) { cd.seen.add(f); cd.first.push(Math.max(0, (c.t - f.start) / SEC)); }
      st.cooldowns.set(c.n, cd);
    }

    addDebuffs(log, guid, f, st);
  }

  for (const [n, times] of castTimes) {
    const a = st.abilities.get(n);
    a.castSec = Math.max(GCD, median(times));
  }
  st.dps = st.dur ? st.total / st.dur : 0;
  st.idlePct = st.alive ? st.idle / st.alive : 0;
  return st;
}

/** Channelled spells leave an aura of the same name on the caster (e.g. Volley). */
function channelMs(log, guid, c) {
  for (const a of log.auras.get(guid) || []) {
    if (a.n === c.n && a.s === guid && Math.abs(a.start - c.t) < 300) {
      const len = a.end - a.start;
      return len <= 10000 && c.n === 'Volley' ? len : 0;
    }
  }
  return 0;
}

function addDebuffs(log, guid, f, st) {
  const mine = debuffIndex(log).get(guid);
  if (!mine) return;
  for (const [name, list] of mine) {
    const spans = [];
    let d = null;
    for (const a of list) {
      if (a.end <= f.start || a.start >= f.end) continue;
      d ||= st.debuffs.get(name) || { targetSec: 0, unionSec: 0, applied: 0, early: 0 };
      const full = debuffDuration(log, name);
      const applications = [a.start, ...a.refresh];
      applications.forEach((at, i) => {
        // Mobs that despawn never log a removal, so no application outlives its duration.
        const until = Math.min(applications[i + 1] ?? a.end, full ? at + full * SEC + 500 : Infinity);
        const span = [Math.max(at, f.start), Math.min(until, f.end)];
        if (span[1] > span[0]) { spans.push(span); d.targetSec += (span[1] - span[0]) / SEC; }
        if (at < f.start || at > f.end) return;
        d.applied++;
        if (i && full && (at - applications[i - 1]) / SEC < full - 4) d.early++;
      });
    }
    if (!d) continue;
    d.unionSec += unionLength(spans) / SEC;
    st.debuffs.set(name, d);
  }
}

const indexCache = new WeakMap();
/** player guid -> debuff name -> intervals on mobs */
function debuffIndex(log) {
  let idx = indexCache.get(log);
  if (idx) return idx;
  idx = new Map();
  for (const list of log.auras.values()) {
    for (const a of list) {
      if (a.type !== 'DEBUFF') continue;
      if (!idx.has(a.s)) idx.set(a.s, new Map());
      const byName = idx.get(a.s);
      if (!byName.has(a.n)) byName.set(a.n, []);
      byName.get(a.n).push(a);
    }
  }
  indexCache.set(log, idx);
  return idx;
}

const durationCache = new WeakMap();
/** The debuff's full duration in seconds: the most common untouched lifetime in the log. */
export function debuffDuration(log, name) {
  let cache = durationCache.get(log);
  if (!cache) durationCache.set(log, (cache = new Map()));
  if (cache.has(name)) return cache.get(name);
  const counts = new Map();
  let n = 0;
  for (const byName of debuffIndex(log).values()) {
    for (const a of byName.get(name) || []) {
      if (a.guessed || a.refresh.length) continue;
      const s = Math.round((a.end - a.start) / SEC);
      counts.set(s, (counts.get(s) || 0) + 1);
      n++;
    }
  }
  const [best, c] = [...counts].sort((a, b) => b[1] - a[1])[0] || [0, 0];
  const value = n >= 5 && c / n > 0.3 ? best : 0;
  cache.set(name, value);
  return value;
}

// --- who to compare with ---------------------------------------------------

/** How alike two players' damage breakdowns are, 0..1 (cosine of ability totals). */
export function similarity(a, b) {
  let dot = 0; let na = 0; let nb = 0;
  for (const [n, x] of a.abilities) { na += x.total ** 2; dot += x.total * (b.abilities.get(n)?.total || 0); }
  for (const x of b.abilities.values()) nb += x.total ** 2;
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

export const SAME_BUILD = 0.6;

/** Players worth offering in the picker: known class and present in a fight. */
export function listCharacters(log) {
  const totals = new Map();
  for (const f of log.fights) {
    for (const e of f.damage) totals.set(e.s, (totals.get(e.s) || 0) + e.a);
    for (const e of f.heals) totals.set(e.s, (totals.get(e.s) || 0) + e.a);
  }
  return [...totals.keys()]
    .filter((g) => log.classes.has(g))
    .map((g) => ({ guid: g, name: short(log, g), fullName: unitName(log, g), cls: log.classes.get(g) }))
    .sort((a, b) => a.cls.localeCompare(b.cls) || a.name.localeCompare(b.name));
}

/** Healers are judged on effective healing, everyone else on damage. */
export function pickMetric(log, guid) {
  let d = 0; let h = 0;
  for (const f of log.fights) {
    for (const e of f.damage) if (e.s === guid) d += e.a;
    for (const e of f.heals) if (e.s === guid) h += e.a;
  }
  return h > d ? 'heals' : 'damage';
}
