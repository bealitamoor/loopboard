// Renders the dashboard: reads every STATUS.md (+ THREAD.jsonl) found by the config and writes one self-contained
// index.html (data, CSS and JS inlined; no CDN, no webfonts) into the data dir. File references are absolute paths in the
// data; the page turns them into /file URLs when served and into file:// links when opened directly (read-only).
//
//   build(cfg)          → { streams, issues, mode, out, html }  (writes the page unless opts.write === false)
//   formatReport(res)   → the summary lines the CLI prints
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  ENGINE, stagesOf, KIND_META, STATUSES, PRIORITIES, OWNERS, KEY_RE, HEALTH, REQUIRED, SECTIONS, KNOWN_BOARD_COLS, ITEM_KEYS, RAW_ITEM_KEYS, COMMENT_KINDS,
  read, stat, ls, discover, relTo, readThreadEvents, foldThread, daysSince, isIsoDate, cleanToken, collectActivity, openComments,
} from './lib.mjs';
import { collectSkills } from './skills.mjs';

const VIDEO = /\.(mp4|mov|webm|m4v)$/i, IMAGE = /\.(png|jpe?g|gif|webp|svg)$/i, PAGE = /\.(html?|svg)$/i;
export const TOKEN_PLACEHOLDER = '__HUB_TOKEN__';

const clean = cleanToken;

function splitBy(body, re) { // → [{name, lines}] split on headings matching re (group 1 = name)
  const out = []; let cur = { name: '', lines: [] };
  for (const line of body.split(/\r?\n/)) {
    const h = line.match(re);
    if (h) { out.push(cur); cur = { name: h[1].trim(), lines: [] }; } else cur.lines.push(line);
  }
  out.push(cur);
  return out;
}

const cells = line => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'));
function table(lines) {
  const rows = lines.filter(l => l.trim().startsWith('|'));
  if (rows.length < 2 || !/^\s*\|?\s*:?-{2,}/.test(rows[1])) return null;
  return { head: cells(rows[0]), rows: rows.slice(2).map(cells) };
}

// relative markdown link targets → `hubfile:<encoded absolute path>`, which the page maps to a served or file:// URL
function fixLinks(md, dir) {
  return md.replace(/\]\(([^)\s]+)\)/g, (all, t) => {
    if (/^([a-z][a-z0-9+.-]*:|#)/i.test(t) && !/^[a-z]:[\\/]/i.test(t)) return all;
    let target; try { target = decodeURIComponent(t.split('#')[0]); } catch { return all; }
    return `](hubfile:${encodeURIComponent(path.resolve(dir, target))})`;
  });
}

function fileRef(cfg, dir, rel) {
  const abs = path.resolve(dir, rel.replace(/^`|`$/g, ''));
  const st = stat(abs);
  return { rel: relTo(cfg, abs), abs, exists: !!st, isDir: !!st?.isDirectory(), mtime: st?.mtimeMs || 0 };
}

function listFolder(abs) { // the folder itself + its out/ (and out/*/ one level): what a detail page shows
  const files = [];
  const add = d => { for (const n of ls(d)) { const p = path.join(d, n), st = stat(p); if (st?.isFile()) files.push({ name: path.relative(abs, p), abs: p, mtime: st.mtimeMs, size: st.size }); } };
  add(abs);
  for (const sub of ['out', 'thumb', 'thumbs', 'screenshots', 'stills']) {
    const d = path.join(abs, sub);
    if (stat(d)?.isDirectory()) { add(d); for (const n of ls(d)) if (stat(path.join(d, n))?.isDirectory() && !/^(versions|qa|frames|tmp)$/.test(n)) add(path.join(d, n)); }
  }
  return files.sort((a, b) => b.mtime - a.mtime);
}

