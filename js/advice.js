// Turns statistics into ranked, concrete suggestions.
//
// Each suggestion's `gain` is an estimate of the DPS (or HPS) *you* would add, using
// your own average damage per cast/tick, so a peer's better gear doesn't inflate it.

import {
  AUTO_ATTACKS, ENCHANT_SLOTS, SAME_BUILD, SLOTS, buildScopes, debuffDuration, listCharacters,
  pickMetric, playerStats, short, similarity, tookPart,
} from './analyze.js';

const pct = (x) => `${Math.round(x * 100)}%`;
const r0 = (x) => Math.round(x).toLocaleString('en-US');
const r1 = (x) => (Math.round(x * 10) / 10).toFixed(1);
const cpm = (st, a) => (a && st.alive ? (a.casts / st.alive) * 60 : 0);
const times = (n) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);

/** "38% more often" / "2.4× as often"; empty when you (almost) never cast it. */
function moreOften(them, you) {
  const ratio = them / you;
  if (ratio >= 10) return '';
  return ratio >= 2 ? `${r1(ratio)}× as often` : `${Math.round((ratio - 1) * 100)}% more often`;
}

/** "Hunter X casts Serpent Sting 38% more often than you and gets 52 more DPS from it." */
function castSentence(who, name, them, you, extra) {
  const often = moreOften(them, you);
  if (often) return `${who} casts ${name} ${often}${often.endsWith('as often') ? ' as you' : ' than you'}${extra}.`;
  return `${who} casts ${name} ${r1(them)} times a minute${extra}. You ${you > 0 ? 'hardly ever cast it' : 'never cast it here'}.`;
}

/** Class-specific "how", only where there's something to say beyond "press it more". */
const HOW = {
  'Serpent Sting': 'Put it on every mob that will live long enough to tick it out, and swap back to refresh it as it falls off.',
  'Multi-Shot': 'Use it on cooldown whenever a second target is in range.',
  'Arcane Shot': 'It is instant, so use it while moving and between Auto Shots.',
  'Aimed Shot': 'Start it right after an Auto Shot fires so it does not delay the next one.',
  'Sniper Shot': 'It has a long cast, so start it right after an Auto Shot and when you know you can stand still.',
  Volley: 'Use it when a pack is stacked up and nobody is about to move it.',
  'Explosive Trap': 'Drop it where the tank will hold the pack.',
};

/** Procs we can name a source for: spell id -> item. */
const PROC_ITEMS = { 'Flame Lash': { id: 22321, name: 'Heart of Wyrmthalak' } };

const FLASK = /Flask|Distilled Wisdom|Supreme Power|Chromatic Resistance/i;
const RAID_BUFF = /Blessing of|Prayer of (Fortitude|Spirit|Shadow)|Power Word: Fortitude|Divine Spirit|Mark of the Wild|Gift of the Wild|Arcane (Intellect|Brilliance)|Battle Shout|Trueshot Aura|Leader of the Pack|Windfury|Strength of Earth|Grace of Air/;
const CONSUMABLE = /\b(Flask|Elixir|Juju|Firewater|Distilled Wisdom|Greater Agility|Well Fed|Potion of|Greater Arcane|Shadow Power|Greater Firepower)\b/i;

/** Long-cooldown self buffs, found from how the class uses them in this log. */
export function findCooldowns(log, guids) {
  const gaps = new Map();
  for (const g of guids) {
    const last = new Map();
    const selfBuffs = new Set((log.auras.get(g) || []).filter((a) => a.s === g && a.end - a.start >= 5000 && a.end - a.start <= 45000).map((a) => a.n));
    for (const f of log.fights) {
      for (const c of f.casts) {
        if (c.s !== g || !selfBuffs.has(c.n) || CONSUMABLE.test(c.n) || /^(Track|Aspect) /.test(c.n)) continue;
        const e = gaps.get(c.n) || { min: Infinity, uses: 0 };
        if (last.has(c.n)) e.min = Math.min(e.min, c.t - last.get(c.n));
        e.uses++;
        last.set(c.n, c.t);
        gaps.set(c.n, e);
      }
    }
  }
  return [...gaps].filter(([, e]) => e.uses >= 3 && e.min >= 60000).map(([n]) => n);
}

const topMobGap = (them, themDur, me, meDur) => {
  let best = null;
  for (const [mob, dmg] of them.byMob) {
    const gap = dmg / themDur - (me?.byMob.get(mob) || 0) / meDur;
    if (!best || gap > best.gap) best = { mob, gap };
  }
  return best;
};

