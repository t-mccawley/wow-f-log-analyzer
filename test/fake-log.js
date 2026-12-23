// Builds a small, made-up combat log. Real logs contain other players' names, so none are checked in.
const P = { Me: 'Player-1-00000001', Rival: 'Player-1-00000002', Brawler: 'Player-1-00000003', Knight: 'Player-1-00000004' };
const BOSS = 'Creature-0-1-1-1-100-0000000001';
const ADD = 'Creature-0-1-1-1-200-0000000002';
const NAMES = { [BOSS]: 'Test Boss, the Large', [ADD]: 'Test Add' };

const stamp = (s) => {
  const ms = Math.round(s * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `1/2/2026 20:${p(Math.floor(ms / 60000))}:${p(Math.floor(ms / 1000) % 60)}.${p(ms % 1000, 3)}-8`;
};
const adv = (guid, mana = 50) => `${guid},0000000000000000,100,100,0,0,0,0,0,0,0,${mana},100,0,1.0,2.0,0,1.0,60`;

export class FakeLog {
  constructor() { this.events = []; }
  add(t, body) { this.events.push([t, body]); return this; }
  who(g) { return `${g},"${NAMES[g] || `${Object.keys(P).find((k) => P[k] === g)}-Realm-US`}",${g.startsWith('Player') ? '0x514' : '0xa48'},0x0`; }
  info(t, player, spec, gear = '') {
    return this.add(t, `COMBATANT_INFO,${P[player]},0,10,20,30,40,50,0,0,0,5,5,5,0,0,0,0,0,0,0,0,0,0,100,${spec},[(1,2,3)],(0,0,0,0),[${gear}],[${P[player]},999,1],1,0,0,0`);
  }
  start(t) { return this.add(t, 'ENCOUNTER_START,1,"Test Boss, the Large",1,20,1'); }
  end(t, kill = 1) { return this.add(t, `ENCOUNTER_END,1,"Test Boss, the Large",1,20,${kill},1`); }
  cast(t, player, id, name, dst = BOSS, mana = 50) {
    return this.add(t, `SPELL_CAST_SUCCESS,${this.who(P[player])},${this.who(dst)},${id},"${name}",0x1,${adv(P[player], mana)}`);
  }
  hit(t, player, id, name, amount, { dst = BOSS, over = -1, crit = 'nil', ev = 'SPELL_DAMAGE' } = {}) {
    return this.add(t, `${ev},${this.who(P[player])},${this.who(dst)},${id},"${name}",0x1,${adv(dst)},${amount},${amount},${over},1,0,0,0,${crit},nil,nil,ST`);
  }
  aura(t, what, player, id, name, dst = BOSS, type = 'DEBUFF') {
    return this.add(t, `SPELL_AURA_${what},${this.who(P[player])},${this.who(dst)},${id},"${name}",0x1,${type}`);
  }
  hurt(t, player, name, amount) {
    return this.add(t, `SPELL_DAMAGE,${this.who(BOSS)},${this.who(P[player])},50,"${name}",0x1,${adv(P[player])},${amount},${amount},-1,1,0,0,0,nil,nil,nil,ST`);
  }
  died(t, player, feign = 0) { return this.add(t, `UNIT_DIED,0000000000000000,nil,0x0,0x0,${this.who(P[player])},${feign}`); }
  /** Serpent-Sting-like DoT: cast, debuff, 5 ticks of 100 over 15s. */
  sting(t, player, dst = BOSS) {
    this.cast(t, player, 13, 'Serpent Sting', dst).aura(t, 'APPLIED', player, 13, 'Serpent Sting', dst);
    for (let i = 1; i <= 5; i++) this.hit(t + i * 3 - 0.01, player, 13, 'Serpent Sting', 100, { dst, ev: 'SPELL_PERIODIC_DAMAGE' });
    return this.aura(t + 15, 'REMOVED', player, 13, 'Serpent Sting', dst);
  }
  toString() {
    const lines = this.events.map((e, i) => [...e, i]).sort((a, b) => a[0] - b[0] || a[2] - b[2]);
    return `${lines.map(([t, b]) => `${stamp(t)}  ${b}`).join('\r\n')}\r\n`;
  }
}
export { P, BOSS, ADD };

/** Two ranged hunters and a melee hunter on one 120 s boss. The rival stings twice as many targets. */
export function hunterFight() {
  const l = new FakeLog();
  l.start(0);
  const gear = (cloak) => Array.from({ length: 19 }, (_, i) => `(${i + 1},60,(${i === 14 ? cloak : 7},0,0),(),())`).join(',');
  l.info(0, 'Me', 1485, gear(0)).info(0, 'Rival', 1485, gear(7)).info(0, 'Brawler', 1485, gear(7)).info(0, 'Knight', 1486);
  for (let t = 1; t < 119; t += 3) {
    for (const p of ['Me', 'Rival']) l.cast(t, p, 75, 'Auto Shot').hit(t + 0.5, p, 75, 'Auto Shot', 300);
    l.cast(t, 'Brawler', 14, 'Raptor Strike').hit(t, 'Brawler', 14, 'Raptor Strike', 200);
    l.hit(t, 'Knight', 90, 'Judgement', 50);
  }
  for (let t = 2; t < 104; t += 16) {
    l.sting(t, 'Me').sting(t, 'Rival').sting(t + 1.5, 'Rival', ADD);
  }
  return l;
}
