// Streaming parser for WoWCombatLog.txt (advanced logging, log version 22).
// Turns the raw text into fights + compact events. No DOM or Node APIs here:
// it runs in the browser worker, in tests and in the CLI.

/** specID / class pseudo-spec (as written in COMBATANT_INFO) -> class. */
const SPEC_CLASS = {
  1482: 'Mage', 1484: 'Druid', 1485: 'Hunter', 1486: 'Paladin', 1487: 'Priest',
  1488: 'Rogue', 1489: 'Shaman', 1490: 'Warlock', 1491: 'Warrior',
};

/** Fallback when a player never appears in COMBATANT_INFO: class-only spells. */
const SIGNATURE_SPELLS = {
  Hunter: ['Auto Shot', 'Serpent Sting', 'Arcane Shot', 'Aimed Shot', 'Raptor Strike', 'Mongoose Bite', "Hunter's Mark", 'Multi-Shot'],
  Mage: ['Fireball', 'Frostbolt', 'Arcane Missiles', 'Fire Blast', 'Arcane Explosion', 'Scorch'],
  Druid: ['Rejuvenation', 'Regrowth', 'Maul', 'Swipe', 'Shred', 'Wrath', 'Moonfire', 'Starfire'],
  Paladin: ['Holy Light', 'Flash of Light', 'Judgement', 'Consecration', 'Holy Shock', 'Holy Strike', 'Cleanse'],
  Priest: ['Shadow Word: Pain', 'Mind Flay', 'Mind Blast', 'Flash Heal', 'Greater Heal', 'Renew', 'Power Word: Shield'],
  Rogue: ['Sinister Strike', 'Backstab', 'Eviscerate', 'Slice and Dice', 'Hemorrhage', 'Rupture', 'Garrote'],
  Shaman: ['Chain Heal', 'Lightning Bolt', 'Chain Lightning', 'Earth Shock', 'Stormstrike', 'Windfury Totem', 'Healing Wave'],
  Warlock: ['Shadow Bolt', 'Corruption', 'Life Tap', 'Immolate', 'Conflagrate', 'Siphon Life'],
  Warrior: ['Bloodthirst', 'Heroic Strike', 'Whirlwind', 'Execute', 'Mortal Strike', 'Sunder Armor', 'Battle Shout', 'Cleave'],
};
const SIGNATURE_CLASS = new Map(
  Object.entries(SIGNATURE_SPELLS).flatMap(([cls, spells]) => spells.map((s) => [s, cls])),
);

const FLAG_FRIENDLY = 0x10;
const FLAG_PLAYER_CONTROLLED = 0x100;

/** A trash pull ends after this long without damage between raid and mobs. */
const PULL_GAP_MS = 8000;
const MIN_PULL_MS = 5000;
const MIN_PULL_PLAYERS = 3;

const ADVANCED_FIELDS = 19;
const SPELL_ADV = 12; // index of first advanced field for SPELL_* / RANGE_* events
const SWING_ADV = 9;

/** Split a log line body on commas, honouring quoted names. */
export function splitFields(body) {
  if (body.indexOf('"') === -1) return body.split(',');
  const out = [];
  let i = 0;
  const n = body.length;
  while (i <= n) {
    if (body.charCodeAt(i) === 34) {
      const end = body.indexOf('"', i + 1);
      if (end === -1) { out.push(body.slice(i + 1)); break; }
      out.push(body.slice(i + 1, end));
      i = end + 2;
    } else {
      let end = body.indexOf(',', i);
      if (end === -1) end = n;
      out.push(body.slice(i, end));
      i = end + 1;
    }
  }
  return out;
}

/** Split on commas that are not inside (), [] - used for COMBATANT_INFO. */
export function splitNested(s) {
  const out = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (c === ',' && depth === 0) { out.push(s.slice(start, i)); start = i + 1; }
  }
  if (start < s.length) out.push(s.slice(start));
  return out;
}

/** "12/20/2026 18:16:14.286-8" or "12/20 18:16:14.286" -> ms (wall clock as UTC). */
export function parseTimestamp(ts) {
  const m = /^(\d+)\/(\d+)(?:\/(\d+))? (\d+):(\d+):(\d+)\.(\d{3})/.exec(ts);
  if (!m) return NaN;
  return Date.UTC(m[3] ? +m[3] : 2000, m[1] - 1, +m[2], +m[4], +m[5], +m[6], +m[7]);
}

const num = (s) => { const v = parseInt(s, 10); return Number.isNaN(v) ? 0 : v; };