/**
 * @param ctx { log, scope, me, peers:[{st,name,same}], overall, cooldowns, unit }
 * @returns suggestions, best first
 */
export function advise(ctx) {
  const { log, scope, me, unit } = ctx;
  const same = ctx.peers.filter((p) => p.same);
  const rivals = same.length ? same : ctx.peers;
  const tips = [];
  const min = Math.max(3, me.dps * 0.01);
  deathTip(ctx, tips, min);
  if (!rivals.length) return tips;

  // --- casting ---
  // With nobody on your build, only abilities you both really use can be compared.
  const names = new Set(rivals.flatMap((p) => [...p.st.abilities.keys()])
    .filter((n) => same.length || me.abilities.get(n)?.casts >= 3));
  const candidates = [];
  for (const name of names) {
    if (name.startsWith('Pet:')) continue;
    let best = null;
    for (const p of rivals) {
      const c = compareAbility(ctx, p, name);
      if (c && c.gross >= min && (!best || c.gross > best.gross)) best = c;
    }
    if (!best) continue;
    // Your next cast rarely lands as well as your average one, so if the peer's extra
    // casts bought them less than that average suggests, meet in the middle.
    const seen = best.them.total / best.peer.st.dur - (best.mine?.total || 0) / me.dur;
    if (seen < best.gross) best.gross = (best.gross + Math.max(0, seen)) / 2;
    candidates.push(best);
  }

  // Extra casts have to come from somewhere: first idle time the peer doesn't have,
  // then your weakest over-used ability. Best damage per second of casting goes first.
  candidates.sort((a, b) => b.perSec - a.perSec);
  let used = 0;
  for (const c of candidates) {
    let swap = null;
    let gain = c.gross;
    if (c.timeNeeded) {
      const free = Math.max(0, me.idlePct - c.peer.st.idlePct - used);
      const covered = Math.min(c.timeNeeded, free);
      used += covered;
      const rest = c.timeNeeded - covered;
      swap = rest > 0.002 ? weakestOverused(ctx, c) : null;
      if (swap) gain -= rest * swap.perSec * (me.alive / me.dur);
    }
    if (gain >= min) tips.push(castTip(ctx, c, gain, swap));
  }

  targetsPerCastTip(ctx, rivals, tips, min);
  clippingTip(ctx, tips, min);
  manaTip(ctx, rivals, tips);
  if (same.length) {
    idleTip(ctx, rivals, tips);
    utilityTip(ctx, rivals, tips, min);
    cooldownTip(ctx, rivals, tips);
    buffTip(ctx, rivals, tips);
    procTip(ctx, rivals, tips, min);
    powerTip(ctx, rivals, tips);
    enchantTip(ctx, rivals, tips);
  }
  otherBuildTip(ctx, tips);

  const order = { do: 0, prep: 1, note: 2 };
  tips.sort((a, b) => order[a.kind] - order[b.kind] || (b.gain ?? -1) - (a.gain ?? -1));
  return tips.map((t) => ({ ...t, unit }));
}

function compareAbility(ctx, peer, name) {
  const { me, log, metric } = ctx;
  const them = peer.st.abilities.get(name);
  const mine = me.abilities.get(name);
  if (!them || !them.casts && !AUTO_ATTACKS.has(name) || them.total <= 0) return null;
  const share = me.alive / me.dur;

  if (AUTO_ATTACKS.has(name)) {
    if (!mine?.hits) return null;
    const theirRate = (them.hits + them.misses) / peer.st.alive;
    const myRate = (mine.hits + mine.misses) / me.alive;
    if (theirRate < myRate * 1.05) return null;
    return {
      type: 'auto', name, peer, them, mine, theirRate: theirRate * 60, myRate: myRate * 60,
      gross: (theirRate - myRate) * (mine.total / (mine.hits + mine.misses)) * share, perSec: Infinity,
    };
  }

  const theirCpm = cpm(peer.st, them);
  const myCpm = cpm(me, mine);
  if (them.casts < 2) return null;
  // Your own value per cast where we have one, else from the whole log, else the peer's.
  const overall = ctx.overall.abilities.get(name);
  const src = mine?.casts >= 3 ? mine : overall?.casts >= 3 ? overall : them;
  const perCast = src.total / src.casts;
  const castSec = src.castSec || 1.5;
  const base = {
    name, peer, them, mine, theirRate: theirCpm, myRate: myCpm, perCast, perSec: perCast / castSec,
    neverCast: !overall?.casts, borrowed: src === them,
  };

  const isDot = metric === 'damage' && them.tickTotal > them.total * 0.6 && peer.st.debuffs.has(name);
  if (isDot) {
    const tick = mine?.ticks >= 5 ? mine.tickTotal / mine.ticks : overall?.ticks ? overall.tickTotal / overall.ticks : them.tickTotal / them.ticks;
    const gross = (them.ticks / peer.st.alive - (mine?.ticks || 0) / me.alive) * tick * share;
    const extraCasts = Math.max(0, theirCpm - myCpm);
    return { ...base, type: 'dot', gross, timeNeeded: (extraCasts * castSec) / 60 };
  }
  if (theirCpm < myCpm * 1.1) return null;
  return {
    ...base, type: 'cast', gross: ((theirCpm - myCpm) / 60) * perCast * share,
    timeNeeded: ((theirCpm - myCpm) * castSec) / 60,
  };
}

