import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LogParser, parseChunks, parseTimestamp, splitFields } from '../js/parser.js';
import { deadSpans, listCharacters, playerStats, unionLength } from '../js/analyze.js';
import { buildReport } from '../js/advice.js';
import { ADD, FakeLog, P, hunterFight } from './fake-log.js';

const parse = (l) => parseChunks([String(l)]);
const boss = (report) => report.scopes.find((s) => s.type === 'boss');
const tip = (scope, re) => scope.tips.find((t) => re.test(t.title));

test('splits quoted names that contain commas', () => {
  assert.deepEqual(splitFields('A,"Boss, the Large",0x1,nil'), ['A', 'Boss, the Large', '0x1', 'nil']);
});

test('reads timestamps with and without a year', () => {
  assert.equal(parseTimestamp('12/20/2026 18:16:14.286-8'), Date.UTC(2026, 11, 20, 18, 16, 14, 286));
  assert.equal(parseTimestamp('12/20 18:16:14.286'), Date.UTC(2000, 11, 20, 18, 16, 14, 286));
});

test('chunk boundaries do not change the result', async () => {
  const text = String(hunterFight());
  const pieces = text.match(/[\s\S]{1,97}/g);
  const [a, b] = await Promise.all([parseChunks([text]), parseChunks(pieces)]);
  assert.equal(b.lines, a.lines);
  assert.equal(b.badLines, 0);
  assert.equal(b.fights[0].damage.length, a.fights[0].damage.length);
});

test('overlapping intervals are only counted once', () => {
  assert.equal(unionLength([[0, 10], [5, 15], [20, 25]]), 20);
});

test('overkill is not counted as damage', async () => {
  const log = await parse(new FakeLog().start(0).cast(1, 'Me', 1, 'Arcane Shot').hit(1, 'Me', 1, 'Arcane Shot', 500, { over: 200 }).end(10));
  assert.equal(playerStats(log, P.Me, log.fights).total, 300);
});

test('Feign Death is not a death', async () => {
  const log = await parse(new FakeLog().start(0).cast(1, 'Me', 1, 'Arcane Shot').died(5, 'Me', 1).cast(9, 'Me', 1, 'Arcane Shot').end(10));
  assert.deepEqual(deadSpans(log.fights[0], P.Me), []);
});

test('a debuff whose end was never logged stops at its normal duration', async () => {
  const l = hunterFight();
  l.cast(100, 'Me', 13, 'Serpent Sting', ADD).aura(100, 'APPLIED', 'Me', 13, 'Serpent Sting', ADD);
  l.start(200).cast(201, 'Me', 13, 'Serpent Sting').hit(202, 'Me', 13, 'Serpent Sting', 1).end(260);
  const log = await parse(l.end(120));
  assert.equal(playerStats(log, P.Me, [log.fights[1]]).debuffs.has('Serpent Sting')
    && playerStats(log, P.Me, [log.fights[1]]).debuffs.get('Serpent Sting').targetSec > 0, false);
});

test('trash is split into pulls by gaps, and one-off hits are ignored', async () => {
  const l = new FakeLog();
  for (const from of [0, 60]) {
    for (let t = from; t < from + 20; t += 2) for (const p of ['Me', 'Rival', 'Knight']) l.cast(t, p, 1, 'Arcane Shot', ADD).hit(t, p, 1, 'Arcane Shot', 10, { dst: ADD });
  }
  l.hit(120, 'Me', 1, 'Arcane Shot', 10, { dst: ADD });
  const log = await parse(l);
  assert.deepEqual(log.fights.map((f) => f.type), ['trash', 'trash']);
  const trash = buildReport(log, P.Me).scopes.filter((s) => s.type === 'trash');
  assert.deepEqual(trash.map((s) => [s.name, s.pulls]), [['Test Add', 2]]);
});

test('suggests stinging more targets, with the right comparison and estimate', async () => {
  const log = await parse(hunterFight().end(120));
  assert.equal(listCharacters(log).find((c) => c.name === 'Me').cls, 'Hunter');
  const s = boss(buildReport(log, P.Me));
  const t = tip(s, /Serpent Sting on more targets/);
  assert.ok(t);
  assert.equal(t.peer, 'Rival');
  assert.match(t.text, /2\.0× as often as you/);
  assert.match(t.text, /Test Add/);
  // The rival's extra 7 stings × 5 ticks × 100 damage over 120 s.
  assert.ok(Math.abs(t.gain - 3500 / 120) < 1, `gain ${t.gain}`);
});

test('a different build is ranked but not used for advice', async () => {
  const s = boss(buildReport(await parse(hunterFight().end(120)), P.Me));
  assert.equal(s.ranking.find((r) => r.name === 'Brawler').same, false);
  assert.ok(!s.tips.some((t) => /Raptor Strike/.test(t.title)));
  assert.ok(!s.ranking.some((r) => r.name === 'Knight'), 'other classes are left out');
});

test('explains a death and what it cost', async () => {
  const l = hunterFight();
  l.events = l.events.filter(([t, b]) => t < 60 || !b.includes(`,${P.Me},"Me`));
  const s = boss(buildReport(await parse(l.hurt(59, 'Me', 'Big Slam', 9000).died(60, 'Me').end(120)), P.Me));
  const t = tip(s, /Survive Big Slam/);
  assert.match(t.text, /You died 1:00 in and missed 60 seconds/);
  assert.match(t.text, /Test Boss, the Large \(9,000\)/);
});

test('points out a missing enchant that a rival has', async () => {
  const l = hunterFight().end(120).start(200).end(230);
  const all = buildReport(await parse(l), P.Me).scopes.find((s) => s.id === 'all-boss');
  assert.ok(tip(all, /^Enchant your back$/));
});

test('garbage input is reported as bad lines, not a crash', () => {
  const p = new LogParser();
  p.line('hello world');
  p.line('nonsense  SPELL_DAMAGE,x');
  assert.equal(p.badLines, 2);
  assert.equal(p.finish().fights.length, 0);
});
