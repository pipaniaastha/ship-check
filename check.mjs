#!/usr/bin/env node
// Ship Check: finds leftover mistakes in the visible text of live pages. No dependencies.
//
//   node check.mjs            crawl, print every result, write findings.json + index.html
//   node check.mjs --report   rebuild index.html from findings.json (no network)
//
// False alarm? Set "falseAlarm": true on it in findings.json, then run --report.
// The mark is kept on later crawls.
//
// Found something by hand? Add it to "findings" with "manual": true (and an optional "why").
// Manual findings are kept on later crawls until you delete them.
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const ORIGIN = 'https://ctaio.dev';
const FIRST = [`${ORIGIN}/en/ai-roi/`, `${ORIGIN}/en/ai-roi/calculator/`];
const EXTRA = 20;
const REPO = 'https://github.com/pipaniaastha/ship-check';
const AGENT = 'ShipCheck';
const DATA = new URL('findings.json', import.meta.url);
const PAGE = new URL('index.html', import.meta.url);

// ---------- polite, read-only fetching ----------
let gap = 1000;
let last = 0;
let robots = [];

async function getOnce(url) {
  const wait = last + gap - Date.now();
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  last = Date.now();
  return fetch(url, {
    redirect: 'manual',
    headers: { 'user-agent': `${AGENT}/1.0` },
    signal: AbortSignal.timeout(20000),
  });
}