export function shortName(full) {
  return full ? full.split('-')[0] : full;
}

function parseCombatantInfo(body) {
  const f = splitNested(body);
  const firstList = f.findIndex((x) => x.startsWith('['));
  if (firstList < 3) return null;
  const inner = (s) => (s ? s.slice(1, -1) : '');
  const lists = f.filter((x) => x.startsWith('['));
  return {
    guid: f[1],
    specId: num(f[firstList - 1]),
    stats: { agility: num(f[4]), strength: num(f[3]), stamina: num(f[5]), intellect: num(f[6]), spirit: num(f[7]) },
    talents: splitNested(inner(lists[0])).map((t) => {
      const [node, entry, rank] = inner(t).split(',').map(num);
      return { node, entry, rank };
    }),
    gear: splitNested(inner(lists[1])).map((g) => {
      const [id, ilvl, enchants] = splitNested(inner(g));
      return { id: num(id), ilvl: num(ilvl), enchant: num(inner(enchants).split(',')[0]) };
    }),
    auras: inner(lists[2]).split(',').reduce((acc, _, i, a) => {
      if (i % 3 === 0 && a[i + 1]) acc.push({ src: a[i], id: num(a[i + 1]) });
      return acc;
    }, []),
  };
}

export class LogParser {
  constructor() {
    this.lines = 0;
    this.badLines = 0;
    this.advanced = true;
    this.strings = new Map();
    this.units = new Map(); // guid -> {guid, name, player}
    this.owners = new Map(); // pet guid -> owner guid
    this.classVotes = new Map(); // guid -> Map(class -> n)
    this.combatants = new Map(); // guid -> latest COMBATANT_INFO
    this.spellNames = new Map(); // id -> name
    this.auras = new Map(); // dst guid -> [interval]
    this.openAuras = new Map(); // dst|src|name -> interval
    this.fights = [];
    this.encounter = null;
    this.pull = null;
    this.zone = '';
    this.firstTime = NaN;
    this.lastTime = NaN;
    // Casts/deaths just before a pull's first damage event belong to that pull.
    this.recent = [];
    this.hitsTaken = new Map(); // player guid -> last few hits, for death recaps
    this.tsCacheKey = '';
    this.tsCacheVal = 0;
  }

  // Copies the string so we don't keep the whole file chunk alive through a slice.
  intern(s) {
    let v = this.strings.get(s);
    if (v === undefined) {
      v = JSON.parse(JSON.stringify(s));
      this.strings.set(v, v);
    }
    return v;
  }

  time(ts) {
    // Only the ms part changes between most neighbouring lines.
    const dot = ts.indexOf('.');
    const key = ts.slice(0, dot);
    if (key !== this.tsCacheKey) {
      this.tsCacheKey = key;
      this.tsCacheVal = parseTimestamp(`${key}.000`);
    }
    return this.tsCacheVal + num(ts.slice(dot + 1, dot + 4));
  }

  unit(guid, name) {
    const g = this.intern(guid);
    if (!this.units.has(g) && name && name !== 'nil') {
      this.units.set(g, { guid: g, name: this.intern(name), player: g.startsWith('Player-') });
    }
    return g;
  }