function weakestOverused({ me }, c) {
  let worst = null;
  for (const a of me.abilities.values()) {
    if (a.name === c.name || AUTO_ATTACKS.has(a.name) || a.casts < 3 || a.total <= 0) continue;
    const mine = cpm(me, a);
    if (mine < 0.5 || mine < cpm(c.peer.st, c.peer.st.abilities.get(a.name)) * 1.1) continue;
    const perSec = a.total / a.casts / a.castSec;
    if (perSec < c.perSec && (!worst || perSec < worst.perSec)) worst = { name: a.name, perSec };
  }
  return worst;
}

function castTip({ me, unit, log }, c, gain, swap) {
  const { name, peer, them, mine } = c;
  const who = peer.name;
  const theirDps = them.total / peer.st.dur;
  const myDps = (mine?.total || 0) / me.dur;
  const rows = [
    ['Per minute', r1(c.myRate), r1(c.theirRate)],
    [`${unit} from it`, r0(myDps), r0(theirDps)],
  ];
  const extra = theirDps - myDps >= 3 ? ` and gets ${r0(theirDps - myDps)} more ${unit} from it` : '';
  const how = HOW[name] ? ` ${HOW[name]}` : '';
  const mob = topMobGap(them, peer.st.dur, mine, me.dur);
  const where = unit === 'DPS' && mob && c.peer.st.targets.size > 1 && mob.gap >= 3 ? ` The biggest difference is on ${mob.mob}.` : '';
  const swapText = swap ? ` Make room by casting less ${swap.name}, which does less ${unit === 'HPS' ? 'healing' : 'damage'} for the time it takes.` : '';

  if (c.type === 'auto') {
    return {
      kind: 'do', gain, title: `Keep ${name === 'Melee' ? 'your melee swings' : name} going`, peer: who, rows,
      text: `${who} lands ${Math.round((c.theirRate / c.myRate - 1) * 100)}% more of them (${r1(c.theirRate)} a minute, you ${r1(c.myRate)}). ${name === 'Auto Shot' ? 'Moving and long casts both hold Auto Shot back, so move in short steps right after a shot fires.' : 'Stay in range of the target while you move.'}`,
    };
  }
  if (c.type === 'dot') {
    const td = peer.st.debuffs.get(name);
    const md = me.debuffs.get(name);
    const theirUp = Math.min(1, td.unionSec / peer.st.alive);
    const myUp = Math.min(1, (md?.unionSec || 0) / me.alive);
    const theirT = td.targetSec / peer.st.alive;
    const myT = (md?.targetSec || 0) / me.alive;
    rows.push(['Uptime on something', pct(myUp), pct(theirUp)], ['Targets at once (avg)', r1(myT), r1(theirT)]);
    const spread = theirT - myT > 0.15 && theirT > theirUp * 1.15;
    const often = c.theirRate > c.myRate * 1.05
      ? castSentence(who, name, c.theirRate, c.myRate, extra)
      : `${who} gets more ticks out of ${name}${extra}.`;
    return {
      kind: 'do', gain, peer: who, rows,
      title: spread ? `Put ${name} on more targets` : `Keep ${name} up more`,
      text: `${often} ${spread ? `They keep it on ${r1(theirT)} targets on average, you on ${r1(myT)}.` : `Theirs is up ${pct(theirUp)} of the time, yours ${pct(myUp)}.`}${where}${how || ` It lasts ${debuffDuration(log, name)} seconds; refresh it as it ends.`}${swapText}`,
    };
  }
  const missing = c.neverCast
    ? ` It isn't anywhere in this log for you, so first check you have it trained or talented.`
    : '';
  const borrowed = c.borrowed ? ` The estimate uses ${who}'s average per cast, because you have too few of your own.` : '';
  return {
    kind: 'do', gain, peer: who, rows: [...rows, [unit === 'HPS' ? 'Healing per cast' : 'Damage per cast', mine?.casts ? r0(mine.total / mine.casts) : '–', r0(them.total / them.casts)]],
    title: c.myRate > 0 ? `Cast ${name} more` : `Start using ${name}`,
    text: `${castSentence(who, name, c.theirRate, c.myRate, extra)}${missing}${where}${how}${swapText}${borrowed}`,
  };
}

