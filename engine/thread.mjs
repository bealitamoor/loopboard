// Threads + row edits: the ONE way to write comments, change board rows, and manage sprints. The CLI
// (`loopboard thread ...`) writes as "agent"; the token-checked server (the hub page) calls act() and writes as "you".
//
// Read:   loopboard thread open [stream]            open instructions / blockers / questions (sprint items first)
//         loopboard thread show <stream> <ID>       the row, its ## Items block and its whole thread
//         loopboard thread today [stream] [--date YYYY-MM-DD] [--all]
//         loopboard thread activity [stream] [--item ID] [--by you|agent] [--op edit|add|resolve] [--q text] [--limit N]
//         loopboard thread sprint <stream> show
// Write:  loopboard thread add <stream> <ID> <kind> "<text>" [--re <cid>]
//         loopboard thread resolve <stream> <cid> ["<what was done>"]
//         loopboard thread reopen <stream> <cid>
//         loopboard thread set <stream> <ID> <field> "<value>"
//         loopboard thread update <stream> <ID> --json '{...}'
//         loopboard thread bulk <stream> <ID1,ID2,...> [--status ...] [--stage ...] [--priority ...] [--owner ...] [--type ...] [--due ...] [--sprint add|remove]
//         loopboard thread order <stream> <ID,ID,...>
//         loopboard thread addrow <stream> [ID] "<item>" [stage] [status] [--json '{...}']
//         loopboard thread rmrow <stream> <ID>
//         loopboard thread sprint <stream> start|add|remove|goal|size|end ...
//         loopboard thread meta <stream> <field> "<value>"
//         loopboard thread tidy <stream>
// Each write rebuilds the page unless --no-build is given.
import { appendFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import {
  HubError, die, stagesOf, KIND_META, STATUSES, PRIORITIES, OWNERS, HEALTH, KEY_RE, COMMENT_KINDS,
  read, streams, cells, cellText, threadFile, readThread, readThreadEvents, collectActivity,
  relTo, todayStr, nowIso, openComments, cleanToken, normalizeField, isIsoDate,
  setFrontmatterKey, touchUpdated, upsertItemBlock, removeItemBlock,
} from './lib.mjs';
import { build } from './build.mjs';

const stream = (cfg, id) => { const all = streams(cfg); return all.find(s => s.id === id) || die(`no workstream "${id}". Known: ${all.map(s => s.id).join(', ') || '(none)'}`, 'NOT_FOUND'); };
const append = (s, e) => appendFileSync(threadFile(s.dir), JSON.stringify(e) + '\n');
const local = iso => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const eolOf = text => (text.includes('\r\n') ? '\r\n' : '\n');

// ---------- STATUS.md board editing ----------
function board(cfg, s) {
  const text = read(s.file), eol = eolOf(text), lines = text.split(/\r?\n/);
  const start = lines.findIndex(l => /^##\s+Board\s*$/i.test(l));
  if (start < 0) die(`${relTo(cfg, s.file)} has no ## Board`);
  let h = start + 1; while (h < lines.length && !lines[h].trim().startsWith('|')) h++;
  if (h >= lines.length) die(`${relTo(cfg, s.file)}: ## Board has no table`);
  let end = h + 2; while (end < lines.length && lines[end].trim().startsWith('|')) end++;
  const head = cells(lines[h]).map(c => c.toLowerCase().replace(/[`*]/g, ''));
  return { lines, eol, head, first: h + 2, end, rowAt: id => { for (let i = h + 2; i < end; i++) if (cells(lines[i])[head.indexOf('id')]?.replace(/[`*]/g, '') === id) return i; return -1; } };
}
const join = c => '| ' + c.join(' | ') + ' |';
function save(s, b) {
  touchUpdated(b.lines, todayStr());
  writeFileSync(s.file, b.lines.join(b.eol));
}
const COL_FALLBACK = { status: 'status', stage: 'stage', item: 'item', next: 'next step', note: 'note', date: 'date', due: 'date', type: 'type', priority: 'priority', owner: 'owner' };
const colIndexFor = (head, norm, rawField) => {
  if (head.includes(norm)) return head.indexOf(norm);
  if (norm === 'due' && head.includes('date')) return head.indexOf('date');
  if (norm === 'next' && head.includes('next step')) return head.indexOf('next step');
  const fb = COL_FALLBACK[norm] || cleanToken(rawField);
  return head.indexOf(fb);
};

function validateBoardValue(cfg, s, norm, value) {
  const val = String(value ?? '').trim();
  if (norm === 'id') die('the ID column cannot be changed: use rmrow + addrow instead');
  if (norm === 'status') {
    const v = cleanToken(val);
    if (!STATUSES.includes(v)) die(`status must be ${STATUSES.join(' / ')}`);
    return v;
  }
  if (norm === 'stage') {
    const v = cleanToken(val);
    const stages = stagesOf(cfg)[s.fm.kind] || [];
    if (stages.length && !stages.includes(v)) die(`stage must be ${stages.join(' / ')}`);
    return v;
  }
  if (norm === 'priority') {
    const v = cleanToken(val);
    if (!PRIORITIES.includes(v)) die(`priority must be ${PRIORITIES.join(' / ')}`);
    return v;
  }
  if (norm === 'owner') {
    const v = cleanToken(val);
    if (!OWNERS.includes(v)) die(`owner must be ${OWNERS.join(' / ')}`);
    return v;
  }
  if (norm === 'type') {
    const v = cleanToken(val);
    const allowed = KIND_META[s.fm.kind]?.issueTypes;
    if (allowed && !allowed.includes(v)) die(`type for ${s.fm.kind} must be ${allowed.join(' / ')}`);
    return v;
  }
  if (norm === 'due') {
    if (!val || val === '-' || val === '—') return '—';
    if (!isIsoDate(val)) die(`due date must be YYYY-MM-DD or — (got "${val}")`);
    return val;
  }
  if (norm === 'item') {
    if (!val) die('item title cannot be empty');
    return val;
  }
  if (norm === 'next') return val || '—';
  return val;
}