  line(raw) {
    if (!raw) return;
    this.lines++;
    const sep = raw.indexOf('  ');
    if (sep < 0) { this.badLines++; return; }
    const t = this.time(raw.slice(0, sep));
    if (Number.isNaN(t)) { this.badLines++; return; }
    if (Number.isNaN(this.firstTime)) this.firstTime = t;
    this.lastTime = t;
    const body = raw.slice(sep + 2).trimEnd();
    const comma = body.indexOf(',');
    const ev = comma < 0 ? body : body.slice(0, comma);

    switch (ev) {
      case 'SPELL_DAMAGE': case 'RANGE_DAMAGE': case 'SPELL_PERIODIC_DAMAGE': case 'DAMAGE_SHIELD':
        return this.damage(t, splitFields(body), SPELL_ADV, ev === 'SPELL_PERIODIC_DAMAGE');
      case 'SWING_DAMAGE':
        return this.damage(t, splitFields(body), SWING_ADV, false);
      case 'SPELL_MISSED': case 'RANGE_MISSED': case 'SPELL_PERIODIC_MISSED': case 'SWING_MISSED':
        return this.missed(t, splitFields(body), ev === 'SWING_MISSED', ev === 'SPELL_PERIODIC_MISSED');
      case 'SPELL_HEAL': case 'SPELL_PERIODIC_HEAL':
        return this.heal(t, splitFields(body), ev === 'SPELL_PERIODIC_HEAL');
      case 'SPELL_CAST_SUCCESS': return this.cast(t, splitFields(body));
      case 'SPELL_CAST_START': return this.castStart(t, splitFields(body));
      case 'SPELL_AURA_APPLIED': case 'SPELL_AURA_REFRESH': case 'SPELL_AURA_REMOVED':
        return this.aura(t, ev, splitFields(body));
      case 'SPELL_SUMMON': {
        const f = splitFields(body);
        if (f[1].startsWith('Player-')) this.owners.set(this.unit(f[5], f[6]), this.unit(f[1], f[2]));
        return;
      }
      case 'SPELL_RESURRECT': {
        const f = splitFields(body);
        return this.note({ k: 'rez', t, s: this.unit(f[5], f[6]) });
      }
      case 'UNIT_DIED': return this.died(t, splitFields(body));
      case 'ENCOUNTER_START': return this.encounterStart(t, splitFields(body));
      case 'ENCOUNTER_END': return this.encounterEnd(t, splitFields(body));
      case 'COMBATANT_INFO': return this.combatant(t, body);
      case 'ZONE_CHANGE': this.zone = this.intern(splitFields(body)[2]); return;
      case 'COMBAT_LOG_VERSION': {
        const f = body.split(',');
        if (f[2] === 'ADVANCED_LOG_ENABLED') this.advanced = f[3] === '1';
        return;
      }
      default:
    }
  }

  // --- segmentation -------------------------------------------------------

  newFight(type, start) {
    return {
      type, start, end: start, name: '', zone: this.zone, kill: null, encounterId: 0,
      damage: [], heals: [], casts: [], starts: [], misses: [], deaths: [], rez: [],
      combatants: new Map(), raiders: new Set(),
    };
  }

  current(t) {
    if (this.encounter) return this.encounter;
    if (this.pull && t - this.pull.end > PULL_GAP_MS) this.closePull();
    return this.pull;
  }

  /** Non-damage events: stored in the current fight, or kept briefly for the next one. */
  note(e) {
    const fight = this.current(e.t);
    if (fight) this.push(fight, e);
    else {
      this.recent.push(e);
      if (this.recent.length > 4000) this.recent = this.recent.filter((r) => e.t - r.t < 4000);
    }
  }

  push(fight, e) {
    const key = { cast: 'casts', start: 'starts', death: 'deaths', rez: 'rez', heal: 'heals', miss: 'misses' }[e.k];
    fight[key].push(e);
  }

  combat(t, playerGuid) {
    let fight = this.current(t);
    if (!fight) {
      fight = this.pull = this.newFight('trash', t);
      for (const r of this.recent) {
        if (t - r.t <= 3000 && (r.k === 'cast' || r.k === 'start')) this.push(fight, r);
      }
      this.recent = [];
    }
    if (fight.type === 'trash') fight.end = t;
    if (playerGuid) fight.raiders.add(playerGuid);
    return fight;
  }

  closePull() {
    const p = this.pull;
    this.pull = null;
    if (!p || p.end - p.start < MIN_PULL_MS || p.raiders.size < MIN_PULL_PLAYERS) return;
    this.fights.push(p);
  }

  encounterStart(t, f) {
    if (this.encounter) this.finishEncounter(t, null);
    this.closePull();
    const e = this.newFight('boss', t);
    e.name = this.intern(f[2]);
    e.encounterId = num(f[1]);
    for (const r of this.recent) if (t - r.t <= 3000 && (r.k === 'cast' || r.k === 'start')) this.push(e, r);
    this.recent = [];
    this.encounter = e;
  }

  encounterEnd(t, f) {
    if (this.encounter) this.finishEncounter(t, f[5] === '1');
  }

  finishEncounter(t, kill) {
    this.encounter.end = t;
    this.encounter.kill = kill;
    this.fights.push(this.encounter);
    this.encounter = null;
  }

  combatant(t, body) {
    const info = parseCombatantInfo(body);
    if (!info) return;
    info.guid = this.intern(info.guid);
    this.combatants.set(info.guid, info);
    if (this.encounter) this.encounter.combatants.set(info.guid, info);
  }

  // --- events -------------------------------------------------------------

  /** Player that owns this source (itself, or a pet's master); '' if not a player's. */
  ownerOf(guid) {
    if (guid.startsWith('Player-')) return guid;
    return this.owners.get(guid) || '';
  }