async function get(url) {
  for (let hop = 0; hop < 5; hop++) {
    if (new URL(url).origin !== ORIGIN) throw new Error(`leaves the site: ${url}`);
    if (!allowed(url)) throw new Error('blocked by robots.txt');
    const res = await getOnce(url);
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      await res.body?.cancel();
      url = new URL(res.headers.get('location'), url).href;
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status}`);
    }
    return { url, type: res.headers.get('content-type') ?? '', body: await res.text() };
  }
  throw new Error('too many redirects');
}

export function parseRobots(txt) {
  const groups = [];
  let group = null, inAgents = false;
  for (const line of txt.split(/\r?\n/)) {
    const m = line.replace(/#.*/, '').match(/^\s*([\w-]+)\s*:\s*(.*?)\s*$/);
    if (!m) continue;
    const key = m[1].toLowerCase(), value = m[2];
    if (key === 'user-agent') {
      if (!inAgents) groups.push(group = { agents: [], rules: [], delay: 0 });
      group.agents.push(value.toLowerCase());
      inAgents = true;
      continue;
    }
    inAgents = false;
    if (!group) continue;
    if ((key === 'allow' || key === 'disallow') && value) group.rules.push({ allow: key === 'allow', path: value });
    if (key === 'crawl-delay') group.delay = Number(value) || 0;
  }
  const named = groups.filter(g => g.agents.includes(AGENT.toLowerCase()));
  const mine = named.length ? named : groups.filter(g => g.agents.includes('*'));
  return { rules: mine.flatMap(g => g.rules), delay: Math.max(0, ...mine.map(g => g.delay)) };
}

export function allowed(url, rules = robots) {
  const { pathname, search } = new URL(url);
  let best = { allow: true, path: '' };
  for (const r of rules) {
    const source = r.path.replace(/[.+?^{}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\$(?!$)/g, '\\$');
    if (!new RegExp('^' + source).test(pathname + search)) continue;
    if (r.path.length > best.path.length || (r.path.length === best.path.length && r.allow)) best = r;
  }
  return best.allow;
}

// ---------- HTML to visible text ----------
const SKIP = new Set(['script', 'style', 'pre', 'code', 'noscript', 'title', 'iframe', 'object']);
const RAW = new Set(['script', 'style', 'title', 'textarea', 'iframe', 'noscript']);
const VOID = new Set('area base br col embed hr img input link meta source track wbr'.split(' '));
const INLINE = new Set('a abbr b bdi bdo cite data dfn em font i ins kbd mark q s samp slot small span strong sub sup time u var wbr'.split(' '));
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', bsol: '\\', lcub: '{', rcub: '}', mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };

const decode = s => s.replace(/&(?:#x([\da-f]+)|#(\d+)|([a-z]+));/gi, (all, hex, dec, name) => {
  if (name) return NAMED[name] ?? all;
  const n = hex ? parseInt(hex, 16) : Number(dec);
  return n <= 0x10ffff ? String.fromCodePoint(n) : all;
});

function attrs(src) {
  const out = {};
  for (const m of src.matchAll(/([^\s=/"'>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
    out[m[1].toLowerCase()] ??= decode(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return out;
}

export function readPage(html) {
  let text = '', title = null, description = null, pos = 0;
  const hidden = []; // stack of open tags inside the outermost hidden element
  const token = /<!--[\s\S]*?-->|<![^>]*>|<(\/?)([a-z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/gi;
  const add = s => { if (!hidden.length) text += decode(s).replace(/\s+/g, ' '); };

  for (let m; (m = token.exec(html));) {
    add(html.slice(pos, m.index));
    pos = token.lastIndex;
    if (!m[2]) continue;
    const tag = m[2].toLowerCase();
    const closing = m[1] === '/';
    const a = closing ? {} : attrs(m[3]);

    if (tag === 'meta' && a.name?.toLowerCase() === 'description') description ??= (a.content ?? '').trim();
    const breaks = !INLINE.has(tag);
    if (breaks && !hidden.length) text += tag === 'code' ? '\uFFFC' : '\n';

    if (closing) {
      const i = hidden.lastIndexOf(tag);
      if (i >= 0) hidden.length = i;
      continue;
    }
    if (VOID.has(tag)) continue;

    const isHidden = SKIP.has(tag) || 'hidden' in a || /display\s*:\s*none|visibility\s*:\s*hidden/i.test(a.style ?? '')
      || (tag === 'template' && !('shadowrootmode' in a));
    if (RAW.has(tag)) { // contents are not markup: jump to the closing tag
      const end = html.slice(pos).search(new RegExp(`</${tag}[\\s>]`, 'i'));
      const stop = end < 0 ? html.length : pos + end;
      if (tag === 'title') title ??= decode(html.slice(pos, stop)).trim();
      if (!isHidden) add(html.slice(pos, stop));
      pos = token.lastIndex = stop;
      if (isHidden && end >= 0 && hidden.length === 0) hidden.push(tag);
      continue;
    }
    if (hidden.length || isHidden) {
      if (!/\/\s*$/.test(m[3])) hidden.push(tag);
    }
  }
  add(html.slice(pos));
  return { title, description, lines: text.split('\n').map(l => l.replace(/ +/g, ' ').trim()).filter(Boolean) };
}

// ---------- the checks ----------
const unescapeJs = s => s
  .replace(/\\u\{([\da-f]{1,6})\}|\\u([\da-f]{4})|\\x([\da-f]{2})/gi, (all, a, b, c) => {
    const n = parseInt(a ?? b ?? c, 16);
    return n <= 0x10ffff ? String.fromCodePoint(n) : all;
  });
const UNITS = 'seconds|minutes|hours|days|weeks|months|quarters|years|people|users|employees|engineers|developers|items|results|pages|steps|questions|articles|jobs|roles|companies|tools|seats|reviews|comments|votes|points|times';

const RULES = [
  { type: 'Raw escape code', severity: 'High', re: /\\u\{[\da-f]{1,6}\}|\\u[\da-f]{4}|\\x[\da-f]{2}/gi,
    fix: s => `Show the real character: “${unescapeJs(s)}”` },
  { type: 'Raw escape code', severity: 'High', re: /&(?:amp|lt|gt|quot|apos|nbsp|mdash|ndash|hellip|[lr][sd]quo|#\d+|#x[\da-f]+);/gi,
    fix: s => `Show the real character: “${decode(s)}”` },
  { type: 'Broken value', severity: 'High', re: /\[object \w+\]/g, fix: () => 'Print the field you meant, not the whole object.' },
  { type: 'Broken value', severity: 'High', re: /\bNaN\b/g, fix: () => 'Show a real number, or a dash when there is no data.' },
  { type: 'Broken value', severity: 'High', re: /\bundefined\b/g,
    // Inside a sentence it may just be the English word, so rate it low for a human to judge.
    rate: (line, i) => /[a-z]{2,}[,;]? $/i.test(line.slice(0, i)) || /^undefined [a-z]{2,}/.test(line.slice(i)) ? 'Low' : 'High',
    fix: () => 'Fill in the missing value, or hide this line. Fine if the English word is meant.' },
  { type: 'Unfilled placeholder', severity: 'High', re: /\{\{[^{}]*\}\}/g, fix: s => `Replace ${s.match(/\{\{[^{}]*\}\}/)?.[0] ?? 'the placeholder'} with real content.` },
  { type: 'Internal note', severity: 'Medium',
    re: /\bSEO[- ](?:indexable|fallback|only|text)\b|\b(?:no-?js|static|server-rendered|crawler) fallback\b|\bfallback (?:content|text|copy)\b|\bTODO\b|\bFIXME\b|\bTKTK\b|\blorem ipsum\b|\bplaceholder (?:text|copy)\b/gi,
    fix: () => 'Remove the note, or reword it for readers.' },
  { type: 'Grammar', severity: 'Low', re: new RegExp(`(?<![\\d.,:/$€£–—-]\\s?)\\b1 (?:${UNITS})\\b`, 'gi'),
    fix: s => `Use the singular: “${s.replace(/\b1 (\w+)/, (_, w) => '1 ' + singular(w))}”` },
];
const singular = w => /^people$/i.test(w) ? 'person' : w.replace(/ies$/i, 'y').replace(/s$/i, '');

function snippet(line, i, len) {
  let a = Math.max(0, i - 60), b = Math.min(line.length, i + len + 60);
  if (a) a = Math.min(i, line.indexOf(' ', a) + 1);
  if (b < line.length) b = Math.max(i + len, line.lastIndexOf(' ', b));
  return { text: line.slice(a, b).replaceAll('\uFFFC', '…').trim(), end: b };
}

export function checkPage(url, html) {
  const { title, description, lines } = readPage(html);
  const found = [];
  const add = f => {
    const same = found.find(x => x.type === f.type && x.text === f.text);
    if (same) same.count++;
    else found.push({ url, ...f, count: 1, falseAlarm: false });
  };
  if (!title) add({ type: 'Missing title', severity: 'High', text: '(no page title)', fix: 'Add a short, unique <title>.' });
  if (!description) add({ type: 'Missing description', severity: 'Medium', text: '(no meta description)', fix: 'Add a one or two sentence meta description.' });
  for (const line of lines) {
    for (const r of RULES) {
      let covered = -1; // several hits inside one snippet are one issue
      for (const m of line.matchAll(r.re)) {
        if (m.index < covered) continue;
        const { text, end } = snippet(line, m.index, m[0].length);
        covered = end;
        add({ type: r.type, severity: r.rate?.(line, m.index) ?? r.severity, text, fix: r.fix(r.type === 'Grammar' ? m[0] : text) });
      }
    }
  }
  return found;
}

// ---------- report ----------
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const path = u => new URL(u).pathname;
const RANK = { High: 0, Medium: 1, Low: 2 };

function render({ checkedAt, pages, skipped, findings }) {
  const live = findings.filter(f => !f.falseAlarm).sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  const n = live.length;
  const codes = live.filter(f => f.type === 'Raw escape code').length;
  const affected = new Set(live.map(f => f.url)).size;
  const date = new Date(checkedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  const rows = live.map(f => `<tr>
<td data-label="Page"><a href="${esc(f.url)}">${esc(path(f.url))}</a></td>
<td data-label="Exact text"><q>${esc(f.text)}</q><small>${esc(f.type)}${f.count > 1 ? `, appears ${f.count} times` : ''}</small>${f.why ? `<small>${esc(f.why)}</small>` : ''}</td>
<td data-label="Suggested fix">${esc(f.fix)}</td>
<td data-label="Severity"><span class="sev ${f.severity.toLowerCase()}">${f.severity}</span></td>
</tr>`).join('\n');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ship Check report</title>
<meta name="description" content="Small mistakes found on live web pages, with a suggested fix for each.">
<style>
:root { color-scheme: dark; --bg: #0b1730; --panel: #13233f; --line: #2a3d60; --text: #edf2fb; --soft: #afbdd6; --orange: #ff9340; }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 16px/1.5 system-ui, sans-serif; }
main { max-width: 1100px; margin: 0 auto; padding: 40px 20px 64px; }
h1 { margin: 0 0 8px; font-size: 2.2rem; line-height: 1.15; }
p { margin: 0; color: var(--soft); max-width: 62ch; }
a { color: var(--orange); overflow-wrap: anywhere; }
a:focus-visible, summary:focus-visible { outline: 2px solid var(--orange); outline-offset: 3px; }
.totals { display: flex; flex-wrap: wrap; gap: 12px 48px; margin: 28px 0 32px; }
.totals div { display: flex; flex-direction: column-reverse; }
.totals dt { color: var(--soft); }
.totals dd { margin: 0; font-size: 3rem; font-weight: 700; line-height: 1.1; color: var(--orange); }
table { width: 100%; border-collapse: collapse; background: var(--panel); }
th, td { padding: 14px 16px; text-align: left; vertical-align: top; border-bottom: 1px solid var(--line); }
th { color: var(--soft); font-size: .9rem; }
td { overflow-wrap: anywhere; }
td:first-child { width: 24%; } td:nth-child(2) { width: 36%; }
q { quotes: none; font-family: ui-monospace, Consolas, monospace; font-size: .92rem; }
small { display: block; margin-top: 4px; color: var(--soft); }
.tip { margin-top: 10px; color: var(--text); }
.sev { font-weight: 700; white-space: nowrap; } .high { color: var(--orange); } .medium { color: #ffd08a; } .low { color: var(--soft); }
details { margin-top: 28px; } summary { cursor: pointer; } li { margin: 4px 0; }
.note { margin-top: 28px; font-size: .92rem; }
@media (max-width: 700px) {
  h1 { font-size: 1.8rem; }
  table, tbody, tr, td { display: block; width: auto !important; }
  thead { position: absolute; clip-path: inset(50%); height: 1px; overflow: hidden; }
  table { background: none; }
  tr { background: var(--panel); margin-bottom: 14px; padding: 8px 0; border-radius: 8px; }
  td { border: 0; padding: 6px 16px; }
  td::before { content: attr(data-label); display: block; color: var(--soft); font-size: .82rem; }
}
</style>
</head>
<body>
<main>
<h1>Ship Check</h1>
<p>${n ? 'Good pages pick up little mistakes on the way out the door. Here is what we spotted on pages from ctaio.dev, and how to tidy each one up.' : 'Nothing to tidy up on these pages from ctaio.dev. Nice work!'}</p>
${codes > 1 ? `<p class="tip">All ${codes} broken codes look like the same escaping bug, so one fix may clear them all.</p>` : ''}
<dl class="totals">
<div><dt>pages checked</dt><dd>${pages.length}</dd></div>
<div><dt>${n === 1 ? 'issue' : 'issues'} found</dt><dd>${n}</dd></div>
<div><dt>${affected === 1 ? 'page needs' : 'pages need'} a fix</dt><dd>${affected}</dd></div>
</dl>
${n ? `<table>
<thead><tr><th>Page</th><th>Exact text</th><th>Suggested fix</th><th>Severity</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>` : ''}
<details><summary>See all ${pages.length} pages we checked</summary>
<ul>${pages.map(u => `<li><a href="${esc(u)}">${esc(path(u))}</a></li>`).join('')}</ul></details>
${skipped.length ? `<details><summary>Pages we could not check (${skipped.length})</summary><ul>${skipped.map(s => `<li>${esc(path(s.url))}: ${esc(s.reason)}</li>`).join('')}</ul></details>` : ''}
<p class="note">Checked on ${date}. We read the text each page is served with, so anything that only appears after a script runs is not covered.</p>
<p class="note"><a href="${REPO}">See Ship Check on GitHub</a></p>
</main>
</body>
</html>
`;
}

