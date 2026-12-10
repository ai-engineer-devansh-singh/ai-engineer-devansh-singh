// Refreshes the profile README visuals from live GitHub data.
// Runs in GitHub Actions (daily) or locally: GH_TOKEN=$(gh auth token) node .stats/update.mjs
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const USER = 'ai-engineer-devansh-singh';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const TOKEN = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
const PRIVATE_OK = process.env.PRIVATE_OK === '1'; // a personal token that can read private repos
if (!TOKEN) throw new Error('GH_TOKEN is required');

async function gql(query) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {Authorization: `bearer ${TOKEN}`, 'Content-Type': 'application/json', 'User-Agent': 'profile-stats'},
    body: JSON.stringify({query}),
  });
  const j = await res.json();
  if (!res.ok || j.errors) throw new Error('GraphQL failed: ' + JSON.stringify(j.errors || j).slice(0, 400));
  return j.data;
}

const prev = JSON.parse(fs.readFileSync(path.join(HERE, 'data.json'), 'utf8'));
const cards = JSON.parse(fs.readFileSync(path.join(HERE, 'cards.json'), 'utf8'));
const today = new Date().toISOString().slice(0, 10);

// 1. profile, calendar, totals
const main = (await gql(`{user(login:"${USER}"){createdAt
  publicRepos:repositories(ownerAffiliations:OWNER,privacy:PUBLIC){totalCount}
  contributionsCollection{totalPullRequestContributions restrictedContributionsCount
    totalRepositoriesWithContributedCommits
    contributionCalendar{totalContributions weeks{contributionDays{date contributionCount}}}}}}`)).user;
const cc = main.contributionsCollection;
const weeks = cc.contributionCalendar.weeks.map(w => w.contributionDays.map(d => d.contributionCount));
const dates = cc.contributionCalendar.weeks.map(w => w.contributionDays.map(d => d.date));
const days = cc.contributionCalendar.weeks.flatMap(w => w.contributionDays).filter(d => d.date <= today);
let longest = 0, run = 0;
for (const d of days) { run = d.contributionCount > 0 ? run + 1 : 0; longest = Math.max(longest, run); }
let current = 0;
for (const d of [...days].reverse()) { if (d.contributionCount > 0) current++; else break; }
const best = days.reduce((a, b) => (b.contributionCount > a.contributionCount ? b : a));

// 2. everything since joining (one query per calendar year)
const y0 = +main.createdAt.slice(0, 4), y1 = +today.slice(0, 4);
let q = '{user(login:"' + USER + '"){';
for (let y = y0; y <= y1; y++) q += `y${y}:contributionsCollection(from:"${y}-01-01T00:00:00Z",to:"${y}-12-31T23:59:59Z"){contributionCalendar{totalContributions}} `;
const yr = (await gql(q + '}}')).user;
let since = 0;
for (let y = y0; y <= y1; y++) since += yr['y' + y].contributionCalendar.totalContributions;

// 3. repos + languages. Private repos are only visible to a personal token; otherwise keep the last known values.
let repos = prev.repos, langs = prev.langs;
const publicNow = main.publicRepos.totalCount;
if (PRIVATE_OK) {
  const lang = new Map(); let total = 0, after = null;
  for (;;) {
    const r = (await gql(`{user(login:"${USER}"){repositories(first:100,ownerAffiliations:OWNER${after ? `,after:"${after}"` : ''}){totalCount pageInfo{hasNextPage endCursor}
      nodes{isFork languages(first:8,orderBy:{field:SIZE,direction:DESC}){edges{size node{name}}}}}}}`)).user.repositories;
    total = r.totalCount;
    for (const n of r.nodes) if (!n.isFork) for (const e of n.languages.edges) lang.set(e.node.name, (lang.get(e.node.name) || 0) + e.size);
    if (!r.pageInfo.hasNextPage) break; after = r.pageInfo.endCursor;
  }
  const sum = [...lang.values()].reduce((a, b) => a + b, 0);
  repos = total;
  langs = [...lang.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => [k, Math.round(1000 * v / sum) / 10]);
} else {
  repos = prev.repos + (publicNow - prev.public); // new public repos still counted
}
fs.writeFileSync(path.join(HERE, 'data.json'), JSON.stringify({repos, public: publicNow, langs}, null, 1) + '\n');