  learnOwner(f, adv) {
    const g = f[adv];
    const o = f[adv + 1];
    if (o && o.startsWith('Player-') && !g.startsWith('Player-') && !this.owners.has(g)) {
      this.owners.set(this.intern(g), this.intern(o));
    }
  }

  damage(t, f, adv, periodic) {
    const srcFlags = parseInt(f[3], 16);
    const dstFlags = parseInt(f[7], 16);
    this.learnOwner(f, adv);
    const dstMob = !(dstFlags & FLAG_PLAYER_CONTROLLED) && !(dstFlags & FLAG_FRIENDLY);
    if (!dstMob) {
      // Any source: some boss debuffs are logged as coming from a player.
      if (f[5].startsWith('Player-')) this.hitTaken(t, f, adv);
      // A mob hitting the raid keeps the pull alive.
      if (!(srcFlags & FLAG_PLAYER_CONTROLLED) && f[5].startsWith('Player-') && (srcFlags & 0x40)) {
        this.combat(t, this.unit(f[5], f[6]));
      }
      return;
    }
    const src = this.unit(f[1], f[2]);
    const owner = this.ownerOf(src);
    if (!owner) return;
    const dst = this.unit(f[5], f[6]);
    const a = adv + ADVANCED_FIELDS;
    const swing = adv === SWING_ADV;
    const overkill = Math.max(0, num(f[a + 2]));
    const amount = Math.max(0, num(f[a]) - overkill) + num(f[a + 6]);
    const id = swing ? 0 : num(f[9]);
    const name = swing ? 'Melee' : this.spell(id, f[10]);
    this.combat(t, owner).damage.push({
      t, s: owner, pet: owner !== src, d: dst, id, n: name, a: amount, c: f[a + 7] === '1', p: periodic,
    });
  }

  hitTaken(t, f, adv) {
    const d = this.unit(f[5], f[6]);
    let hits = this.hitsTaken.get(d);
    if (!hits) this.hitsTaken.set(d, (hits = []));
    hits.push({
      t, by: f[2] === 'nil' ? '' : this.intern(f[2]),
      n: adv === SWING_ADV ? 'Melee' : this.intern(f[10]), a: num(f[adv + ADVANCED_FIELDS]),
    });
    if (hits.length > 6) hits.shift();
  }

  missed(t, f, swing, periodic) {
    const dstFlags = parseInt(f[7], 16);
    if ((dstFlags & FLAG_PLAYER_CONTROLLED) || (dstFlags & FLAG_FRIENDLY)) return;
    const src = this.unit(f[1], f[2]);
    const owner = this.ownerOf(src);
    if (!owner) return;
    const b = swing ? 9 : 12;
    const id = swing ? 0 : num(f[9]);
    const name = swing ? 'Melee' : this.spell(id, f[10]);
    const dst = this.unit(f[5], f[6]);
    const base = { t, s: owner, pet: owner !== src, d: dst, id, n: name, p: periodic };
    // A fully absorbed hit still counts as damage done (as on Warcraft Logs).
    if (f[b] === 'ABSORB') this.combat(t, owner).damage.push({ ...base, a: num(f[b + 2]), c: false });
    else this.note({ ...base, k: 'miss', m: this.intern(f[b]) });
  }

  heal(t, f, periodic) {
    this.learnOwner(f, SPELL_ADV);
    const src = this.unit(f[1], f[2]);
    const owner = this.ownerOf(src);
    if (!owner || !f[5].startsWith('Player-')) return;
    const a = SPELL_ADV + ADVANCED_FIELDS;
    const id = num(f[9]);
    // amount, baseAmount, overhealing, absorbed, critical
    this.note({
      k: 'heal', t, s: owner, pet: owner !== src, d: this.unit(f[5], f[6]), id, n: this.spell(id, f[10]),
      a: Math.max(0, num(f[a]) - num(f[a + 2])), c: f[a + 4] === '1', p: periodic,
    });
  }

  spell(id, name) {
    const n = this.intern(name);
    if (!this.spellNames.has(id)) this.spellNames.set(id, n);
    return n;
  }

