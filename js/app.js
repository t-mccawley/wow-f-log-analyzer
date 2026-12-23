const $ = (id) => document.getElementById(id);
const DEFAULT_CHARACTER = 'Zebraji';

/** Tiny element builder. Text always goes in as text, never as HTML. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

const n0 = (x) => Math.round(x).toLocaleString('en-US');
const n1 = (x) => x.toFixed(1);
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
const link = (kind, id, text) => el('a', { href: `https://www.wowhead.com/forever/${kind}=${id}`, target: '_blank', rel: 'noopener' }, text);

const store = {
  get() { try { return localStorage.getItem('character') || DEFAULT_CHARACTER; } catch { return DEFAULT_CHARACTER; } },
  set(v) { try { localStorage.setItem('character', v); } catch { /* private mode */ } },
};

let worker = null;
let report = null;
let scopeId = null;
let notice = '';

$('wanted').value = store.get();
$('wanted').addEventListener('change', () => store.set($('wanted').value.trim() || DEFAULT_CHARACTER));
$('who').addEventListener('submit', (e) => { e.preventDefault(); $('file').click(); });

// --- opening a log ---------------------------------------------------------

function open(file) {
  if (!file) return;
  worker?.terminate();
  worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = onMessage;
  worker.onerror = () => fail('The analyzer could not start. Reload the page and try again.');
  $('start').hidden = false;
  $('report').hidden = true;
  $('controls').hidden = true;
  $('error').hidden = true;
  $('progress').hidden = false;
  showProgress(0);
  worker.postMessage({ type: 'open', file });
}

function showProgress(v) {
  $('progress').querySelector('progress').value = v;
  $('progress-text').textContent = v < 1 ? `Reading the log, ${Math.round(v * 100)}%` : 'Comparing players';
}

function fail(message) {
  $('progress').hidden = true;
  $('start').hidden = false;
  $('report').hidden = true;
  $('controls').hidden = true;
  $('error').textContent = message;
  $('error').hidden = false;
}

function onMessage({ data }) {
  if (data.type === 'progress') showProgress(data.value);
  else if (data.type === 'error') fail(data.message);
  else if (data.type === 'opened') {
    showProgress(1);
    const wanted = $('wanted').value.trim().split('-')[0].toLowerCase();
    const found = data.characters.find((c) => c.name.toLowerCase() === wanted);
    const pick = found || data.characters.find((c) => c.cls === 'Hunter') || data.characters[0];
    notice = found ? '' : `${$('wanted').value.trim()} isn't in this log, so this shows ${pick.name}. Pick another character at the top.`;
    if (!data.advanced) notice += ' Advanced Combat Logging was off, so mana and gear are missing.';
    fillCharacters(data.characters, pick.guid);
    scopeId = null;
    worker.postMessage({ type: 'report', guid: pick.guid });
  } else if (data.type === 'report') {
    report = data.report;
    if (!report.scopes.some((s) => s.id === scopeId)) scopeId = report.scopes[0].id;
    $('progress').hidden = true;
    $('start').hidden = true;
    $('report').hidden = false;
    $('controls').hidden = false;
    renderNav();
    renderScope();
  }
}

function fillCharacters(characters, selected) {
  const groups = Map.groupBy ? Map.groupBy(characters, (c) => c.cls) : characters.reduce((m, c) => m.set(c.cls, [...(m.get(c.cls) || []), c]), new Map());
  $('character').replaceChildren(...[...groups].map(([cls, list]) => el('optgroup', { label: cls },
    list.map((c) => el('option', { value: c.guid, selected: c.guid === selected }, c.name)))));
}

$('character').addEventListener('change', (e) => {
  const name = e.target.selectedOptions[0].textContent;
  store.set(name);
  $('wanted').value = name;
  notice = '';
  worker.postMessage({ type: 'report', guid: e.target.value });
});
$('file').addEventListener('change', (e) => { open(e.target.files[0]); e.target.value = ''; });
for (const type of ['dragover', 'drop', 'dragleave']) {
  document.addEventListener(type, (e) => {
    e.preventDefault();
    $('drop').classList.toggle('over', type === 'dragover');
    if (type === 'drop') open(e.dataTransfer.files[0]);
  });
}

// --- navigation ------------------------------------------------------------

function scopeLabel(s) {
  if (s.type !== 'boss' || s.attempts === 1) return s.name;
  return `${s.name}, pull\u00a0${s.attempt}`;
}