const GH = {
  total: cc.contributionCalendar.totalContributions, private: cc.restrictedContributionsCount,
  active: days.filter(d => d.contributionCount > 0).length, longest, current,
  repos, public: publicNow, reposCommitted: cc.totalRepositoriesWithContributedCommits,
  best: best.contributionCount, bestDate: best.date, prs: cc.totalPullRequestContributions,
  since, joined: main.createdAt.slice(0, 10), snap: today, weeks, dates, langs,
};

// 4. repo cards: language, stars and last push come from the API; copy and colours from cards.json
const LC = {Python: '#3572A5', TypeScript: '#3178C6', JavaScript: '#F1E05A', Rust: '#DEA584', 'Jupyter Notebook': '#DA5B0B', HTML: '#E34C26'};
const rq = '{' + cards.map((c, i) => `r${i}:repository(owner:"${USER}",name:"${c.n}"){pushedAt stargazerCount primaryLanguage{name}}`).join(' ') + '}';
const rd = await gql(rq);
const mon = iso => new Date(iso).toLocaleDateString('en-GB', {month: 'short', year: 'numeric', timeZone: 'UTC'});
const CARDS = cards.map((c, i) => {
  const r = rd['r' + i]; if (!r) throw new Error('repo not found: ' + c.n);
  const l = r.primaryLanguage?.name || 'Code';
  return {...c, l, lc: LC[l] || '#8d897d', u: mon(r.pushedAt), star: r.stargazerCount || 0};
});
fs.writeFileSync(path.join(HERE, 'data.js'), `window.GH=${JSON.stringify(GH)};window.CARDS=${JSON.stringify(CARDS)};`);

// 5. render
const CHROME = process.env.CHROME || ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(p => fs.existsSync(p));
if (!CHROME) throw new Error('Chrome not found; set CHROME');
function shot(scene, w, h, out, c = 0) {
  const url = `file://${path.join(HERE, 'r.html')}?s=${scene}&c=${c}`;
  const args = ['--headless=new', '--hide-scrollbars', '--force-device-scale-factor=1', `--window-size=${w},${h}`, '--virtual-time-budget=8000', '--disable-gpu', '--no-sandbox', `--screenshot=${path.join(ROOT, 'assets', out)}`, url];
  execFileSync(CHROME, args, {stdio: 'ignore'});
  if (!fs.existsSync(path.join(ROOT, 'assets', out))) throw new Error('render failed: ' + out);
}
shot('stats', 1600, 660, 'stats-v5.png');
shot('heat', 1600, 520, 'heat-v5.png');
shot('langs', 1600, 520, 'langs-v5.png');
cards.forEach((c, i) => shot('card', 780, 370, `card-${c.n}.png`, i));

// 6. bust GitHub's image cache: stamp the README image URLs with today's date
const stamp = today.replace(/-/g, '');
const rp = fs.existsSync(path.join(ROOT, 'README.md')) ? 'README.md' : 'readme.md';
let md = fs.readFileSync(path.join(ROOT, rp), 'utf8');
md = md.replace(/(assets\/(?:stats-v5|heat-v5|langs-v5|card-[A-Za-z0-9_.-]+?)\.png)(\?v=\d+)?/g, `$1?v=${stamp}`);
// keep the alt text in step with the numbers
const f = n => n.toLocaleString('en-US');
const setAlt = (file, alt) => { md = md.replace(new RegExp(`(<img src="assets/${file}[^"]*" alt=")[^"]*(")`), (_, a, b) => a + alt.replace(/"/g, '&quot;') + b); };
setAlt('stats-v5.png', `GitHub by the numbers: ${f(GH.total)} contributions in the last 12 months, ${f(GH.active)} active days, a ${GH.longest} day longest streak, ${GH.repos} repositories (${GH.public} public, ${GH.repos - GH.public} private). ${GH.reposCommitted} repos shipped code to, ${GH.best} contributions on the best day, ${GH.prs} pull requests, ${f(GH.since)} contributions since August 2025. Updated ${today}.`);
setAlt('heat-v5.png', `Contribution heatmap for the last 12 months, drawn in the five-colour palette. ${f(GH.total)} contributions, ${f(GH.private)} of them in private repos.`);
setAlt('langs-v5.png', `Languages by code volume: ${langs.map(([k, v]) => `${k.replace(' Notebook', '')} ${v}%`).join(', ')}.`);
fs.writeFileSync(path.join(ROOT, rp), md);
console.log('refreshed', today, {total: GH.total, active: GH.active, longest, repos, private_ok: PRIVATE_OK});