function deathTip({ me, log, scope }, tips, min) {
  if (!me.deaths.length) return;
  const lost = me.dur - me.alive;
  const gain = me.alive ? (me.total / me.alive) * (lost / me.dur) : 0;
  if (gain < min) return;
  const d = me.deaths.reduce((a, b) => (b.left > a.left ? b : a));
  const hit = d.hits?.at(-1);
  // Stacking boss debuffs are logged as coming from the player who carries them.
  const mobNames = new Set([...log.units.values()].filter((u) => !u.player).map((u) => u.name));
  const last = (d.hits || []).slice(-3);
  const from = (h) => (mobNames.has(h.by) ? ` from ${h.by}` : '');
  const growing = last.length === 3 && last.every((h, i) => h.n === hit.n && (!i || h.a > last[i - 1].a * 1.1));
  const recap = last.length
    ? ` The last hits were ${last.map((h) => `${h.n}${from(h)} (${r0(h.a)})`).join(', ')}.${growing ? ` ${hit.n} was hitting harder each time, so look for the way to clear it or stop it building up.` : ''}` : '';
  const time = `${Math.floor(d.at / 60)}:${String(Math.floor(d.at % 60)).padStart(2, '0')}`;
  tips.push({
    kind: 'do', gain, title: hit ? `Survive ${hit.n === 'Melee' ? `${hit.by || 'melee'}'s melee hits` : hit.n}` : 'Stay alive',
    text: `${me.deaths.length > 1 ? `You died ${me.deaths.length} times and missed` : `You died ${time} in and missed`} ${Math.round(lost)} seconds of ${scope.type === 'all' ? 'fighting' : 'the fight'}.${me.deaths.length > 1 ? ' On the costliest one,' : ''}${me.deaths.length > 1 ? recap.replace(' The', ' the') || ' nothing was logged hitting you.' : recap}`,
    rows: [],
  });
}

function targetsPerCastTip({ me, metric }, rivals, tips, min) {
  if (metric === 'heals') return;
  let best = null;
  for (const p of rivals) {
    for (const [name, them] of p.st.abilities) {
      const mine = me.abilities.get(name);
      if (!mine || mine.casts < 3 || them.casts < 3 || !mine.hits || AUTO_ATTACKS.has(name)) continue;
      const theirs = them.hits / them.casts;
      const yours = mine.hits / mine.casts;
      if (theirs < 1.3 || theirs < yours * 1.2) continue;
      const gain = (mine.casts * (theirs - yours) * ((mine.hitTotal + mine.critTotal) / mine.hits)) / me.dur;
      if (gain >= min && (!best || gain > best.gain)) best = { gain, name, theirs, yours, p };
    }
  }
  if (!best) return;
  tips.push({
    kind: 'do', gain: best.gain, peer: best.p.name, title: `Hit more targets with each ${best.name}`,
    text: `${best.p.name} gets ${r1(best.theirs)} hits per cast, you get ${r1(best.yours)}. Wait for the mobs to be stacked, or aim at the one in the middle of the pack.`,
    rows: [['Hits per cast', r1(best.yours), r1(best.theirs)]],
  });
}

