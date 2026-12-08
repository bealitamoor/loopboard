// Idempotent migration from 7-column STATUS.md (v0.1) to 10-column schema v3 boards + normalized THREAD.jsonl edit fields.
import { writeFileSync } from 'node:fs';
import {
  discover, read, cells, cellText, cleanToken, normalizeField, setFrontmatterKey,
  KIND_META, KNOWN_BOARD_COLS, KEY_RE, threadFile, relTo,
} from './lib.mjs';

const V3_HEAD = ['ID', 'Type', 'Item', 'Priority', 'Stage', 'Status', 'Owner', 'Due', 'Next step', 'Note'];
const joinRow = arr => '| ' + arr.join(' | ') + ' |';

function deriveKey(title, id) {
  const words = String(title || id || 'PRJ').replace(/[^A-Za-z0-9\s]/g, ' ').trim().split(/\s+/).filter(Boolean);
  let key = words.length >= 2 ? words.map(w => w[0]).join('').slice(0, 4) : (words[0] || 'PRJ').slice(0, 3);
  key = key.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!KEY_RE.test(key)) key = (key + 'XX').slice(0, 3).replace(/^[^A-Z]/, 'P');
  return key;
}

function inferType(kind, itemText) {
  const meta = KIND_META[kind];
  const def = meta?.defaultIssueType || 'task';
  const t = String(itemText || '').toLowerCase();
  if (kind === 'app') {
    if (/\b(bug|fix|crash|broken|regression)\b/.test(t)) return 'bug';
    if (/\b(release|deploy|publish|ship)\b/.test(t)) return 'release';
    if (/\b(spike|research|explore)\b/.test(t)) return 'spike';
    if (/\b(chore|refactor|lint|upgrade|deps?)\b/.test(t)) return 'chore';
    if (/\b(add|build|implement|feature|support)\b/.test(t)) return 'feature';
  } else if (kind === 'ops') {
    if (/\b(incident|outage|alert|down)\b/.test(t)) return 'incident';
    if (/\b(security|cve|patch|audit|secret)\b/.test(t)) return 'security';
    if (/\b(automat|cron|ci|pipeline)\b/.test(t)) return 'automation';
  }
  return def;
}

function migrateStatusText(text, stream) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const changes = [];

  if (stream.fm.schema !== '3') {
    setFrontmatterKey(lines, 'schema', '3');
    changes.push('schema: 3');
  }
  if (!stream.fm.key || !KEY_RE.test(stream.fm.key)) {
    const key = deriveKey(stream.fm.title, stream.id);
    setFrontmatterKey(lines, 'key', key);
    changes.push(`key: ${key}`);
  }

  const bStart = lines.findIndex(l => /^##\s+Board\s*$/i.test(l));
  if (bStart >= 0) {
    let secEnd = lines.length;
    for (let i = bStart + 1; i < lines.length; i++) if (/^##\s+/.test(lines[i])) { secEnd = i; break; }
    let h = bStart + 1;
    while (h < secEnd && !lines[h].trim().startsWith('|')) h++;
    if (h < secEnd && h + 1 < secEnd && /^\s*\|?\s*:?-{2,}/.test(lines[h + 1])) {
      let end = h + 2;
      while (end < secEnd && lines[end].trim().startsWith('|')) end++;
      const rawHead = cells(lines[h]);
      const head = rawHead.map(cleanToken);
      const alreadyV3 = head.includes('type') && head.includes('priority') && head.includes('owner') && (head.includes('due') || head.includes('date'));
      if (!alreadyV3) {
        const extraCols = rawHead.map((name, idx) => ({ name, idx })).filter(c => !KNOWN_BOARD_COLS.has(head[c.idx]));
        const col = (...names) => { for (const n of names) { const i = head.indexOf(n); if (i >= 0) return i; } return -1; };
        const nextHead = [...V3_HEAD, ...extraCols.map(c => c.name)];
        const nextSep = nextHead.map(() => '---');
        const nextRows = [];
        for (let i = h + 2; i < end; i++) {
          const r = cells(lines[i]);
          const g = (...ns) => { const ci = col(...ns); return ci >= 0 ? (r[ci] ?? '') : ''; };
          const status = cleanToken(g('status')) || 'todo';
          const dueRaw = g('due', 'date').trim();
          const due = (!dueRaw || dueRaw === '-') ? '—' : dueRaw;
          const item = g('item');
          const out = [
            g('id').replace(/[`*]/g, '').trim(),
            cleanToken(g('type')) || inferType(stream.fm.kind, item),
            item,
            cleanToken(g('priority')) || 'p2',
            cleanToken(g('stage')),
            status,
            cleanToken(g('owner')) || (status === 'waiting' ? 'you' : 'agent'),
            due,
            g('next step', 'next') || '—',
            g('note'),
            ...extraCols.map(c => r[c.idx] ?? ''),
          ];
          nextRows.push(joinRow(out.map(cellText)));
        }
        lines.splice(h, end - h, joinRow(nextHead), joinRow(nextSep), ...nextRows);
        changes.push(`board -> 10 columns (${nextRows.length} rows)`);
      }
    }
  }
  return { text: lines.join(eol), changes };
}

function migrateThreadText(text) {
  if (!text) return { text, count: 0 };
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  let count = 0;
  const out = text.split(/\r?\n/).map(line => {
    if (!line.trim()) return line;
    let e; try { e = JSON.parse(line); } catch { return line; }
    if (e && e.op === 'edit' && e.field) {
      const low = String(e.field).toLowerCase().trim();
      const next = low === 'sprint goal' ? 'sprint_goal' : low === 'sprint size' ? 'sprint_size' : normalizeField(e.field);
      if (next !== e.field) { e.field = next; count++; return JSON.stringify(e); }
    }
    return line;
  });
  return { text: out.join(eol), count };
}

export function migrateWorkspace(cfg, { dryRun = false } = {}) {
  const { streams } = discover(cfg);
  const results = [];
  for (const s of streams) {
    const raw = read(s.file) || '';
    const st = migrateStatusText(raw, s);
    const tf = threadFile(s.dir);
    const rawT = read(tf);
    const th = rawT ? migrateThreadText(rawT) : { text: '', count: 0 };
    if (st.changes.length && !dryRun) writeFileSync(s.file, st.text);
    if (th.count && !dryRun) writeFileSync(tf, th.text);
    if (st.changes.length || th.count) {
      results.push({ id: s.id, file: relTo(cfg, s.file), changes: [...st.changes, ...(th.count ? [`normalized ${th.count} thread edit(s)`] : [])] });
    }
  }
  return { dryRun, migrated: results };
}
