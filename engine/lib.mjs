// Shared by build (reads), thread (writes), server and guard: discovery, frontmatter, table cells, the vocabulary.
// Nothing here knows about any particular workspace; everything comes from the config object.
import { readFileSync, readdirSync, statSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ENGINE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.join(ENGINE, '..');
export const BIN = path.join(REPO, 'bin', 'loopboard.mjs');

export class HubError extends Error {
  constructor(msg, code = 'VALIDATION_ERROR') { super(msg); this.code = code; }
}
export const die = (msg, code) => { throw new HubError(msg, code); };

export const BUILTIN_KINDS = {
  app: ['plan', 'build', 'test', 'review', 'merged', 'released'],
  pipeline: ['idea', 'script', 'assets', 'voice', 'render', 'ready', 'published'],
  campaign: ['plan', 'draft', 'review', 'published', 'indexed', 'promoted'],
  research: ['open', 'researching', 'answered', 'decided'],
  design: ['brief', 'explore', 'wireframe', 'visual', 'review', 'handoff', 'shipped'],
  social: ['idea', 'draft', 'visual', 'scheduled', 'posted', 'measured'],
  plan: ['backlog', 'this-week', 'today', 'done'],
  ops: ['triage', 'planned', 'running', 'verified', 'done'],
};
export const KIND_META = {
  app: { label: 'App / Software', issueTypes: ['feature', 'bug', 'task', 'chore', 'spike', 'release'], defaultIssueType: 'task', views: ['sprint', 'backlog', 'timeline', 'activity', 'discussion', 'notes', 'pages', 'rules'] },
  pipeline: { label: 'Pipeline / Media', issueTypes: ['short', 'longform', 'reel', 'series', 'asset', 'experiment', 'task'], defaultIssueType: 'task', views: ['sprint', 'backlog', 'calendar', 'timeline', 'activity', 'discussion', 'notes', 'pages', 'rules'] },
  campaign: { label: 'Campaign / SEO', issueTypes: ['article', 'post', 'review', 'distribution', 'experiment', 'task'], defaultIssueType: 'task', views: ['sprint', 'backlog', 'calendar', 'timeline', 'activity', 'discussion', 'notes', 'pages', 'rules'] },
  research: { label: 'Research', issueTypes: ['question', 'validation', 'analysis', 'decision', 'risk', 'task'], defaultIssueType: 'question', views: ['sprint', 'backlog', 'timeline', 'activity', 'discussion', 'notes', 'pages', 'rules'] },
  design: { label: 'Design', issueTypes: ['brief', 'component', 'screen', 'prototype', 'audit', 'asset', 'task'], defaultIssueType: 'task', views: ['sprint', 'backlog', 'timeline', 'activity', 'discussion', 'notes', 'pages', 'rules'] },
  social: { label: 'Social', issueTypes: ['post', 'thread', 'visual', 'campaign', 'recap', 'task'], defaultIssueType: 'post', views: ['sprint', 'backlog', 'calendar', 'timeline', 'activity', 'discussion', 'notes', 'pages', 'rules'] },
  plan: { label: 'Planner', issueTypes: ['task', 'goal', 'habit', 'review', 'errand'], defaultIssueType: 'task', views: ['sprint', 'backlog', 'calendar', 'timeline', 'activity', 'discussion', 'notes', 'pages', 'rules'] },
  ops: { label: 'Operations', issueTypes: ['incident', 'infra', 'automation', 'maintenance', 'security', 'task'], defaultIssueType: 'task', views: ['sprint', 'backlog', 'timeline', 'activity', 'discussion', 'notes', 'pages', 'rules'] },
};
export const STATUSES = ['todo', 'doing', 'waiting', 'blocked', 'done'];
export const PRIORITIES = ['p0', 'p1', 'p2', 'p3'];
export const OWNERS = ['you', 'agent', 'both'];
export const KEY_RE = /^[A-Z][A-Z0-9]{1,5}$/;
export const HEALTH = ['green', 'amber', 'red', 'paused'];
export const REQUIRED = ['title', 'kind', 'health', 'phase', 'updated', 'summary'];
export const SECTIONS = ['Waiting on you', 'Now', 'Next', 'Board', 'Done recently', 'Links'];
export const BOARD_COLS = ['id', 'item', 'stage', 'status', 'next step', 'date', 'note'];
export const BOARD_COLS_V3 = ['id', 'type', 'item', 'priority', 'stage', 'status', 'owner', 'due', 'next step', 'note'];
export const KNOWN_BOARD_COLS = new Set([...BOARD_COLS, ...BOARD_COLS_V3, 'next']);
export const ITEM_KEYS = ['folder', 'play', 'kit', 'doc', 'url', 'cmd', 'copy', 'start', 'labels', 'epic', 'depends', 'points', 'ask', 'rec', 'mins'];
export const RAW_ITEM_KEYS = new Set(['ask', 'rec']);
// comment kinds; the first three stay "open" until someone resolves them
export const COMMENT_KINDS = { todo: 'Instruction for agent', blocker: 'Blocker', question: 'Question', answer: 'Answer', decision: 'Decision', note: 'Note' };
export const OPEN_KINDS = ['todo', 'blocker', 'question'];
export const ENUM_FM_KEYS = new Set(['schema', 'key', 'area', 'kind', 'health', 'updated', 'now', 'rules', 'sprint', 'sprint_start', 'sprint_end', 'sprint_size', 'sprint_items']);
export const FIELD_ALIASES = {
  id: 'id', type: 'type', item: 'item', title: 'item',
  priority: 'priority', prio: 'priority', stage: 'stage', status: 'status',
  owner: 'owner', assignee: 'owner', due: 'due', date: 'due',
  next: 'next', 'next step': 'next', next_step: 'next', note: 'note', notes: 'note',
};

export const stagesOf = cfg => ({ ...BUILTIN_KINDS, ...(cfg?.kinds || {}) });
export const cleanToken = s => String(s ?? '').replace(/[`*]/g, '').trim().toLowerCase();
export const normalizeField = f => { const k = cleanToken(f); return FIELD_ALIASES[k] || k; };
export function isIsoDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))) return false;
  const [y, m, d] = String(s).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
export function daysSince(d) {
  if (!isIsoDate(d)) return null;
  const [ty, tm, td] = todayStr().split('-').map(Number);
  const [y, m, day] = d.split('-').map(Number);
  return Math.floor((Date.UTC(ty, tm - 1, td) - Date.UTC(y, m - 1, day)) / 864e5);
}

export const read = f => { try { return readFileSync(f, 'utf8'); } catch { return null; } };
export const stat = p => { try { return statSync(p); } catch { return null; } };
export const ls = d => { try { return readdirSync(d).filter(n => !n.startsWith('.')); } catch { return []; } };
export const slug = s => String(s).toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-');
export const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
export const nowIso = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');

// path containment; case-insensitive on Windows
const fold = p => (process.platform === 'win32' ? p.toLowerCase() : p);
export const isInside = (roots, p) => !!p && roots.some(r => { const a = fold(p), b = fold(r); return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep); });
export function relTo(cfg, abs) {
  for (const r of cfg.roots) if (isInside([r], abs)) return path.relative(r, abs) || '.';
  return abs;
}

export function findStatus(cfg, dir, depth = 0, acc = []) {
  const skip = new Set(cfg.skip);
  if (dir === undefined) { for (const r of cfg.roots) findStatus(cfg, r, 0, acc); return [...new Set(acc)].sort(); }
  for (const n of ls(dir)) {
    if (skip.has(n)) continue;
    const p = path.join(dir, n), st = stat(p);
    if (!st) continue;
    if (st.isDirectory() && depth < 4) findStatus(cfg, p, depth + 1, acc);
    else if (st.isFile() && n === 'STATUS.md') acc.push(p);
  }
  return acc;
}

export function frontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return null;
  const fm = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    let val = kv[2].trim();
    const qm = val.match(/^"([^"]*)"(?:\s+#.*)?$/) || val.match(/^'([^']*)'(?:\s+#.*)?$/);
    if (qm) val = qm[1];
    else if (ENUM_FM_KEYS.has(key)) val = val.replace(/\s+#\s.*$/, '').trim();
    fm[key] = val;
  }
  return { fm, body: text.slice(m[0].length) };
}

// Every hub workstream: { id, file, dir, fm, body }. A STATUS.md without `title` and `kind` frontmatter is ignored.
// mode: "single" reads only roots[0]/STATUS.md, "multi" scans every root, "auto" picks single when roots[0]/STATUS.md
// is the only hub file. Returns { mode, streams } with the resolved mode.
export function discover(cfg) {
  const rootFile = path.join(cfg.roots[0], 'STATUS.md');
  const files = cfg.mode === 'single' ? (stat(rootFile)?.isFile() ? [rootFile] : []) : findStatus(cfg);
  const out = [], used = new Set(['skills']); // `skills` is the catalog's own page (#skills)
  for (const file of files) {
    const p = frontmatter(read(file) || '');
    if (!p || !p.fm.title || !p.fm.kind) continue;
    let id = slug(p.fm.title) || slug(path.basename(path.dirname(file))) || 'project';
    while (used.has(id)) id += '-2';
    used.add(id);
    out.push({ id, file, dir: path.dirname(file), fm: p.fm, body: p.body });
  }
  let mode = cfg.mode;
  if (mode === 'auto') mode = out.length === 1 && out[0].file === rootFile ? 'single' : 'multi';
  return { mode, streams: out };
}
export const streams = cfg => discover(cfg).streams;

export const cells = line => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'));
export const cellText = s => String(s ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();

// THREAD.jsonl next to STATUS.md: append-only events, folded into comments per item
export const threadFile = dir => path.join(dir, 'THREAD.jsonl');
export function readThreadEvents(dir) {
  const text = read(threadFile(dir)) || '';
  const events = [], badLines = [];
  const rawLines = text.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i].trim();
    if (!line) continue;
    try {
      const e = JSON.parse(line);
      if (e && e.op === 'edit' && e.field) e.canonicalField = normalizeField(e.field);
      events.push(e);
    } catch { badLines.push(i + 1); }
  }
  return { events, badLines };
}
export function foldThread(events) {
  const byId = new Map(), edits = [];
  for (const e of events) {
    if (e.op === 'add') byId.set(e.cid, { ...e, state: OPEN_KINDS.includes(e.kind) && !e.re ? 'open' : 'info', replies: [], resolved: null });
    else if (e.op === 'resolve' && byId.has(e.cid)) Object.assign(byId.get(e.cid), { state: 'done', resolved: { at: e.at, by: e.by, note: e.note || '' } });
    else if (e.op === 'reopen' && byId.has(e.cid)) Object.assign(byId.get(e.cid), { state: 'open', resolved: null });
    else if (e.op === 'edit') edits.push(e);
  }
  const all = [...byId.values()];
  for (const c of all) if (c.re && byId.has(c.re)) byId.get(c.re).replies.push(c);
  const roots = all.filter(c => !c.re || !byId.has(c.re));
  const perItem = {};
  for (const c of roots) (perItem[c.item] ||= []).push(c);
  for (const e of edits) (perItem[e.item] ||= []).push({ ...e, field: e.canonicalField || e.field, kind: 'edit', state: 'info', replies: [] });
  for (const k in perItem) perItem[k].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return perItem;
}
export const readThread = dir => foldThread(readThreadEvents(dir).events);
export const openComments = thread => Object.entries(thread).flatMap(([id, list]) => list.filter(c => c.state === 'open').map(c => ({ id, c })));

// Frontmatter line mutators (preserve line array in place; empty value removes key)
export function setFrontmatterKey(lines, key, value) {
  if (lines[0]?.trim() !== '---') return false;
  let end = -1;
  for (let i = 1; i < lines.length; i++) if (lines[i].trim() === '---') { end = i; break; }
  if (end < 0) return false;
  const re = new RegExp(`^${key}\\s*:`, 'i');
  const idx = lines.slice(1, end).findIndex(l => re.test(l));
  const empty = value === undefined || value === null || String(value) === '';
  if (empty) {
    if (idx >= 0) lines.splice(idx + 1, 1);
    return true;
  }
  const line = `${key}: ${String(value).replace(/\r?\n/g, ' ').trim()}`;
  if (idx >= 0) lines[idx + 1] = line;
  else lines.splice(end, 0, line);
  return true;
}
export const touchUpdated = (lines, dateStr = todayStr()) => setFrontmatterKey(lines, 'updated', dateStr);

// Programmatic ## Items block editor (upsert or remove ### <ID> block, preserving prose & other blocks)
const SCALAR_ITEM_KEYS = ['start', 'labels', 'epic', 'depends', 'points', 'ask', 'rec', 'mins', 'folder', 'play', 'kit'];
const LIST_ITEM_KEYS = ['doc', 'url', 'cmd', 'copy'];
function findItemsBounds(lines) {
  const start = lines.findIndex(l => /^##\s+Items\s*$/i.test(l));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (/^##\s+/.test(lines[i])) { end = i; break; }
  return { start, end };
}
function findSubBlock(lines, start, end, id) {
  const hdrs = [];
  for (let i = start + 1; i < end; i++) {
    const m = lines[i].match(/^###\s+(.+?)\s*$/);
    if (m) hdrs.push({ i, id: m[1].split(/\s+[·—–-]\s+/)[0].replace(/[`*]/g, '').trim(), header: lines[i] });
  }
  const k = hdrs.findIndex(h => h.id === id);
  if (k < 0) return null;
  const from = hdrs[k].i, to = k + 1 < hdrs.length ? hdrs[k + 1].i : end;
  return { from, to, header: hdrs[k].header };
}
export function upsertItemBlock(rawText, id, patch = {}) {
  const eol = rawText.includes('\r\n') ? '\r\n' : '\n';
  const lines = rawText.split(/\r?\n/);
  const existingBounds = findItemsBounds(lines);
  const existingBlk = existingBounds ? findSubBlock(lines, existingBounds.start, existingBounds.end, id) : null;
  const kvMap = new Map();
  const listMap = new Map(LIST_ITEM_KEYS.map(k => [k, []]));
  const noteLines = [];
  if (existingBlk) {
    for (const l of lines.slice(existingBlk.from + 1, existingBlk.to)) {
      const m = l.match(/^\s*[-*]\s+([a-z]+)\s*:\s*(.*)$/);
      if (m && SCALAR_ITEM_KEYS.includes(m[1])) kvMap.set(m[1], m[2].trim());
      else if (m && LIST_ITEM_KEYS.includes(m[1])) listMap.get(m[1]).push(m[2].trim());
      else noteLines.push(l);
    }
  }
  const oneLine = s => String(s).replace(/\r?\n/g, ' ').trim();
  for (const k of SCALAR_ITEM_KEYS) {
    if (!(k in patch)) continue;
    const v = patch[k];
    if (v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length)) kvMap.delete(k);
    else kvMap.set(k, Array.isArray(v) ? v.map(oneLine).filter(Boolean).join(', ') : oneLine(v));
  }
  for (const k of LIST_ITEM_KEYS) {
    if (!(k in patch)) continue;
    const arr = Array.isArray(patch[k]) ? patch[k] : (patch[k] ? [patch[k]] : []);
    listMap.set(k, arr.map(oneLine).filter(Boolean));
  }
  let notesText = noteLines.join('\n').trim();
  if ('notes' in patch) notesText = String(patch.notes ?? '').trim();

  const body = [];
  for (const k of SCALAR_ITEM_KEYS) if (kvMap.has(k)) body.push(`- ${k}: ${kvMap.get(k)}`);
  for (const k of LIST_ITEM_KEYS) for (const v of listMap.get(k)) body.push(`- ${k}: ${v}`);
  if (notesText) body.push(...notesText.split(/\r?\n/));

  if (!body.length) {
    if (!existingBlk) return rawText;
    lines.splice(existingBlk.from, existingBlk.to - existingBlk.from);
    return lines.join(eol);
  }
  let bounds = existingBounds;
  if (!bounds) {
    const ins = lines.findIndex(l => /^##\s+Done recently\s*$/i.test(l));
    const at = ins >= 0 ? ins : lines.length;
    lines.splice(at, 0, '## Items', '');
    bounds = findItemsBounds(lines);
  }
  const blk = findSubBlock(lines, bounds.start, bounds.end, id);
  const header = blk ? blk.header : (patch._title ? `### ${id} - ${oneLine(patch._title)}` : `### ${id}`);
  const nextBlock = [header, ...body, ''];
  if (blk) lines.splice(blk.from, blk.to - blk.from, ...nextBlock);
  else {
    let at = bounds.end;
    while (at > bounds.start + 1 && lines[at - 1].trim() === '') at--;
    lines.splice(at, 0, ...(at > bounds.start + 1 ? [''] : []), ...nextBlock);
  }
  return lines.join(eol);
}
export function removeItemBlock(rawText, id) {
  const eol = rawText.includes('\r\n') ? '\r\n' : '\n';
  const lines = rawText.split(/\r?\n/);
  const bounds = findItemsBounds(lines);
  if (!bounds) return rawText;
  const blk = findSubBlock(lines, bounds.start, bounds.end, id);
  if (!blk) return rawText;
  lines.splice(blk.from, blk.to - blk.from);
  return lines.join(eol);
}