function kitFields(abs) { // a markdown kit → copy-ready fields: "## Section" packs, nested headings, "**Label:** value" packs
  const text = read(abs);
  if (text == null) return null;
  const lines = text.split(/\r?\n/), segs = [{ label: '', lines: [] }], stack = [];
  lines.forEach((l, i) => {
    const h = l.match(/^(#{1,4})\s+(.+?)\s*$/);
    if (!h) return segs[segs.length - 1].lines.push(l);
    if (i === lines.findIndex(x => x.trim()) && h[1].length === 1) return; // the document title
    stack.length = h[1].length - 1; stack[h[1].length - 1] = h[2];
    segs.push({ label: stack.filter(Boolean).join(' > '), lines: [] });
  });
  const top = [], fields = [];
  const boldMode = segs.length === 1; // "**Label:** value" fields only in packs that have no section headings
  for (const sg of segs) {
    let cur = sg.label ? { label: sg.label, lines: [] } : null;
    for (const l of sg.lines) {
      const bf = boldMode && l.match(/^\*\*([^*:]{1,40}):\*\*\s*(.*)$/);
      if (bf) { if (cur) fields.push(cur); cur = { label: (sg.label ? sg.label + ' > ' : '') + bf[1].trim(), lines: bf[2] ? [bf[2]] : [] }; }
      else if (cur) cur.lines.push(l); else top.push(l);
    }
    if (cur) fields.push(cur);
  }
  const unfence = s => {
    const t = s.trim();
    const m = t.match(/^```[^\n]*\n([\s\S]*?)\n```$/);
    return m && !m[1].includes('\n```') ? m[1].trim() : t;
  };
  return { top: unfence(top.join('\n')), fields: fields.map(f => ({ label: f.label, text: unfence(f.lines.join('\n')) })).filter(f => f.text) };
}

function scanPages(cfg, dir) { // .html/.svg visuals inside the workstream folder (not renders, not deps)
  const out = [], skip = new Set(cfg.skip);
  const walk = (d, depth) => {
    for (const n of ls(d)) {
      if (skip.has(n) || /^(out|node_modules|build|dist|frames|tmp|_tmp.*|assets|vendor)$/.test(n)) continue;
      const p = path.join(d, n), st = stat(p);
      if (!st) continue;
      if (st.isDirectory() && depth < 3) walk(p, depth + 1);
      else if (st.isFile() && PAGE.test(n) && st.size < 8e6) out.push({ rel: path.relative(dir, p), abs: p, mtime: st.mtimeMs, svg: /\.svg$/i.test(n) });
    }
  };
  walk(dir, 0);
  return out.sort((a, b) => b.mtime - a.mtime).slice(0, 60);
}

export function build(cfg, opts = {}) {
  const KINDS = stagesOf(cfg);
  const { mode, streams: found } = discover(cfg);
  const issues = [], streams = [];

  for (const { id, file, dir, fm, body } of found) {
    const relFile = relTo(cfg, file);
    const issue = (msg, severity = 'error', code = 'format') => issues.push({ file: relFile, msg, severity, code });
    const warn = (msg, code = 'format') => issue(msg, 'error', code);
    const advisory = (msg, code = 'warn') => issue(msg, 'warn', code);
    for (const k of REQUIRED) if (!fm[k]) warn(`missing frontmatter \`${k}\``, 'missing_fm');
    if (fm.key && !KEY_RE.test(fm.key)) warn(`invalid frontmatter \`key: ${fm.key}\` (expected 2-6 uppercase alphanumeric chars)`, 'invalid_key');
    if (fm.updated && !isIsoDate(fm.updated)) warn(`invalid \`updated\` date \`${fm.updated}\` (expected YYYY-MM-DD)`, 'invalid_date');
    const stages = KINDS[fm.kind] || [];
    if (!KINDS[fm.kind]) warn(`unknown kind \`${fm.kind}\` (known: ${Object.keys(KINDS).join(', ')})`, 'unknown_kind');
    if (fm.health && !HEALTH.includes(fm.health)) warn(`unknown health \`${fm.health}\``, 'unknown_health');
    const kindMeta = KIND_META[fm.kind] || { issueTypes: ['task'], defaultIssueType: 'task', views: ['sprint', 'backlog', 'timeline', 'activity', 'discussion', 'notes', 'pages', 'rules'] };
    const sprintItems = (fm.sprint_items || '').split(',').map(x => x.trim()).filter(Boolean);
    const sprintSize = fm.sprint_size ? Number(fm.sprint_size) : null;
    const maxSprint = cfg.sprints?.maxSize || 7;
    if (fm.sprint_start && !isIsoDate(fm.sprint_start)) warn(`invalid \`sprint_start\` date \`${fm.sprint_start}\``, 'invalid_sprint_dates');
    if (fm.sprint_end && !isIsoDate(fm.sprint_end)) warn(`invalid \`sprint_end\` date \`${fm.sprint_end}\``, 'invalid_sprint_dates');
    if (sprintSize !== null && (!Number.isInteger(sprintSize) || sprintSize < 1 || sprintSize > maxSprint)) warn(`\`sprint_size: ${fm.sprint_size}\` must be 1..${maxSprint}`, 'sprint_size_over_cap');
    if (sprintItems.length > maxSprint) warn(`\`sprint_items\` has ${sprintItems.length} items (max ${maxSprint})`, 'sprint_over_cap');

    const secs = splitBy(body, /^##\s+(.+?)\s*$/).filter(s => s.name);
    const sec = n => secs.find(s => s.name.toLowerCase() === n.toLowerCase());
    for (const n of SECTIONS) if (!sec(n)) warn(`missing section \`## ${n}\``);
    const md = n => { const s = sec(n); return s ? fixLinks(s.lines.join('\n').trim(), dir) : ''; };

    // ---- board
    const rows = []; let extra = [], hasPriorityCol = false, hasOwnerCol = false;
    const t = sec('Board') && table(sec('Board').lines);
    if (sec('Board') && !t) warn('`## Board` has no markdown table');
    if (t) {
      const head = t.head.map(h => clean(h));
      for (const c of ['id', 'item', 'stage', 'status']) if (!head.includes(c)) warn(`\`## Board\` has no \`${c}\` column`);
      const col = c => head.indexOf(c);
      hasPriorityCol = col('priority') >= 0;
      hasOwnerCol = col('owner') >= 0;
      const colAny = (...cs) => { for (const c of cs) { const i = head.indexOf(c); if (i >= 0) return i; } return -1; };
      extra = t.head.map((h, i) => [h, i]).filter(([, i]) => !KNOWN_BOARD_COLS.has(head[i]));
      const seen = new Set();
      for (const r of t.rows) {
        const g = (...cs) => { const ci = colAny(...cs); return ci >= 0 ? r[ci] || '' : ''; };
        const rawStatus = clean(g('status'));
        const hasType = col('type') >= 0, hasPrio = col('priority') >= 0, hasOwner = col('owner') >= 0;
        const rawType = clean(g('type')), rawPrio = clean(g('priority')), rawOwner = clean(g('owner'));
        const rawDue = g('due', 'date').trim();
        const due = (rawDue === '-' || rawDue === '') ? '—' : rawDue;
        const row = {
          id: g('id').replace(/[`*]/g, '').trim(),
          type: rawType || kindMeta.defaultIssueType || 'task',
          item: fixLinks(g('item'), dir),
          priority: rawPrio || 'p2',
          stage: clean(g('stage')),
          status: rawStatus,
          owner: rawOwner || (rawStatus === 'waiting' ? 'you' : 'agent'),
          due, date: due,
          next: fixLinks(g('next step', 'next'), dir),
          note: fixLinks(g('note'), dir),
          extra: extra.map(([, i]) => fixLinks(r[i] || '', dir)),
        };
        if (!row.id) warn(`board row "${row.item.slice(0, 40)}" has no ID`);
        else if (row.id === 'PROJECT') warn('board row ID `PROJECT` is reserved for the project-level discussion', 'reserved_id');
        else if (seen.has(row.id)) warn(`duplicate board ID \`${row.id}\``, 'duplicate_id');
        seen.add(row.id);
        if (!STATUSES.includes(row.status)) warn(`row ${row.id}: unknown status \`${g('status')}\``, 'invalid_status');
        if (stages.length && !stages.includes(row.stage)) warn(`row ${row.id}: stage \`${g('stage')}\` is not a ${fm.kind} stage (${stages.join(', ')})`, 'invalid_stage');
        if (hasType && rawType && !kindMeta.issueTypes.includes(rawType)) warn(`row ${row.id}: unknown type \`${rawType}\` for ${fm.kind}`, 'invalid_type');
        if (hasPrio && rawPrio && !PRIORITIES.includes(rawPrio)) warn(`row ${row.id}: unknown priority \`${rawPrio}\``, 'invalid_priority');
        if (hasOwner && rawOwner && !OWNERS.includes(rawOwner)) warn(`row ${row.id}: unknown owner \`${rawOwner}\``, 'invalid_owner');
        if (due && due !== '—' && !isIsoDate(due)) warn(`row ${row.id}: invalid date \`${due}\` (expected YYYY-MM-DD or —)`, 'invalid_due');
        rows.push(row);
      }
    }

    // ---- items
    const items = {};
    if (sec('Items')) {
      for (const blk of splitBy(sec('Items').lines.join('\n'), /^###\s+(.+?)\s*$/).filter(b => b.name)) {
        const iid = blk.name.split(/\s+[·—–-]\s+/)[0].replace(/[`*]/g, '').trim();
        const it = { id: iid, title: blk.name.slice(iid.length).replace(/^\s*[·—–-]\s*/, ''), docs: [], urls: [], cmds: [], copies: [], labels: [], depends: [], notes: [] };
        for (const line of blk.lines) {
          const kv = line.match(/^\s*[-*]\s+([a-z]+)\s*:\s*(.+)$/);
          if (!kv || !ITEM_KEYS.includes(kv[1])) { it.notes.push(line); continue; }
          const [, key, val] = kv;
          const raw = val.trim();
          const [label, value] = !RAW_ITEM_KEYS.has(key) && raw.includes(' | ') ? [raw.slice(0, raw.indexOf(' | ')).trim(), raw.slice(raw.indexOf(' | ') + 3).trim()] : ['', raw];
          const v = value.replace(/^`|`$/g, '');
          if (key === 'folder') { const f = fileRef(cfg, dir, v); if (!f.exists) warn(`item ${iid}: folder not found \`${v}\``); else it.folder = { ...f, files: listFolder(f.abs) }; }
          else if (key === 'play') { const f = fileRef(cfg, dir, v); if (!f.exists) warn(`item ${iid}: play file not found \`${v}\``); else it.play = f; }
          else if (key === 'kit') { const f = fileRef(cfg, dir, v); const k = f.exists && kitFields(f.abs); if (!k) warn(`item ${iid}: kit not found \`${v}\``); else it.kit = { ...f, ...k, top: fixLinks(k.top, path.dirname(f.abs)) }; }
          else if (key === 'doc') { const f = fileRef(cfg, dir, v); if (!f.exists) warn(`item ${iid}: doc not found \`${v}\``); it.docs.push({ label: label || path.basename(v), ...f }); }
          else if (key === 'url') it.urls.push({ label: label || 'Open', url: v });
          else if (key === 'cmd') it.cmds.push({ label: label || 'Run', cmd: v, full: /^cd\s/.test(v) ? v : `cd "${dir}" && ${v}` });
          else if (key === 'copy') it.copies.push({ label: label || 'Copy', text: v });
          else if (key === 'start') { if (!isIsoDate(v)) warn(`item ${iid}: invalid start date \`${v}\``, 'invalid_start'); else it.start = v; }
          else if (key === 'labels') it.labels = v.split(',').map(x => x.trim()).filter(Boolean);
          else if (key === 'epic') it.epic = v;
          else if (key === 'depends') it.depends = v.split(',').map(x => x.trim()).filter(Boolean);
          else if (key === 'points') { const n = Number(v); if (!Number.isFinite(n) || n < 0) warn(`item ${iid}: invalid points \`${v}\``, 'invalid_points'); else it.points = n; }
          else if (key === 'ask') it.ask = raw;
          else if (key === 'rec') it.rec = raw;
          else if (key === 'mins') { const n = Number(v); if (!Number.isFinite(n) || n <= 0) warn(`item ${iid}: invalid mins \`${v}\``, 'invalid_mins'); else it.mins = n; }
        }
        for (const dep of it.depends) if (!rows.some(r => r.id === dep)) advisory(`item \`${iid}\` depends on unknown row \`${dep}\``, 'missing_dep');
        it.notes = fixLinks(it.notes.join('\n').trim(), dir);
        // preview: explicit play, else newest video in the folder, else newest image
        const pick = re => it.folder?.files.find(f => re.test(f.name));
        const pv = it.play || pick(VIDEO) || pick(IMAGE);
        if (pv) it.preview = { abs: pv.abs, name: path.basename(pv.abs), type: VIDEO.test(pv.abs) ? 'video' : IMAGE.test(pv.abs) ? 'image' : /\.html?$/i.test(pv.abs) ? 'html' : 'file' };
        if (!rows.some(r => r.id === iid)) warn(`item \`${iid}\` has no matching board row`);
        items[iid] = it;
      }
    }

    // ---- rules + pages
    let rules = null;
    if (fm.rules) {
      const f = fileRef(cfg, dir, fm.rules);
      if (!f.exists) warn(`rules file not found \`${fm.rules}\``);
      else rules = { ...f, md: fixLinks((read(f.abs) || '').replace(/^---[\s\S]*?\n---\r?\n/, ''), path.dirname(f.abs)) };
    }
    const waiting = md('Waiting on you').split('\n').filter(l => /^\s*[-*]\s+/.test(l)).map(l => l.replace(/^\s*[-*]\s+/, '').trim())
      .filter(l => !/^(nothing|none|—|-)\.?$/i.test(l.replace(/[*_`]/g, '')));
    const counts = Object.fromEntries(STATUSES.map(s => [s, rows.filter(r => r.status === s).length]));
    if (fm.now && !rows.some(r => r.id === fm.now)) warn(`\`now: ${fm.now}\` is not a board ID`);

    const { events: threadEvents, badLines } = readThreadEvents(dir);
    if (badLines.length) warn(`corrupt JSONL line(s) in THREAD.jsonl: ${badLines.join(', ')}`, 'corrupt_thread');
    const thread = foldThread(threadEvents);
    const sprintSet = new Set(sprintItems);
    for (const sid of sprintItems) if (!rows.some(r => r.id === sid)) advisory(`\`sprint_items\` references unknown row \`${sid}\``, 'invalid_sprint_item');
    for (const row of rows) {
      const it = items[row.id];
      const th = thread[row.id] || [];
      row.start = it?.start || '';
      row.labels = it?.labels || [];
      row.epic = it?.epic || '';
      row.depends = it?.depends || [];
      row.points = it?.points ?? null;
      row.ask = it?.ask || '';
      row.rec = it?.rec || '';
      row.mins = it?.mins ?? null;
      row.primaryUrl = it?.urls?.[0] || null;
      row.inSprint = sprintSet.has(row.id);
      row.openComments = th.filter(c => c.state === 'open').length;
      row.commentCount = th.filter(c => c.kind !== 'edit').length;
    }
    const sprint = fm.sprint ? {
      number: Number(fm.sprint) || fm.sprint, start: fm.sprint_start || '', end: fm.sprint_end || '',
      goal: fm.sprint_goal || '', size: sprintSize || maxSprint, items: sprintItems,
    } : null;

    streams.push({
      id, ...fm, age: daysSince(fm.updated), stages, issueTypes: kindMeta.issueTypes, views: kindMeta.views, sprint,
      hasPriorityCol, hasOwnerCol,
      folder: relTo(cfg, dir), dirAbs: dir, statusAbs: file,
      rows, extraHead: extra.map(([h]) => h), items, waiting, counts, rules, pages: scanPages(cfg, dir), thread,
      waitMd: md('Waiting on you'), nowMd: md('Now'), nextMd: md('Next'), doneMd: md('Done recently'), linksMd: md('Links'),
    });
  }
  const rank = a => { const i = cfg.areas.indexOf(a); return i < 0 ? 99 : i; };
  streams.sort((a, b) => rank(a.area) - rank(b.area) || String(a.area || '').localeCompare(String(b.area || '')) || a.title.localeCompare(b.title));

  const data = {
    built: new Date().toISOString(), mode, roots: cfg.roots, streams, issues, STATUSES, PRIORITIES, OWNERS, KINDS: COMMENT_KINDS,
    schema: { kinds: KIND_META, sprints: cfg.sprints },
    activity: collectActivity(streams, { limit: 300 }),
    skills: collectSkills(cfg), url: `http://localhost:${cfg.port}/hub/`, canEditor: !!cfg.editor && cfg.editor !== 'none', token: TOKEN_PLACEHOLDER,
  };
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  const css = read(path.join(ENGINE, 'hub.css')), js = read(path.join(ENGINE, 'client.js'));
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">
<script>(function(){try{var t=localStorage.getItem('loopboard-theme');if(t==='light'||t==='dark')document.documentElement.dataset.theme=t;}catch(e){}})();</script>
<title>Loopboard</title><style>${css}</style></head><body>
<aside class="side" id="side"></aside><div class="shell"><header class="topbar" id="top"></header><div class="scroll" id="scroll"><div id="nav"></div><main id="main"></main></div></div>
<dialog id="cmdk" class="cmdk" aria-label="Command palette"></dialog>
<div id="lb"><img alt=""></div><div id="toast"></div><div id="sr-status" class="sr-only" aria-live="polite"></div>
<script id="data" type="application/json">${json}</script><script>${js}</script></body></html>`;
  const out = path.join(cfg.dataDir, 'index.html');
  if (opts.write !== false) { mkdirSync(cfg.dataDir, { recursive: true }); writeFileSync(out, html); }
  return { streams, issues, mode, out, html };
}

export function formatReport(res) {
  const nItems = res.streams.reduce((a, s) => a + Object.keys(s.items).length, 0), nRows = res.streams.reduce((a, s) => a + s.rows.length, 0);
  const lines = [`${res.streams.length} workstream(s) (${res.mode}) · ${nRows} board rows · ${nItems} detail pages · ${res.issues.length} format issue(s)`];
  for (const i of res.issues) lines.push(`  ! ${i.file}: ${i.msg.replace(/`/g, '')}`);
  lines.push(res.out);
  return lines.join('\n');
}
