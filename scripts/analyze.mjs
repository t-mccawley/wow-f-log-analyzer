#!/usr/bin/env node
// Command-line version: node scripts/analyze.mjs <WoWCombatLog.txt> [character] [fight name filter]
import { createReadStream } from 'node:fs';
import { parseChunks } from '../js/parser.js';
import { listCharacters } from '../js/analyze.js';
import { buildReport } from '../js/advice.js';

const [file, who = 'Zebraji', filter = ''] = process.argv.slice(2);
if (!file) {
  console.error('Usage: node scripts/analyze.mjs <WoWCombatLog.txt> [character] [fight name filter]');
  process.exit(1);
}
const log = await parseChunks(createReadStream(file, { encoding: 'utf8', highWaterMark: 1 << 20 }));
const characters = listCharacters(log);
const me = characters.find((c) => c.name.toLowerCase() === who.toLowerCase());
if (!me) {
  console.error(`${who} is not in this log. Characters: ${characters.map((c) => `${c.name} (${c.cls})`).join(', ')}`);
  process.exit(1);
}
const report = buildReport(log, me.guid);
for (const s of report.scopes) {
  if (filter && !s.name.toLowerCase().includes(filter.toLowerCase())) continue;
  const label = s.type === 'boss' ? ` (${s.kill ? 'kill' : 'wipe'}, attempt ${s.attempt} of ${s.attempts})` : ` (${s.pulls} fights)`;
  console.log(`\n## ${s.name}${label}`);
  console.log(s.ranking.map((r, i) => `${i + 1}. ${r.name} ${Math.round(r.dps)}${r.same ? '' : ' [other build]'}`).join('  '));
  for (const t of s.tips) console.log(`- [${t.kind}${t.gain ? ` +${Math.round(t.gain)}` : ''}] ${t.title}: ${t.text}`);
}
