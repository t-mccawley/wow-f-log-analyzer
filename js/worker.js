import { parseChunks } from './parser.js';
import { listCharacters } from './analyze.js';
import { buildReport } from './advice.js';

let log = null;

async function* readText(file) {
  const reader = file.stream().getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    yield decoder.decode(value, { stream: true });
  }
  yield decoder.decode();
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'open') {
      let last = 0;
      const parsed = await parseChunks(readText(data.file), (read) => {
        const now = performance.now();
        if (now - last > 80) { last = now; self.postMessage({ type: 'progress', value: read / data.file.size }); }
      });
      const characters = listCharacters(parsed);
      if (!parsed.fights.length || !characters.length) {
        const why = parsed.lines === 0 || parsed.badLines > parsed.lines / 2
          ? "This doesn't look like a WoW combat log. Choose the WoWCombatLog file from the game's Logs folder."
          : 'No raid or group fights were found in this log.';
        self.postMessage({ type: 'error', message: why });
        return;
      }
      log = parsed;
      self.postMessage({ type: 'opened', characters, advanced: parsed.advanced, name: data.file.name });
    } else if (data.type === 'report') {
      self.postMessage({ type: 'report', report: buildReport(log, data.guid) });
    }
  } catch (err) {
    console.error(err);
    self.postMessage({ type: 'error', message: `Something went wrong while reading the log: ${err.message}` });
  }
};