function clippingTip({ me, log }, tips, min) {
  for (const [name, d] of me.debuffs) {
    const a = me.abilities.get(name);
    if (!a?.ticks || d.early < 3 || d.early / d.applied < 0.12) continue;
    // Each early refresh is a cast that bought only part of a debuff: count it as one wasted cast's time.
    const best = Math.max(0, ...[...me.abilities.values()].filter((x) => x.casts >= 3 && x.castSec && !x.ticks).map((x) => x.total / x.casts / x.castSec));
    const gain = (d.early * 1.5 * best) / me.dur / 2;
    if (gain < min) continue;
    tips.push({
      kind: 'do', gain, title: `Stop refreshing ${name} early`,
      text: `${d.early} of your ${d.applied} casts replaced one that still had more than 4 of its ${debuffDuration(log, name)} seconds left. Let it run down and use those casts on something else.`,
      rows: [],
    });
  }
}

function idleTip({ me }, rivals, tips) {
  const p = rivals.reduce((a, b) => (b.st.idlePct < a.st.idlePct ? b : a));
  const gap = me.idlePct - p.st.idlePct;
  if (gap < 0.05) return;
  tips.push({
    kind: 'do', gain: null, peer: p.name, title: 'Leave fewer gaps between casts',
    text: `You had no ability going ${pct(me.idlePct)} of the time, ${p.name} ${pct(p.st.idlePct)}. That is ${r0(gap * 60)} more seconds of casting a minute for them, and it is where the extra casts on this page come from.`,
    rows: [['Time not casting', pct(me.idlePct), pct(p.st.idlePct)]],
  });
}

const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);

function manaTip({ me, scope }, rivals, tips) {
  if (!me.manaKnown) return;
  const low = me.lowMana / me.alive;
  if (low > 0.15) {
    tips.push({
      kind: 'do', gain: null, title: 'You are running out of mana',
      text: `You were under 10% mana for ${pct(low)} of the fight. Use a mana potion or rune as soon as you are missing enough mana to get all of it, so the cooldown is ready again later.`, rows: [],
    });
    return;
  }
  if (scope.type === 'trash' || scope.id === 'all-trash') return;
  const mine = avg(me.endMana);
  const p = rivals.filter((x) => x.st.endMana.length).sort((a, b) => avg(a.st.endMana) - avg(b.st.endMana))[0];
  if (!p || !(mine > 0.35) || mine - avg(p.st.endMana) < 0.15) return;
  tips.push({
    kind: 'do', gain: null, peer: p.name, title: 'Spend your mana',
    text: `You ended with ${pct(mine)} mana${me.fights > 1 ? ' on average' : ''}, ${p.name} with ${pct(avg(p.st.endMana))}. You can afford more casts.`,
    rows: [['Mana left at the end', pct(mine), pct(avg(p.st.endMana))]],
  });
}

function utilityTip({ me, unit }, rivals, tips, min) {
  // GCDs spent on things that do no damage themselves, much more than a peer does.
  // One is worth roughly one cast of your most-used direct attack.
  const usual = [...me.abilities.values()].filter((x) => x.castSec && !x.ticks && x.total && !AUTO_ATTACKS.has(x.name)).sort((a, b) => b.casts - a.casts)[0];
  if (!usual) return;
  const filler = usual.total / usual.casts / usual.castSec;
  for (const name of ["Hunter's Mark", 'Faerie Fire', 'Curse of the Elements', 'Expose Armor', 'Demoralizing Shout', 'Battle Shout', 'Slice and Dice']) {
    const a = me.abilities.get(name);
    if (!a || a.casts < 3) continue;
    const p = rivals.reduce((x, y) => (cpm(y.st, y.st.abilities.get(name)) < cpm(x.st, x.st.abilities.get(name)) ? y : x));
    const diff = cpm(me, a) - cpm(p.st, p.st.abilities.get(name));
    const gain = (diff * 1.5 * filler) / 60;
    if (diff < 0.4 || gain < min / 2) continue;
    tips.push({
      kind: 'do', gain, peer: p.name, title: `Share the ${name} work`,
      text: `You cast it ${r1(cpm(me, a))} times a minute, ${p.name} ${r1(cpm(p.st, p.st.abilities.get(name)))}. It helps the whole raid, so it still needs doing, but every cast costs you an attack. Agree who covers which target.`,
      rows: [['Casts per minute', r1(cpm(me, a)), r1(cpm(p.st, p.st.abilities.get(name)))]],
    });
  }
}