function setField(cfg, s, id, rawField, value, by) {
  const norm = normalizeField(rawField);
  const b = board(cfg, s);
  if (norm === 'id') die('the ID column cannot be changed: use rmrow + addrow instead');
  const nextVal = validateBoardValue(cfg, s, norm, value);
  const i = b.rowAt(id), ci = colIndexFor(b.head, norm, rawField);
  if (i < 0) die(`no board row "${id}"`, 'NOT_FOUND');
  if (ci < 0) die(`board has no "${COL_FALLBACK[norm] || cleanToken(rawField)}" column (has: ${b.head.join(', ')})`);
  const c = cells(b.lines[i]).map(cellText); const from = cells(b.lines[i])[ci];
  if (from === nextVal) return { unchanged: true };
  c[ci] = cellText(nextVal); b.lines[i] = join(c); save(s, b);
  append(s, { op: 'edit', at: nowIso(), item: id, field: norm, from, to: nextVal, by });
  return { unchanged: false };
}

const ITEM_PATCH_KEYS = ['start', 'labels', 'epic', 'depends', 'points', 'ask', 'rec', 'mins', 'folder', 'play', 'kit', 'doc', 'url', 'cmd', 'copy', 'notes'];
const BOARD_PATCH_KEYS = ['type', 'item', 'priority', 'stage', 'status', 'owner', 'due', 'date', 'next', 'note'];

function parseStrictNum(v) {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim() !== '') return Number(v);
  return NaN;
}
function validateItemPatch(patch) {
  if (patch.start !== undefined && patch.start !== '' && patch.start !== null && !isIsoDate(patch.start)) die(`start date must be YYYY-MM-DD (got "${patch.start}")`);
  if (patch.points !== undefined && patch.points !== '' && patch.points !== null) {
    const n = parseStrictNum(patch.points);
    if (!Number.isFinite(n) || n < 0) die(`points must be a non-negative number (got "${patch.points}")`);
  }
  if (patch.mins !== undefined && patch.mins !== '' && patch.mins !== null) {
    const n = parseStrictNum(patch.mins);
    if (!Number.isFinite(n) || n <= 0) die(`mins must be a positive number (got "${patch.mins}")`);
  }
}

function updateItem(cfg, s, id, patch, by) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) die('update requires a JSON object');
  validateItemPatch(patch);
  const b = board(cfg, s), i = b.rowAt(id);
  if (i < 0) die(`no board row "${id}"`, 'NOT_FOUND');

  const c = cells(b.lines[i]).map(cellText);
  const rawRow = cells(b.lines[i]);
  const edits = [];
  let dirty = false;

  for (const k of BOARD_PATCH_KEYS) {
    if (!(k in patch) || patch[k] === undefined) continue;
    const norm = normalizeField(k);
    const ci = colIndexFor(b.head, norm, k);
    if (ci < 0) continue; // gracefully skip v3-only columns on a 7-col board
    const nextVal = validateBoardValue(cfg, s, norm, patch[k]);
    const from = rawRow[ci] ?? '';
    if (from !== nextVal) {
      c[ci] = cellText(nextVal);
      edits.push({ field: norm, from, to: nextVal });
      dirty = true;
    }
  }
  if (dirty) b.lines[i] = join(c);

  const itemPatch = {};
  for (const k of ITEM_PATCH_KEYS) if (k in patch && patch[k] !== undefined) itemPatch[k] = patch[k];
  const hasItemPatch = Object.keys(itemPatch).length > 0;

  if (dirty) save(s, b);
  if (hasItemPatch) {
    const curText = read(s.file);
    const nextText = upsertItemBlock(curText, id, { ...itemPatch, _title: rawRow[b.head.indexOf('item')] || '' });
    if (nextText !== curText) {
      const eol = eolOf(nextText), ls = nextText.split(/\r?\n/);
      touchUpdated(ls, todayStr());
      writeFileSync(s.file, ls.join(eol));
      dirty = true;
      for (const [k, v] of Object.entries(itemPatch)) edits.push({ field: k, from: '', to: Array.isArray(v) ? v.join(',') : String(v ?? '') });
    }
  }

  for (const e of edits) append(s, { op: 'edit', at: nowIso(), item: id, field: e.field, from: e.from, to: e.to, by });

  if (typeof patch.inSprint === 'boolean') {
    const fresh = stream(cfg, s.id);
    const cur = (fresh.fm.sprint_items || '').split(',').map(x => x.trim()).filter(Boolean);
    if (patch.inSprint && !cur.includes(id)) {
      sprintAction(cfg, fresh, 'add', [id], {}, by);
      dirty = true;
    } else if (!patch.inSprint && cur.includes(id)) {
      sprintAction(cfg, fresh, 'remove', [id], {}, by);
      dirty = true;
    }
  }
  return { unchanged: !dirty, edits: edits.length };
}