function place(s) {
  if (s.absent) return 'not there';
  const i = s.ranking.findIndex((r) => r.you);
  return `${i + 1} of ${s.ranking.length}`;
}

function select(id) {
  scopeId = id;
  renderNav();
  renderScope();
  window.scrollTo(0, 0);
}

function renderNav() {
  const groups = [['Overall', 'all'], ['Bosses', 'boss'], ['Trash', 'trash']]
    .map(([title, type]) => [title, report.scopes.filter((s) => s.type === type)]).filter(([, l]) => l.length);
  $('nav').replaceChildren(...groups.map(([title, list]) => el('section', {},
    el('h2', {}, title),
    el('ul', {}, list.map((s) => el('li', {}, el('button', {
      type: 'button', 'aria-current': s.id === scopeId && 'true', onclick: () => select(s.id),
    },
    el('span', {}, scopeLabel(s), s.type === 'boss' && !s.kill && el('small', {}, 'wipe')),
    el('span', { class: 'place' }, place(s)))))))));
  $('scope').replaceChildren(...groups.map(([title, list]) => el('optgroup', { label: title },
    list.map((s) => el('option', { value: s.id, selected: s.id === scopeId }, `${scopeLabel(s)}${s.type === 'boss' && !s.kill ? ' (wipe)' : ''}`)))));
}
$('scope').addEventListener('change', (e) => select(e.target.value));

// --- one fight -------------------------------------------------------------

function verdict(s) {
  const you = s.ranking.find((r) => r.you);
  const others = s.ranking.filter((r) => !r.you);
  if (!others.length) return `No other ${report.cls.toLowerCase()} was active here, so there is nobody to compare with.`;
  const top = others[0];
  const gap = Math.abs(top.dps - you.dps);
  if (you.dps >= top.dps) return `You beat ${top.name} by ${n0(gap)} ${report.unit}.`;
  return `${top.name} beat you by ${n0(gap)} ${report.unit} (${Math.round((gap / you.dps) * 100)}%).`;
}

function describe(s) {
  const length = clock(s.seconds);
  if (s.type === 'boss') return `${s.kill ? 'Kill' : 'Wipe'} after ${length}`;
  if (s.type === 'all') return `${s.pulls} fights, ${length} in combat`;
  return `${s.pulls} ${s.pulls === 1 ? 'pull' : 'pulls'} where this was a main target, ${length} in combat`;
}

function renderScope() {
  const s = report.scopes.find((x) => x.id === scopeId);
  const parts = [
    notice && el('p', { class: 'notice' }, notice),
    el('h2', {}, scopeLabel(s)),
    el('p', { class: 'quiet' }, describe(s)),
  ];
  if (s.absent) {
    parts.push(el('p', { class: 'verdict' }, `${report.name} did nothing in ${s.pulls === 1 ? 'this pull' : 'these pulls'}, so there is nothing to compare.`));
  } else {
    parts.push(
      el('p', { class: 'verdict' }, verdict(s)),
      s.missed > 0 && el('p', { class: 'quiet' }, `Left out ${s.missed} ${s.missed === 1 ? 'fight' : 'fights'} where ${report.name} did nothing.`),
      ranking(s), suggestions(s), strengths(s), abilityTable(s), targetTable(s),
      s.type === 'all' && report.gear && gearTable(report.gear),
    );
  }
  $('view').replaceChildren(...parts.filter(Boolean));
}

function ranking(s) {
  const max = Math.max(...s.ranking.map((r) => r.dps), 1);
  return el('ol', { class: 'ranking' }, s.ranking.map((r) => el('li', { class: r.you && 'you' },
    el('span', { class: 'name' }, r.name, !r.same && el('small', {}, 'different build')),
    el('span', { class: 'track', 'aria-hidden': 'true' }, el('span', { class: 'bar', style: `width:${(r.dps / max) * 100}%` })),
    el('span', { class: 'value' }, `${n0(r.dps)} ${report.unit}`),
    el('span', { class: 'extra' }, r.deaths ? `died${r.deaths > 1 ? ` ${r.deaths} times` : ''}` : ''))));
}