function cooldownTip({ me, scope, cooldowns }, rivals, tips) {
  if (scope.type === 'trash' || scope.id === 'all-trash') return;
  for (const name of cooldowns) {
    const mine = me.cooldowns.get(name);
    let best = null;
    for (const p of rivals) {
      const them = p.st.cooldowns.get(name);
      if (!them) continue;
      const more = them.uses / p.st.fights - (mine?.uses || 0) / me.fights;
      const later = mine ? avg(mine.first) - avg(them.first) : 0;
      if (more >= 0.5 && (!best || more > best.more)) best = { p, them, more };
      else if (!best && mine && Math.abs(more) < 0.5 && later >= 10) best = { p, them, later };
    }
    if (!best) continue;
    const { p, them } = best;
    if (!mine && !me.everCast.has(name)) continue; // racial or trinket they don't have
    tips.push({
      kind: 'do', gain: null, peer: p.name,
      title: best.more ? `Use ${name} more` : `Use ${name} sooner`,
      text: best.more
        ? `${p.name} used it ${times(them.uses)}, you ${mine ? times(mine.uses) : 'never did'}. Use it early so it is ready again before the end.`
        : `${p.name} first uses it ${r0(avg(them.first))} seconds in, you ${r0(avg(mine.first))} seconds in. Using it earlier leaves time for it to come back.`,
      rows: [['Uses', String(mine?.uses || 0), String(them.uses)], ['First use', mine ? `${r0(avg(mine.first))}s` : '–', `${r0(avg(them.first))}s`]],
    });
  }
}

function buffTip({ me, scope }, rivals, tips) {
  const haveFlask = [...me.buffs].some(([n, b]) => FLASK.test(n) && b.up / me.dur > 0.5);
  const own = new Map(); const raid = new Map();
  for (const p of rivals) {
    for (const [name, b] of p.st.buffs) {
      const theirs = b.up / p.st.dur;
      const yours = (me.buffs.get(name)?.up || 0) / me.dur;
      if (theirs < 0.5 || yours > 0.1) continue;
      if (b.self && CONSUMABLE.test(name) && scope.type !== 'trash' && !(haveFlask && FLASK.test(name))) own.set(name, p.name);
      else if (!b.self && RAID_BUFF.test(name)) raid.set(name, p.name);
    }
  }
  if (own.size) {
    const who = [...new Set(own.values())].join(' and ');
    tips.push({
      kind: 'prep', gain: null, peer: who, title: `Consumables you didn't have: ${[...own.keys()].join(', ')}`,
      text: `${who} had ${own.size === 1 ? 'this' : 'these'} up for most of the fight. Some elixirs replace each other, so check what you would lose before switching.`, rows: [],
    });
  }
  const similarBlessing = (n) => [...me.buffs].some(([m, b]) => b.up / me.dur > 0.5 && m.replace(/^(Greater|Prayer of|Lesser) ?/, '') === n.replace(/^(Greater|Prayer of|Lesser) ?/, ''));
  const missing = [...raid.keys()].filter((n) => !similarBlessing(n));
  if (missing.length) {
    tips.push({
      kind: 'prep', gain: null, title: `Ask for ${missing.join(', ')}`,
      text: `${[...new Set(missing.map((n) => raid.get(n)))].join(' and ')} had ${missing.length === 1 ? 'it' : 'them'} from someone else in the raid. You didn't.`, rows: [],
    });
  }
}

function enchantTip({ me, log, scope }, rivals, tips) {
  if (scope.type !== 'all') return;
  const mine = log.combatants.get(me.guid)?.gear;
  if (!mine) return;
  const missing = Object.entries(ENCHANT_SLOTS).filter(([i]) => mine[i]?.id && !mine[i].enchant
    && rivals.some((p) => log.combatants.get(p.st.guid)?.gear[i]?.enchant));
  if (!missing.length) return;
  const who = [...new Set(missing.flatMap(([i]) => rivals.filter((p) => log.combatants.get(p.st.guid)?.gear[i]?.enchant).map((p) => p.name)))];
  const slots = missing.map(([, n]) => n.toLowerCase()).join(', ');
  tips.push({
    kind: 'prep', gain: null, title: `Enchant your ${slots}`, rows: [],
    text: `${missing.length === 1 ? 'It had' : 'They had'} no enchant on your last boss pull. ${who.join(' and ')} had one there.`,
  });
}