// Reverse-chronological activity feed across streams
export function collectActivity(streamList, filters = {}) {
  const out = [];
  const q = filters.q ? String(filters.q).toLowerCase() : '';
  const limit = Math.max(1, Math.min(500, Number(filters.limit) || 200));
  for (const s of streamList) {
    if (filters.streamId && s.id !== filters.streamId) continue;
    const { events } = readThreadEvents(s.dir || s.dirAbs);
    for (const e of events) {
      if (filters.itemId && e.item !== filters.itemId) continue;
      if (filters.by && e.by !== filters.by) continue;
      if (filters.op && e.op !== filters.op) continue;
      const entry = {
        stream: s.id, streamTitle: s.title || s.fm?.title || s.id,
        op: e.op, at: e.at, by: e.by || '', item: e.item || '',
        cid: e.cid || '', kind: e.kind || '', text: e.text || e.note || '',
        field: e.canonicalField || e.field || '', from: e.from ?? '', to: e.to ?? '',
      };
      if (q) {
        const hay = `${entry.stream} ${entry.streamTitle} ${entry.item} ${entry.field} ${entry.from} ${entry.to} ${entry.text} ${entry.by}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      out.push(entry);
    }
  }
  out.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  return out.slice(0, limit);
}

// The per-machine write secret. Lives in the data dir (never in the repo or the workspace); the server puts it into
// the page it serves, so the static page file carries no secret.
export const tokenFile = cfg => path.join(cfg.dataDir, 'hub.token');
export function token(cfg) {
  const f = tokenFile(cfg);
  if (!existsSync(f)) { mkdirSync(cfg.dataDir, { recursive: true }); writeFileSync(f, randomBytes(18).toString('hex'), { mode: 0o600 }); }
  return (read(f) || '').trim();
}