function tipCard(t) {
  return el('li', { class: 'tip' },
    el('div', { class: 'tip-head' },
      el('h4', {}, t.title),
      t.gain ? el('span', { class: 'gain', title: 'Estimated' }, `${t.kind === 'do' ? '+' : ''}${n0(t.gain)} ${t.unit}`) : ''),
    el('p', {}, t.text, t.item && [' ', link('item', t.item.id, `See ${t.item.name}`)]),
    t.rows.length > 0 && el('table', { class: 'compare' },
      el('thead', {}, el('tr', {}, el('td'), el('th', { scope: 'col' }, 'You'), el('th', { scope: 'col' }, t.peer))),
      el('tbody', {}, t.rows.map(([label, a, b]) => el('tr', {}, el('th', { scope: 'row' }, label), el('td', {}, a), el('td', {}, b))))));
}

function suggestions(s) {
  const out = el('section', {}, el('h3', {}, 'What to do differently'));
  if (s.noSameBuild) out.append(el('p', {}, `Nobody else here plays ${report.name}'s build, so only a few things can be compared.`));
  const main = s.tips.filter((t) => t.kind === 'do');
  if (main.length) {
    out.append(
      main.some((t) => t.gain) && el('p', { class: 'quiet' }, `Best first. The ${report.unit} figures are estimates for each change on its own, so they don't add up.`) || '',
      el('ul', { class: 'tips' }, main.map(tipCard)),
    );
  } else if (s.ranking.length > 1) out.append(el('p', {}, 'Nothing stood out. Nobody comparable is doing something clearly better here.'));
  for (const [kind, title] of [['prep', 'Before the pull'], ['note', 'Also worth knowing']]) {
    const list = s.tips.filter((t) => t.kind === kind);
    if (list.length) out.append(el('h3', {}, title), el('ul', { class: 'tips' }, list.map(tipCard)));
  }
  return out;
}

function strengths(s) {
  if (!s.strengths.length) return null;
  return el('section', {}, el('h3', {}, 'What you already do better'),
    el('p', {}, `${s.strengths.map((x) => `${x.name} (${x.ahead} ${report.unit} ahead)`).join(', ')}. Don't give this up to make room for something else.`));
}

function grid(title, note, head, rows) {
  return el('section', {}, el('h3', {}, title), note && el('p', { class: 'quiet' }, note),
    el('div', { class: 'scroll', tabindex: '0', role: 'region', 'aria-label': title }, el('table', { class: 'grid' },
      el('thead', {}, el('tr', {}, head)), el('tbody', {}, rows))));
}

const playerHead = (first, people) => [el('th', { scope: 'col' }, first), ...people.map((p) => el('th', { scope: 'col', class: p.you && 'you' }, p.name))];

function abilityTable(s) {
  return grid('Abilities', `${report.unit} from each ability, with casts per minute alive underneath.`, playerHead('Ability', s.ranking),
    s.abilities.slice(0, 20).map((r) => el('tr', {}, el('th', { scope: 'row' }, r.name),
      r.cells.map((c, i) => el('td', { class: s.ranking[i].you && 'you' }, c && c.dps >= 0.5 ? n0(c.dps) : '–', c?.cpm >= 0.05 ? el('small', {}, `${n1(c.cpm)}/min`) : '')))));
}

function targetTable(s) {
  if (report.unit !== 'DPS' || s.targets.length < 2) return null;
  return grid('Targets', 'DPS on each target.', playerHead('Target', s.ranking),
    s.targets.slice(0, 12).map((r) => el('tr', {}, el('th', { scope: 'row' }, r.name),
      r.cells.map((c, i) => el('td', { class: s.ranking[i].you && 'you' }, c && c.dps >= 0.5 ? n0(c.dps) : '–')))));
}

function gearTable(g) {
  const avg = el('tr', {}, el('th', { scope: 'row' }, 'Average item level'), g.ilvl.map((v, i) => el('td', { class: g.people[i].you && 'you' }, n1(v))));
  const stat = ['agility', 'strength', 'stamina', 'intellect', 'spirit'].map((k) => el('tr', {},
    el('th', { scope: 'row' }, k[0].toUpperCase() + k.slice(1)), g.stats.map((v, i) => el('td', { class: g.people[i].you && 'you' }, n0(v[k])))));
  return grid('Gear', 'What each player wore on the last boss pull. The log has item numbers but not names, so each one links to Wowhead.', playerHead('Slot', g.people), [
    avg, ...stat,
    ...g.slots.map((r) => el('tr', {}, el('th', { scope: 'row' }, r.slot), r.cells.map((c, i) => el('td', { class: g.people[i].you && 'you' },
      c ? [link('item', c.id, `#${c.id}`), el('small', {}, `level ${c.ilvl}${c.noEnchant ? ', no enchant' : ''}`)] : '–')))),
  ]);
}