function procTip({ me, unit, scope }, rivals, tips, min) {
  if (scope.type !== 'all') return; // same gear all night: once is enough
  for (const p of rivals) {
    for (const [name, a] of p.st.abilities) {
      if (a.casts || a.pet || AUTO_ATTACKS.has(name) || name.startsWith('Pet:') || name.includes('Totem')) continue;
      if (me.abilities.get(name)?.total) continue;
      const dps = a.total / p.st.dur;
      if (dps < min || p.st.everCast.has(name)) continue;
      const item = PROC_ITEMS[name];
      tips.push({
        kind: 'prep', gain: dps, peer: p.name, title: `${name} is a proc you don't have`, item,
        text: `It gave ${p.name} ${r0(dps)} ${unit} without a cast. ${item ? `It comes from the trinket ${item.name}. Weigh it against the trinket you would take off.` : 'It comes from gear, a talent or the fight itself. The gear table shows what each of you wears.'}`,
        rows: [],
      });
    }
  }
}

function powerTip({ me, unit }, rivals, tips) {
  let best = null;
  for (const p of rivals) {
    let gap = 0; let myHits = 0; let myCrits = 0; let thHits = 0; let thCrits = 0; let myPlain = 0; let thPlain = 0;
    for (const [name, a] of me.abilities) {
      const b = p.st.abilities.get(name);
      if (!b || a.hits < 5 || b.hits < 5) continue;
      const mineAvg = (a.hitTotal + a.critTotal) / a.hits;
      const theirAvg = (b.hitTotal + b.critTotal) / b.hits;
      gap += (theirAvg - mineAvg) * a.hits;
      myHits += a.hits; myCrits += a.crits; thHits += b.hits; thCrits += b.crits;
      if (a.hits > a.crits && b.hits > b.crits) {
        myPlain += (a.hitTotal / (a.hits - a.crits)) * a.hits;
        thPlain += (b.hitTotal / (b.hits - b.crits)) * a.hits;
      }
    }
    if (!myHits || !thHits) continue;
    const r = { p, dps: gap / me.dur, myCrit: myCrits / myHits, thCrit: thCrits / thHits, size: thPlain / myPlain - 1 };
    if (!best || r.dps > best.dps) best = r;
  }
  if (!best || best.dps < me.dps * 0.04) return;
  const { p } = best;
  tips.push({
    kind: 'note', gain: best.dps, peer: p.name, title: `${p.name} hits harder`,
    text: `${best.thCrit - best.myCrit > 0.03 ? `They crit ${pct(best.thCrit)} of the time, you ${pct(best.myCrit)}. ` : ''}${best.size > 0.03 ? `Their normal hits are ${pct(best.size)} bigger. ` : ''}${me.dur < 300 ? 'On a fight this short, crits are partly luck.' : 'That is gear, talents and buffs rather than which buttons you press.'}`,
    rows: [['Crit chance', pct(best.myCrit), pct(best.thCrit)]],
  });
}

function otherBuildTip({ me, peers, unit }, tips) {
  const other = peers.filter((p) => !p.same).sort((a, b) => b.st.dps - a.st.dps)[0];
  if (!other || other.st.dps <= me.dps || !peers.some((p) => p.same)) return;
  const top = [...other.st.abilities.values()].sort((a, b) => b.total - a.total).slice(0, 3);
  tips.push({
    kind: 'note', gain: null, peer: other.name, title: `${other.name} beat you with a different build`,
    text: `They did ${r0(other.st.dps - me.dps)} more ${unit}, mostly from ${top.map((a) => `${a.name.replace('Pet: ', 'pet ')} (${r0(a.total / other.st.dur)})`).join(', ')}. Their abilities are not comparable with yours, so they are left out of the suggestions.`,
    rows: [],
  });
}

function strengths({ me, peers }) {
  const rivals = peers.filter((p) => p.same);
  const out = [];
  for (const [name, a] of me.abilities) {
    const mine = a.total / me.dur;
    const theirs = Math.max(0, ...rivals.map((p) => (p.st.abilities.get(name)?.total || 0) / p.st.dur));
    if (rivals.length && a.casts >= 2 && mine - theirs > me.dps * 0.02) out.push({ name, ahead: Math.round(mine - theirs) });
  }
  return out.sort((a, b) => b.ahead - a.ahead).slice(0, 3);
}