  cast(t, f) {
    this.learnOwner(f, SPELL_ADV);
    if (!f[1].startsWith('Player-')) return;
    const s = this.unit(f[1], f[2]);
    const id = num(f[9]);
    const n = this.spell(id, f[10]);
    const cls = SIGNATURE_CLASS.get(n);
    if (cls) {
      let votes = this.classVotes.get(s);
      if (!votes) this.classVotes.set(s, (votes = new Map()));
      votes.set(cls, (votes.get(cls) || 0) + 1);
    }
    const e = { k: 'cast', t, s, d: f[5].startsWith('0000') ? '' : this.unit(f[5], f[6]), id, n };
    // Advanced block describes the caster; power type 0 is mana.
    if (f[SPELL_ADV] === f[1] && f[SPELL_ADV + 10] === '0' && num(f[SPELL_ADV + 12]) > 0) {
      e.mana = num(f[SPELL_ADV + 11]) / num(f[SPELL_ADV + 12]);
    }
    this.note(e);
  }

  castStart(t, f) {
    if (!f[1].startsWith('Player-')) return;
    this.note({ k: 'start', t, s: this.unit(f[1], f[2]), id: num(f[9]), n: this.spell(num(f[9]), f[10]) });
  }

  died(t, f) {
    const d = this.unit(f[5], f[6]);
    if (f[5].startsWith('Player-')) {
      // The last field is 1 when the "death" is a Feign Death.
      const hits = (this.hitsTaken.get(d) || []).filter((h) => t - h.t < 8000);
      this.note({ k: 'death', t, s: d, feign: f[9] === '1', hits });
    } else for (const a of this.auras.get(d) || []) if (a.end === Infinity) this.closeAura(a, t);
  }

  aura(t, ev, f) {
    const dstPlayer = f[5].startsWith('Player-');
    const srcPlayer = f[1].startsWith('Player-');
    const type = f[12];
    if (!(dstPlayer && type === 'BUFF') && !(srcPlayer && !dstPlayer && type === 'DEBUFF')) return;
    const s = this.unit(f[1], f[2]);
    const d = this.unit(f[5], f[6]);
    const id = num(f[9]);
    const n = this.spell(id, f[10]);
    const key = `${d}|${s}|${n}`;
    const open = this.openAuras.get(key);
    if (ev === 'SPELL_AURA_REMOVED') {
      if (open) this.closeAura(open, t);
      else this.addAura({ d, s, id, n, type, start: this.firstTime, end: t, refresh: [], guessed: true });
      return;
    }
    if (open) { open.refresh.push(t); return; }
    const a = this.addAura({
      d, s, id, n, type, start: ev === 'SPELL_AURA_REFRESH' ? this.firstTime : t, end: Infinity,
      refresh: ev === 'SPELL_AURA_REFRESH' ? [t] : [], guessed: ev === 'SPELL_AURA_REFRESH',
    });
    this.openAuras.set(key, a);
  }

  addAura(a) {
    let list = this.auras.get(a.d);
    if (!list) this.auras.set(a.d, (list = []));
    list.push(a);
    return a;
  }

  closeAura(a, t) {
    a.end = t;
    this.openAuras.delete(`${a.d}|${a.s}|${a.n}`);
  }

  // --- result -------------------------------------------------------------

  finish() {
    if (this.encounter) this.finishEncounter(this.lastTime, null);
    this.closePull();
    const classes = new Map();
    for (const [guid, info] of this.combatants) {
      if (SPEC_CLASS[info.specId]) classes.set(guid, SPEC_CLASS[info.specId]);
    }
    for (const [guid, votes] of this.classVotes) {
      if (classes.has(guid)) continue;
      const best = [...votes].sort((a, b) => b[1] - a[1])[0];
      if (best[1] >= 3) classes.set(guid, best[0]);
    }
    for (const list of this.auras.values()) for (const a of list) if (a.end === Infinity) a.end = this.lastTime;
    return {
      lines: this.lines, badLines: this.badLines, advanced: this.advanced,
      start: this.firstTime, end: this.lastTime,
      fights: this.fights, units: this.units, classes, combatants: this.combatants,
      spellNames: this.spellNames, auras: this.auras,
    };
  }
}

/** Feed decoded text chunks (sync or async iterable) through the parser. */
export async function parseChunks(chunks, onProgress) {
  const p = new LogParser();
  let rest = '';
  let read = 0;
  for await (const chunk of chunks) {
    read += chunk.length;
    const text = rest + chunk;
    let from = 0;
    for (let nl = text.indexOf('\n'); nl !== -1; nl = text.indexOf('\n', from)) {
      p.line(text.charCodeAt(nl - 1) === 13 ? text.slice(from, nl - 1) : text.slice(from, nl));
      from = nl + 1;
    }
    rest = text.slice(from);
    if (onProgress) onProgress(read);
  }
  if (rest) p.line(rest);
  return p.finish();
}