function nextIdFor(s, b) {
  const idc = b.head.indexOf('id');
  const existing = [];
  for (let i = b.first; i < b.end; i++) {
    const id = cells(b.lines[i])[idc]?.replace(/[`*]/g, '').trim();
    if (id) existing.push(id);
  }
  const { events } = readThreadEvents(s.dir);
  for (const e of events) if (e.op === 'edit' && e.field === 'added' && e.item) existing.push(e.item);

  let prefix = s.fm.key && KEY_RE.test(s.fm.key) ? s.fm.key : '';
  if (!prefix) {
    const counts = new Map();
    for (const id of existing) {
      const m = id.match(/^([A-Za-z]+)-?(\d+)$/);
      if (m) counts.set(m[1], (counts.get(m[1]) || 0) + 1);
    }
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    if (top) prefix = top[0];
  }
  if (!prefix) {
    const words = String(s.fm.title || s.id || 'IT').replace(/[^A-Za-z0-9\s]/g, ' ').trim().split(/\s+/).filter(Boolean);
    prefix = (words.length >= 2 ? words.map(w => w[0]).join('').slice(0, 4) : (words[0] || 'IT').slice(0, 3)).toUpperCase() || 'IT';
  }
  const hasDash = existing.some(id => id.startsWith(prefix + '-')) || !existing.some(id => new RegExp(`^${prefix}\\d+$`).test(id));
  const sep = hasDash ? '-' : '';
  const re = new RegExp(`^${prefix}${sep}(\\d+)$`);
  let max = 0, pad = 0;
  for (const id of existing) {
    const m = id.match(re);
    if (m) {
      const n = Number(m[1]);
      if (n > max) max = n;
      if (m[1].length > 1 && m[1].startsWith('0')) pad = Math.max(pad, m[1].length);
    }
  }
  const num = String(max + 1).padStart(pad, '0');
  return `${prefix}${sep}${num}`;
}

function order(cfg, s, ids, by) {
  const b = board(cfg, s), rows = b.lines.slice(b.first, b.end), idc = b.head.indexOf('id');
  const key = l => cells(l)[idc]?.replace(/[`*]/g, '');
  const picked = ids.map(id => rows.find(r => key(r) === id)).filter(Boolean);
  const rest = rows.filter(r => !picked.includes(r));
  b.lines.splice(b.first, rows.length, ...picked, ...rest); save(s, b);
  append(s, { op: 'edit', at: nowIso(), item: '*', field: 'order', from: '', to: picked.map(key).join(','), by });
}

function rmRow(cfg, s, id, by) {
  const b = board(cfg, s), i = b.rowAt(id);
  if (i < 0) die(`no board row "${id}"`, 'NOT_FOUND');
  const was = cells(b.lines[i]);
  b.lines.splice(i, 1);
  if (s.fm.now === id) setFrontmatterKey(b.lines, 'now', '');
  const spItems = (s.fm.sprint_items || '').split(',').map(x => x.trim()).filter(Boolean);
  if (spItems.includes(id)) setFrontmatterKey(b.lines, 'sprint_items', spItems.filter(x => x !== id).join(','));
  save(s, b);
  const curText = read(s.file), cleaned = removeItemBlock(curText, id);
  if (cleaned !== curText) writeFileSync(s.file, cleaned);
  append(s, { op: 'edit', at: nowIso(), item: id, field: 'removed', from: was[b.head.indexOf('item')] || '', to: '', by });
}

function addRow(cfg, s, rawId, item, stage, status, by, extra = {}) {
  const b = board(cfg, s);
  const id = (!rawId || rawId === 'auto') ? nextIdFor(s, b) : rawId;
  if (b.rowAt(id) >= 0) die(`row "${id}" already exists`);
  if (id === 'PROJECT') die('PROJECT is reserved for the project-level discussion thread');
  if (!/^[^\s|]+$/.test(id)) die('the ID must not be empty or contain spaces or "|"');
  if (!String(item || '').trim()) die('addrow needs an item title');
  const stages = stagesOf(cfg)[s.fm.kind] || [];
  const kindMeta = KIND_META[s.fm.kind] || { defaultIssueType: 'task' };
  stage = validateBoardValue(cfg, s, 'stage', stage || stages[0] || '');
  status = validateBoardValue(cfg, s, 'status', status || 'todo');
  const type = extra.type ? validateBoardValue(cfg, s, 'type', extra.type) : (kindMeta.defaultIssueType || 'task');
  const priority = extra.priority ? validateBoardValue(cfg, s, 'priority', extra.priority) : 'p2';
  const owner = extra.owner ? validateBoardValue(cfg, s, 'owner', extra.owner) : (status === 'waiting' ? 'you' : 'agent');
  const due = extra.due !== undefined ? validateBoardValue(cfg, s, 'due', extra.due) : (extra.date !== undefined ? validateBoardValue(cfg, s, 'due', extra.date) : '—');
  const next = extra.next ? String(extra.next).trim() : '—';
  const note = extra.note ? String(extra.note).trim() : '';
  validateItemPatch(extra);

  const vals = { id, type, item, priority, stage, status, owner, due, date: due, 'next step': next, next, note };
  b.lines.splice(b.end, 0, join(b.head.map(h => cellText(vals[h] ?? ''))));
  save(s, b);

  const itemPatch = {};
  for (const k of ITEM_PATCH_KEYS) if (k in extra && extra[k] !== undefined && extra[k] !== '') itemPatch[k] = extra[k];
  if (Object.keys(itemPatch).length) {
    writeFileSync(s.file, upsertItemBlock(read(s.file), id, { ...itemPatch, _title: item }));
  }
  append(s, { op: 'edit', at: nowIso(), item: id, field: 'added', from: '', to: item, by });
  if (extra.inSprint) sprintAction(cfg, stream(cfg, s.id), 'add', [id], {}, by);
  return { id };
}

function bulkUpdate(cfg, s, ids, patch, by) {
  if (!ids.length) die('bulk needs at least one item ID');
  let changed = 0;
  for (const id of ids) {
    const r = updateItem(cfg, stream(cfg, s.id), id, patch, by);
    if (!r.unchanged) changed++;
  }
  return { changed, total: ids.length };
}

// ---------- sprints ----------
function addDaysIso(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function checkSprintAllowed(cfg, s, force) {
  const active = cfg.sprints?.activeBoards || [];
  if (active.length && !active.includes(s.id) && !force) {
    die(`"${s.id}" is not in configured sprints.activeBoards (${active.join(', ')}); pass --force to override`);
  }
}

function sprintAction(cfg, s, sub, args, flags, by) {
  const maxSize = cfg.sprints?.maxSize || 7;
  const defaultDays = cfg.sprints?.defaultDays || 7;
  const curItems = (s.fm.sprint_items || '').split(',').map(x => x.trim()).filter(Boolean);
  const curSize = Number(s.fm.sprint_size) || maxSize;

  if (!sub || sub === 'show') {
    if (!s.fm.sprint) return { write: false, out: `${s.fm.title}: no active sprint.` };
    const lines = [
      `${s.fm.title} — Sprint ${s.fm.sprint} (${s.fm.sprint_start || '?'} → ${s.fm.sprint_end || '?'})`,
      `  goal: ${s.fm.sprint_goal || '—'}`,
      `  capacity: ${curItems.length}/${curSize} (max ${maxSize})`,
      `  items: ${curItems.join(', ') || '(none)'}`,
    ];
    return { write: false, out: lines.join('\n') };
  }

  const text = read(s.file), eol = eolOf(text), lines = text.split(/\r?\n/);
  const b = board(cfg, s);
  const saveFm = () => { touchUpdated(lines, todayStr()); writeFileSync(s.file, lines.join(eol)); };

  if (sub === 'start') {
    checkSprintAllowed(cfg, s, flags.force);
    const size = flags.size !== undefined ? Number(flags.size) : Math.min(curSize, maxSize);
    if (!Number.isInteger(size) || size < 1 || size > maxSize) die(`sprint size must be 1..${maxSize}`);
    const start = flags.start || todayStr();
    const end = flags.end || addDaysIso(start, defaultDays - 1);
    if (!isIsoDate(start) || !isIsoDate(end)) die('sprint --start and --end must be YYYY-MM-DD');
    // Carry over unfinished items from previous sprint
    const carry = curItems.filter(id => {
      const i = b.rowAt(id);
      if (i < 0) return false;
      const st = cleanToken(cells(b.lines[i])[b.head.indexOf('status')]);
      return st !== 'done';
    });
    const added = args.join(',').split(/[,\s]+/).map(x => x.trim()).filter(Boolean);
    for (const id of added) if (b.rowAt(id) < 0) die(`no board row "${id}"`, 'NOT_FOUND');
    const merged = [...new Set([...carry, ...added])];
    if (merged.length > size) die(`sprint has ${merged.length} items (${carry.length} carry-over + ${merged.length - carry.length} new), exceeding size ${size}`);
    const num = (Number(s.fm.sprint) || 0) + 1;
    setFrontmatterKey(lines, 'sprint', String(num));
    setFrontmatterKey(lines, 'sprint_start', start);
    setFrontmatterKey(lines, 'sprint_end', end);
    setFrontmatterKey(lines, 'sprint_goal', flags.goal || s.fm.sprint_goal || '');
    setFrontmatterKey(lines, 'sprint_size', String(size));
    setFrontmatterKey(lines, 'sprint_items', merged.join(','));
    saveFm();
    append(s, { op: 'edit', at: nowIso(), item: 'PROJECT', field: 'sprint', from: s.fm.sprint || '', to: `${num} (${merged.join(',')})`, by });
    return { write: true, out: `Sprint ${num} started (${merged.length}/${size})` };
  }

  if (sub === 'add') {
    checkSprintAllowed(cfg, s, flags.force);
    const ids = args.join(',').split(/[,\s]+/).map(x => x.trim()).filter(Boolean);
    if (!ids.length) die('sprint add needs at least one item ID');
    for (const id of ids) if (b.rowAt(id) < 0) die(`no board row "${id}"`, 'NOT_FOUND');
    const next = [...new Set([...curItems, ...ids])];
    if (next.length > curSize) die(`sprint capacity exceeded: ${next.length} > ${curSize} (max ${maxSize})`);
    if (!s.fm.sprint) {
      const start = todayStr();
      setFrontmatterKey(lines, 'sprint', '1');
      setFrontmatterKey(lines, 'sprint_start', start);
      setFrontmatterKey(lines, 'sprint_end', addDaysIso(start, defaultDays - 1));
      setFrontmatterKey(lines, 'sprint_size', String(curSize));
    }
    setFrontmatterKey(lines, 'sprint_items', next.join(','));
    saveFm();
    append(s, { op: 'edit', at: nowIso(), item: ids.join(','), field: 'sprint+', from: '', to: ids.join(','), by });
    return { write: true, out: `Added ${ids.join(', ')} (${next.length}/${curSize})` };
  }

  if (sub === 'remove') {
    const ids = new Set(args.join(',').split(/[,\s]+/).map(x => x.trim()).filter(Boolean));
    if (!ids.size) die('sprint remove needs at least one item ID');
    const next = curItems.filter(id => !ids.has(id));
    setFrontmatterKey(lines, 'sprint_items', next.join(','));
    saveFm();
    append(s, { op: 'edit', at: nowIso(), item: [...ids].join(','), field: 'sprint-', from: [...ids].join(','), to: '', by });
    return { write: true, out: `Removed ${[...ids].join(', ')} (${next.length}/${curSize})` };
  }

  if (sub === 'goal') {
    const goal = (args.length ? args.join(' ') : String(flags.goal ?? '')).trim();
    setFrontmatterKey(lines, 'sprint_goal', goal);
    saveFm();
    append(s, { op: 'edit', at: nowIso(), item: 'PROJECT', field: 'sprint_goal', from: s.fm.sprint_goal || '', to: goal, by });
    return { write: true, out: '' };
  }

  if (sub === 'size') {
    const size = Number(args.length ? args[0] : flags.size);
    if (!Number.isInteger(size) || size < 1 || size > maxSize) die(`sprint size must be 1..${maxSize}`);
    if (curItems.length > size) die(`cannot shrink sprint size to ${size} while ${curItems.length} items are in the sprint`);
    setFrontmatterKey(lines, 'sprint_size', String(size));
    saveFm();
    append(s, { op: 'edit', at: nowIso(), item: 'PROJECT', field: 'sprint_size', from: String(curSize), to: String(size), by });
    return { write: true, out: '' };
  }

  if (sub === 'end') {
    for (const k of ['sprint', 'sprint_start', 'sprint_end', 'sprint_goal', 'sprint_size', 'sprint_items']) setFrontmatterKey(lines, k, '');
    saveFm();
    append(s, { op: 'edit', at: nowIso(), item: 'PROJECT', field: 'sprint', from: s.fm.sprint || '', to: 'ended', by });
    return { write: true, out: 'Sprint ended.' };
  }

  die('sprint actions: show, start, add, remove, goal, size, end');
}

// ---------- stream meta & tidy ----------
const META_KEYS = new Set(['title', 'area', 'health', 'phase', 'summary', 'now', 'rules', 'key']);
function setStreamMeta(cfg, s, field, value, by) {
  const k = cleanToken(field);
  if (!META_KEYS.has(k)) die(`meta field must be one of ${[...META_KEYS].join(', ')}`);
  const val = String(value ?? '').trim();
  if (k === 'health' && !HEALTH.includes(val)) die(`health must be ${HEALTH.join(' / ')}`);
  if (k === 'key' && val && !KEY_RE.test(val)) die('key must be 2-6 uppercase alphanumeric chars');
  if (k === 'now' && val && board(cfg, s).rowAt(val) < 0) die(`no board row "${val}"`, 'NOT_FOUND');
  if (['title', 'summary', 'phase'].includes(k) && !val) die(`${k} cannot be empty`);
  const from = s.fm[k] || '';
  if (from === val) return { unchanged: true };
  const text = read(s.file), eol = eolOf(text), lines = text.split(/\r?\n/);
  setFrontmatterKey(lines, k, val);
  touchUpdated(lines, todayStr());
  writeFileSync(s.file, lines.join(eol));
  append(s, { op: 'edit', at: nowIso(), item: 'PROJECT', field: `stream.${k}`, from, to: val, by });
  return { unchanged: false };
}

function tidyWaiting(cfg, s, by) {
  const text = read(s.file), eol = eolOf(text), lines = text.split(/\r?\n/);
  const start = lines.findIndex(l => /^##\s+Waiting on you\s*$/i.test(l));
  if (start < 0) return { moved: 0 };
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (/^##\s+/.test(lines[i])) { end = i; break; }
  const bullets = lines.slice(start + 1, end)
    .filter(l => /^\s*[-*]\s+/.test(l))
    .map(l => l.replace(/^\s*[-*]\s+/, '').trim())
    .filter(l => !/^(nothing|none|—|-)\.?$/i.test(l.replace(/[*_`]/g, '')));
  if (!bullets.length) return { moved: 0 };
  lines.splice(start + 1, end - start - 1, '- nothing', '');
  touchUpdated(lines, todayStr());
  writeFileSync(s.file, lines.join(eol));
  const cid = 'c' + randomBytes(3).toString('hex');
  append(s, { op: 'add', cid, at: nowIso(), item: 'PROJECT', kind: 'note', by, text: 'Archived from Waiting on you:\n' + bullets.map(b => `- ${b}`).join('\n') });
  return { moved: bullets.length, cid };
}

// ---------- today queue ----------
const EXEC_RANK = { blocked: 0, waiting: 1, doing: 2, todo: 3, done: 4 };
const PRIO_RANK = { p0: 0, p1: 1, p2: 2, p3: 3 };
export function getTodayItems(cfg, { streamId, date = todayStr(), all = false } = {}) {
  const active = cfg.sprints?.activeBoards || [];
  const list = streams(cfg).filter(s => {
    if (streamId) return s.id === streamId;
    if (!all && active.length) return active.includes(s.id);
    return true;
  });
  const out = [];
  for (const s of list) {
    let b; try { b = board(cfg, s); } catch { continue; }
    const spSet = new Set((s.fm.sprint_items || '').split(',').map(x => x.trim()).filter(Boolean));
    for (let i = b.first; i < b.end; i++) {
      const r = cells(b.lines[i]);
      const g = (...ns) => { for (const n of ns) { const ci = b.head.indexOf(n); if (ci >= 0) return r[ci] ?? ''; } return ''; };
      const id = g('id').replace(/[`*]/g, '').trim();
      const status = cleanToken(g('status')) || 'todo';
      const dueRaw = g('due', 'date').trim();
      const due = isIsoDate(dueRaw) ? dueRaw : '';
      const inSprint = spSet.has(id);
      const isDueToday = due === date;
      const isOverdue = status !== 'done' && due && due < date;
      const isActiveSprint = status !== 'done' && inSprint && !due;
      if (!isDueToday && !isOverdue && !isActiveSprint) continue;
      out.push({
        stream: s.id, streamTitle: s.fm.title, id, item: g('item'),
        status, stage: cleanToken(g('stage')),
        priority: cleanToken(g('priority')) || 'p2',
        owner: cleanToken(g('owner')) || (status === 'waiting' ? 'you' : 'agent'),
        due: due || '—', inSprint, overdue: !!isOverdue,
      });
    }
  }
  out.sort((a, b) =>
    (EXEC_RANK[a.status] ?? 9) - (EXEC_RANK[b.status] ?? 9) ||
    (PRIO_RANK[a.priority] ?? 9) - (PRIO_RANK[b.priority] ?? 9) ||
    String(a.due === '—' ? '9999-99-99' : a.due).localeCompare(String(b.due === '—' ? '9999-99-99' : b.due))
  );
  return out;
}

// ---------- comments ----------
function findComment(s, cid) {
  const { events } = readThreadEvents(s.dir);
  return events.find(e => e.op === 'add' && e.cid === cid) || null;
}
function add(cfg, s, id, kind, text, by, re) {
  if (!id) die('add needs an item ID (use PROJECT for the project-level discussion)');
  if (id !== 'PROJECT' && board(cfg, s).rowAt(id) < 0) die(`no board row "${id}" (use PROJECT for the project-level discussion)`, 'NOT_FOUND');
  if (!COMMENT_KINDS[kind]) die(`kind must be one of ${Object.keys(COMMENT_KINDS).join(', ')}`);
  if (!text?.trim()) die('empty comment');
  if (re && !findComment(s, re)) die(`no comment "${re}" to reply to`, 'NOT_FOUND');
  const cid = 'c' + randomBytes(3).toString('hex');
  append(s, { op: 'add', cid, at: nowIso(), item: id, kind, by, text: text.trim(), ...(re ? { re } : {}) });
  return cid;
}
function resolveComment(s, cid, note, by) {
  if (!cid) die('resolve <stream> <cid>');
  const target = findComment(s, cid);
  if (!target) die(`no comment "${cid}"`, 'NOT_FOUND');
  append(s, { op: 'resolve', cid, item: target.item, at: nowIso(), by, note: note || '' });
}
function reopenComment(s, cid, by) {
  if (!cid) die('reopen <stream> <cid>');
  const target = findComment(s, cid);
  if (!target) die(`no comment "${cid}"`, 'NOT_FOUND');
  append(s, { op: 'reopen', cid, item: target.item, at: nowIso(), by });
}
function printThread(list, indent = '') {
  const out = [];
  for (const c of list) {
    if (c.kind === 'edit') { out.push(`${indent}· ${local(c.at)} ${c.by} changed ${c.field}: ${c.from || '—'} → ${c.to}`); continue; }
    const st = c.state === 'open' ? ' [OPEN]' : c.state === 'done' ? ' [done]' : '';
    out.push(`${indent}- ${c.cid} · ${local(c.at)} · ${c.by} · ${COMMENT_KINDS[c.kind] || c.kind}${st}: ${c.text}`);
    if (c.resolved) out.push(`${indent}    resolved ${local(c.resolved.at)} by ${c.resolved.by}${c.resolved.note ? ': ' + c.resolved.note : ''}`);
    out.push(...printThread(c.replies, indent + '    '));
  }
  return out;
}
function itemBlock(s, id) {
  const m = read(s.file).split(/^##\s+Items\s*$/m)[1];
  if (!m) return '';
  const blocks = m.split(/^(?=###\s)/m), b = blocks.find(x => x.replace(/^###\s+/, '').split(/\s+[·—–-]\s+|\n/)[0].replace(/[`*]/g, '').trim() === id);
  return b ? b.split(/^##\s/m)[0].trim() : '';
}

function parseJsonArg(raw) {
  if (!raw || typeof raw !== 'string') die('expected JSON payload via --json \'{...}\'');
  try { return JSON.parse(raw); } catch (e) { die(`invalid --json: ${e.message}`); }
}

// ---------- operations ----------
// perform(cfg, cmd, args, by, flags) → { write: boolean, out: string, cid?, id? }. Throws HubError on bad input.
export function perform(cfg, cmd, a, by, flags = {}) {
  switch (cmd) {
    case 'open': {
      const lines = []; let n = 0;
      for (const s of streams(cfg).filter(x => !a[0] || x.id === a[0])) {
        const spSet = new Set((s.fm.sprint_items || '').split(',').map(x => x.trim()).filter(Boolean));
        const open = openComments(readThread(s.dir)).sort((x, y) => Number(spSet.has(y.id)) - Number(spSet.has(x.id)));
        if (!open.length) continue;
        lines.push(`\n${s.fm.title}  (stream ${s.id} · ${relTo(cfg, s.file)})`);
        for (const { id, c } of open) {
          n++;
          const tag = spSet.has(id) ? '[SPRINT] ' : '';
          lines.push(`  ${tag}${id} · ${c.cid} · ${c.by} · ${COMMENT_KINDS[c.kind]}: ${c.text}`);
        }
      }
      lines.push(n ? `\n${n} open. Next: loopboard thread show <stream> <ID>` : 'Nothing open.');
      return { write: false, out: lines.join('\n').replace(/^\n/, '') };
    }
    case 'show': {
      const s = stream(cfg, a[0]), id = a[1] || die('show <stream> <ID>'), b = board(cfg, s), i = b.rowAt(id), lines = [];
      lines.push(`${s.fm.title} › ${id}   (${relTo(cfg, s.file)}, kind ${s.fm.kind}: ${(stagesOf(cfg)[s.fm.kind] || []).join(' → ')})`);
      if (i >= 0) { const c = cells(b.lines[i]); b.head.forEach((h, k) => lines.push(`  ${h.padEnd(10)} ${c[k] ?? ''}`)); }
      else lines.push(id === 'PROJECT' ? '  (project-level discussion: applies to the whole workstream; read its STATUS.md and the project docs)' : '  (no board row)');
      const blk = itemBlock(s, id); if (blk) lines.push('\nItem block (paths relative to the STATUS.md folder):\n' + blk);
      const t = readThread(s.dir)[id] || [];
      lines.push('\nThread:'); lines.push(...(t.length ? printThread(t, '  ') : ['  (empty)']));
      return { write: false, out: lines.join('\n') };
    }
    case 'today': {
      const date = flags.date || todayStr();
      if (!isIsoDate(date)) die(`--date must be YYYY-MM-DD (got "${date}")`);
      const rows = getTodayItems(cfg, { streamId: a[0], date, all: !!flags.all });
      if (!rows.length) return { write: false, out: `Nothing scheduled for ${date}.` };
      const lines = [`Today (${date}) — ${rows.length} item(s):`];
      for (const r of rows) {
        const tag = r.overdue ? '[OVERDUE] ' : r.inSprint ? '[SPRINT] ' : '';
        lines.push(`  ${tag}${r.stream}/${r.id} · ${r.status} · ${r.priority} · ${r.owner} · due ${r.due} — ${r.item}`);
      }
      return { write: false, out: lines.join('\n') };
    }
    case 'activity': {
      const entries = collectActivity(streams(cfg), { streamId: a[0], itemId: flags.item, by: flags.by, op: flags.op, q: flags.q, limit: flags.limit });
      if (!entries.length) return { write: false, out: 'No activity found.' };
      const lines = entries.map(e => {
        if (e.op === 'edit') return `${local(e.at)} · ${e.stream}/${e.item} · ${e.by} changed ${e.field}: ${e.from || '—'} → ${e.to}`;
        return `${local(e.at)} · ${e.stream}/${e.item} · ${e.by} · ${e.op}${e.kind ? `(${e.kind})` : ''}: ${e.text}`;
      });
      return { write: false, out: lines.join('\n') };
    }
    case 'add': { const s = stream(cfg, a[0]); const cid = add(cfg, s, a[1], a[2], a[3], by, flags.re); return { write: true, out: cid, cid }; }
    case 'resolve': { const s = stream(cfg, a[0]); resolveComment(s, a[1], a[2], by); return { write: true, out: '' }; }
    case 'reopen': { const s = stream(cfg, a[0]); reopenComment(s, a[1], by); return { write: true, out: '' }; }
    case 'set': { const r = setField(cfg, stream(cfg, a[0]), a[1], a[2] || die('set <stream> <ID> <field> <value>'), a[3] ?? die('set <stream> <ID> <field> <value>'), by); return { write: !r.unchanged, out: '' }; }
    case 'update': {
      const s = stream(cfg, a[0]), id = a[1] || die('update <stream> <ID> --json \'{...}\'');
      const patch = parseJsonArg(typeof flags.json === 'string' ? flags.json : a[2]);
      const r = updateItem(cfg, s, id, patch, by);
      return { write: !r.unchanged, out: '' };
    }
    case 'bulk': {
      const s = stream(cfg, a[0]);
      const ids = (a[1] || '').split(/[,\s]+/).map(x => x.trim()).filter(Boolean);
      const patch = {};
      for (const k of ['status', 'stage', 'priority', 'owner', 'type', 'due']) if (flags[k] !== undefined) patch[k] = flags[k];
      if (flags.sprint === 'add') patch.inSprint = true;
      else if (flags.sprint === 'remove') patch.inSprint = false;
      else if (flags.sprint !== undefined) die('--sprint must be add or remove');
      const r = bulkUpdate(cfg, s, ids, patch, by);
      return { write: r.changed > 0, out: `Updated ${r.changed}/${r.total} row(s).` };
    }
    case 'order': { order(cfg, stream(cfg, a[0]), a.slice(1).join(',').split(/[,\s]+/).map(x => x.trim()).filter(Boolean), by); return { write: true, out: '' }; }
    case 'addrow': {
      const s = stream(cfg, a[0]);
      const extra = flags.json !== undefined ? parseJsonArg(typeof flags.json === 'string' ? flags.json : '') : {};
      let id = a[1], item = a[2], stage = a[3], status = a[4];
      if (!item && extra.item) { item = extra.item; if (!id || /\s/.test(id)) id = 'auto'; }
      else if (id && !item && a.length === 2) { item = id; id = 'auto'; }
      if (!id) die('addrow <stream> <ID|auto> <item>');
      if (!item) die('addrow needs an item title');
      const r = addRow(cfg, s, id, item, stage || extra.stage, status || extra.status, by, extra);
      return { write: true, out: r.id, id: r.id };
    }
    case 'rmrow': { rmRow(cfg, stream(cfg, a[0]), a[1] || die('rmrow <stream> <ID>'), by); return { write: true, out: '' }; }
    case 'sprint': { return sprintAction(cfg, stream(cfg, a[0]), a[1], a.slice(2), flags, by); }
    case 'meta': {
      const r = setStreamMeta(cfg, stream(cfg, a[0]), a[1] || die('meta <stream> <field> <value>'), a[2] ?? '', by);
      return { write: !r.unchanged, out: '' };
    }
    case 'tidy': {
      const r = tidyWaiting(cfg, stream(cfg, a[0]), by);
      return { write: r.moved > 0, out: r.moved ? `Archived ${r.moved} bullet(s) to PROJECT (${r.cid}).` : 'Waiting on you is already tidy.' };
    }
    default: return die('thread commands: open, show, today, activity, add, resolve, reopen, set, update, bulk, order, addrow, rmrow, sprint, meta, tidy');
  }
}

// The hub page's write path (called by server.mjs after it checked token, origin and content type). Writes as "you".
export function act(cfg, op, p = {}) {
  const q = k => (p[k] == null ? '' : String(p[k]));
  let res;
  if (op === 'update') {
    const s = stream(cfg, q('s'));
    if ('patch' in p && (!p.patch || typeof p.patch !== 'object' || Array.isArray(p.patch))) die('update patch must be a JSON object');
    const r = updateItem(cfg, s, q('i'), 'patch' in p ? p.patch : p, 'you');
    res = { write: !r.unchanged, out: '' };
  } else if (op === 'bulk') {
    const s = stream(cfg, q('s'));
    if ('patch' in p && (!p.patch || typeof p.patch !== 'object' || Array.isArray(p.patch))) die('bulk patch must be a JSON object');
    const ids = Array.isArray(p.ids) ? p.ids.map(String) : q('ids').split(/[,\s]+/).filter(Boolean);
    const r = bulkUpdate(cfg, s, ids, 'patch' in p ? p.patch : {}, 'you');
    res = { write: r.changed > 0, out: `${r.changed}/${r.total}` };
  } else if (op === 'sprint') {
    const s = stream(cfg, q('s'));
    const ids = Array.isArray(p.ids) ? p.ids.map(String) : (p.ids ? String(p.ids).split(/[,\s]+/).filter(Boolean) : (p.v ? [String(p.v)] : []));
    res = sprintAction(cfg, s, q('action') || q('sub'), ids, { goal: p.goal, start: p.start, end: p.end, size: p.size, force: !!p.force }, 'you');
  } else if (op === 'addrow') {
    const s = stream(cfg, q('s'));
    const extra = p.extra && typeof p.extra === 'object' ? p.extra : {
      type: p.type, priority: p.priority, owner: p.owner, due: p.due ?? p.date, next: p.next, note: p.note,
      start: p.start, labels: p.labels, epic: p.epic, depends: p.depends, points: p.points,
      ask: p.ask, rec: p.rec, mins: p.mins, folder: p.folder, kit: p.kit, notes: p.notes, inSprint: !!p.inSprint,
    };
    const r = addRow(cfg, s, q('i') || 'auto', q('x') || q('item'), q('g') || q('stage') || undefined, q('st') || q('status') || undefined, 'you', extra);
    res = { write: true, out: r.id, id: r.id };
  } else {
    const map = {
      comment: ['add', [q('s'), q('i'), q('k'), q('x')], { re: q('re') || undefined }],
      resolve: ['resolve', [q('s'), q('c'), q('x')]],
      reopen: ['reopen', [q('s'), q('c')]],
      set: ['set', [q('s'), q('i'), q('f'), q('v')]],
      order: ['order', [q('s'), q('ids')]],
      rmrow: ['rmrow', [q('s'), q('i')]],
      meta: ['meta', [q('s'), q('f'), q('v')]],
      tidy: ['tidy', [q('s')]],
    };
    const m = map[op] || die(`unknown action ${op}`);
    res = perform(cfg, m[0], m[1], 'you', m[2] || {});
  }
  build(cfg);
  return res;
}
export const ACT_OPS = ['comment', 'resolve', 'reopen', 'set', 'update', 'order', 'addrow', 'rmrow', 'bulk', 'sprint', 'meta', 'tidy'];

// ---------- CLI ----------
const BOOL = new Set(['no-build', 'check', 'single', 'multi', 'help', 'dry-run', 'force', 'all']);
export function parseArgs(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--') && a.length > 2) {
      const [k, ...v] = a.slice(2).split('=');
      if (v.length) flags[k] = v.join('=');
      else if (k === 'json') {
        const nxt = argv[i + 1];
        if (nxt !== undefined && !nxt.startsWith('--') && (pos[0] === 'update' || pos[0] === 'addrow' || /^\s*[\[{]/.test(nxt))) flags[k] = argv[++i];
        else flags[k] = true;
      } else if (BOOL.has(k)) flags[k] = true;
      else flags[k] = argv[++i] ?? '';
    } else pos.push(a);
  }
  return { pos, flags };
}

// → { code, out } ; never touches process.* so tests can call it
export function cli(cfg, argv) {
  const { pos, flags } = parseArgs(argv);
  try {
    const [cmd, ...rest] = pos;
    if (cmd !== 'activity' && flags.by !== undefined && flags.by !== 'agent') die('agent writes are always by "agent". Only the hub page (token-checked) writes as "you"; drop --by');
    if (!cmd) die('thread commands: open, show, today, activity, add, resolve, reopen, set, update, bulk, order, addrow, rmrow, sprint, meta, tidy');
    const res = perform(cfg, cmd, rest, 'agent', flags);
    if (res.write && !flags['no-build']) build(cfg);
    return { code: 0, out: res.out };
  } catch (e) {
    if (e instanceof HubError) return { code: 1, out: '', err: 'loopboard thread: ' + e.message };
    throw e;
  }
}