/** Everything the page shows for one character. Plain data: safe to postMessage. */
export function buildReport(log, guid) {
  const metric = pickMetric(log, guid);
  const unit = metric === 'heals' ? 'HPS' : 'DPS';
  const cls = log.classes.get(guid);
  const classmates = listCharacters(log).filter((c) => c.cls === cls && c.guid !== guid);
  const stats = (g, fights) => {
    const st = playerStats(log, g, fights, metric);
    st.everCast = everCast.get(g);
    return st;
  };
  const everCast = new Map([guid, ...classmates.map((c) => c.guid)].map((g) => [
    g, new Set(log.fights.flatMap((f) => f.casts.filter((c) => c.s === g).map((c) => c.n))),
  ]));
  const attended = (g) => log.fights.filter((f) => tookPart(f, g, metric));
  const overall = stats(guid, attended(guid));
  const sim = new Map(classmates.map((c) => [c.guid, similarity(overall, stats(c.guid, attended(c.guid)))]));
  const cooldowns = findCooldowns(log, [guid, ...classmates.map((c) => c.guid)]);

  const scopes = [];
  for (const scope of buildScopes(log)) {
    const fights = scope.fights.filter((f) => tookPart(f, guid, metric));
    const base = {
      id: scope.id, type: scope.type, name: scope.name, attempt: scope.attempt, attempts: scope.attempts, kill: scope.kill,
      start: scope.fights[0].start, seconds: scope.fights.reduce((s, f) => s + (f.end - f.start) / 1000, 0), pulls: scope.fights.length,
      noSameBuild: false, missed: scope.fights.length - fights.length,
    };
    if (!fights.length) { scopes.push({ ...base, absent: true, ranking: [], tips: [], strengths: [], abilities: [], targets: [] }); continue; }
    const me = stats(guid, fights);
    const peers = classmates.map((c) => {
      const theirs = fights.filter((f) => tookPart(f, c.guid, metric));
      if (theirs.length < fights.length * 0.6) return null;
      return { guid: c.guid, name: c.name, same: sim.get(c.guid) >= SAME_BUILD, st: stats(c.guid, theirs) };
    }).filter(Boolean);
    const ctx = { log, scope, me, peers, overall, cooldowns, unit, metric };
    const columns = [{ guid, name: short(log, guid), same: true, st: me, you: true }, ...peers].sort((a, b) => b.st.dps - a.st.dps);
    scopes.push({
      ...base,
      ranking: columns.map((p) => ({
        guid: p.guid, name: p.name, you: !!p.you, same: p.same, dps: p.st.dps, deaths: p.st.deaths.length, idle: p.st.idlePct,
      })),
      noSameBuild: peers.length > 0 && !peers.some((p) => p.same),
      tips: advise(ctx),
      strengths: strengths(ctx),
      abilities: table(columns, (st) => st.abilities, (a, st) => ({ dps: a.total / st.dur, cpm: cpm(st, a) })),
      targets: table(columns, (st) => st.targets, (v, st) => ({ dps: v / st.dur })),
    });
  }
  return { guid, name: short(log, guid), cls, unit, scopes, gear: gearReport(log, guid, classmates, sim) };
}

function table(columns, pick, cell) {
  const names = new Set(columns.flatMap((c) => [...pick(c.st).keys()]));
  return [...names].map((name) => ({
    name,
    cells: columns.map((c) => { const v = pick(c.st).get(name); return v === undefined ? null : cell(v, c.st); }),
  })).filter((r) => r.cells.some((c) => c && c.dps >= 1))
    .sort((a, b) => Math.max(...b.cells.map((c) => c?.dps || 0)) - Math.max(...a.cells.map((c) => c?.dps || 0)));
}

function gearReport(log, guid, classmates, sim) {
  const people = [{ guid, name: short(log, guid), you: true, same: true }, ...classmates.map((c) => ({ guid: c.guid, name: c.name, same: sim.get(c.guid) >= SAME_BUILD }))]
    .filter((p) => log.combatants.has(p.guid));
  if (!people.length || !people[0].you) return null;
  const info = (p) => log.combatants.get(p.guid);
  const slots = SLOTS.map((slot, i) => ({ slot, i })).filter(({ slot }) => slot !== 'Shirt' && slot !== 'Tabard').map(({ slot, i }) => ({
    slot,
    cells: people.map((p) => {
      const g = info(p).gear[i];
      return g?.id ? { id: g.id, ilvl: g.ilvl, noEnchant: i in ENCHANT_SLOTS && !g.enchant } : null;
    }),
  })).filter((s) => s.cells.some(Boolean));
  const ilvl = people.map((p) => {
    const worn = info(p).gear.filter((g, i) => g.id && SLOTS[i] !== 'Shirt' && SLOTS[i] !== 'Tabard');
    return worn.reduce((s, g) => s + g.ilvl, 0) / worn.length;
  });
  return { people, slots, ilvl, stats: people.map((p) => info(p).stats) };
}