// ---------- run ----------
const locs = xml => [...xml.matchAll(/<loc>\s*(.*?)\s*<\/loc>/g)].map(m => decode(m[1]));

async function crawl() {
  const res = await getOnce(`${ORIGIN}/robots.txt`);
  // 4xx means no rules; anything else unexpected means we should not crawl.
  if (!res.ok && !(res.status >= 400 && res.status < 500)) throw new Error(`robots.txt: HTTP ${res.status}, stopping to be safe`);
  const robotsTxt = res.ok ? await res.text() : '';
  const parsed = parseRobots(robotsTxt);
  robots = parsed.rules;
  gap = Math.max(gap, parsed.delay * 1000);

  const maps = [...robotsTxt.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map(m => m[1]);
  if (!maps.length) maps.push(`${ORIGIN}/sitemap.xml`);
  const urls = new Set();
  for (let i = 0; i < maps.length && i < 20; i++) {
    const { body } = await get(maps[i]);
    if (/<sitemapindex/i.test(body)) maps.push(...locs(body));
    else locs(body).forEach(u => urls.add(u));
  }
  const english = [...urls].filter(u => u.startsWith(`${ORIGIN}/en/`) && !FIRST.includes(u) && allowed(u));
  // Spread the sample across the sitemap so different sections and templates get a look.
  const step = Math.max(1, english.length / EXTRA);
  const queue = [...FIRST, ...Array.from({ length: Math.min(EXTRA, english.length) }, (_, i) => english[Math.floor(i * step)])];

  const old = await readFile(DATA, 'utf8').then(JSON.parse, e => { if (e.code === 'ENOENT') return { findings: [] }; throw e; });
  const key = f => [f.url, f.type, f.text].join('\n');
  const dismissed = new Set(old.findings.filter(f => f.falseAlarm).map(key));
  const report = { checkedAt: new Date().toISOString(), pages: [], skipped: [], findings: [] };
  for (const url of queue) {
    try {
      const page = await get(url);
      if (!page.type.includes('html')) throw new Error('not an HTML page');
      const found = checkPage(url, page.body);
      found.forEach(f => { f.falseAlarm = dismissed.has(key(f)); });
      report.pages.push(url);
      report.findings.push(...found);
      console.log(`${String(found.length).padStart(3)}  ${path(url)}`);
    } catch (e) {
      report.skipped.push({ url, reason: e.message });
      console.log(`  -  ${path(url)} (skipped: ${e.message})`);
    }
  }
  report.findings.push(...old.findings.filter(f => f.manual));
  report.findings.forEach((f, i) => { f.id = i + 1; });
  await writeFile(DATA, JSON.stringify(report, null, 2) + '\n');
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = process.argv.includes('--report') ? JSON.parse(await readFile(DATA, 'utf8')) : await crawl();
  for (const f of report.findings) {
    console.log(`\n#${f.id} [${f.severity}] ${f.type}${f.count > 1 ? ` x${f.count}` : ''}${f.falseAlarm ? ' (false alarm, hidden)' : ''}\n   ${path(f.url)}\n   text: ${f.text}${f.why ? `\n   why:  ${f.why}` : ''}\n   fix:  ${f.fix}`);
  }
  await writeFile(PAGE, render(report));
  const shown = report.findings.filter(f => !f.falseAlarm).length;
  console.log(`\n${report.pages.length} pages checked, ${shown} issues in index.html, ${report.skipped.length} pages skipped.`);
}
