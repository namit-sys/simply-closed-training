import { buildIndex, search, systemPrompt, userPrompt, fmt } from './lib/search.js';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const STATES = ['Florida', 'Texas', 'Pennsylvania'];
const PASS = 0.8;          // pass mark
const MAX_TRIES = 3;       // tries per chapter before the answer is shown
const SUPABASE_ESM = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm';

let VIDEOS = [], BYID = {}, INDEX = null, CFG = { embedVideos: false }, SOURCES = {};
let store = null, profile = null, sb = null;
let attempts = [], myAnswers = [];
let quiz = null, current = null, pendingSeek = null, chatHist = [], adminSel = null, adminCache = null;

/* ---------------- boot ---------------- */
boot().catch(e => { $('main').innerHTML = `<div class="center"><h2>Something went wrong</h2><p class="muted">${esc(e.message || e)}</p></div>`; });

async function boot() {
  // Videos can be embedded anywhere except inside a Claude-hosted preview.
  CFG.embedVideos = !window.claude;
  try {
    const r = await fetch('api/config', { cache: 'no-store' });
    if (r.ok && (r.headers.get('content-type') || '').includes('json')) CFG = await r.json();
  } catch { /* preview / static hosting */ }

  const res = await fetch('data.json');
  VIDEOS = (await res.json()).videos;
  for (const v of VIDEOS) BYID[v.id] = v;
  INDEX = buildIndex(VIDEOS);
  try { const r = await fetch('video-sources.json'); if (r.ok) SOURCES = await r.json(); } catch { }

  if (CFG.supabaseUrl && CFG.supabaseAnonKey) {
    const { createClient } = await import(SUPABASE_ESM);
    sb = createClient(CFG.supabaseUrl, CFG.supabaseAnonKey);
    sb.auth.onAuthStateChange((ev) => { if (ev === 'PASSWORD_RECOVERY') renderNewPassword(); });
    const { data } = await sb.auth.getSession();
    if (!data.session) return renderAuth();
    await enterCloud(data.session.user);
  } else {
    store = localStore();
    profile = await store.getProfile();
  }
  await afterLogin();
}

async function enterCloud(user) {
  store = cloudStore(sb, user);
  profile = await store.getProfile();
  if (!profile) {
    const m = user.user_metadata || {};
    profile = await store.saveProfile({ full_name: m.full_name || '', state: m.state || '', company: m.company || '' });
  }
}

async function afterLogin() {
  await refreshMine();
  addEventListener('hashchange', route);
  $('chatbtn').hidden = false;
  route();
}

async function refreshMine() {
  if (!store || !profile) return;
  [attempts, myAnswers] = await Promise.all([store.myAttempts(), store.myAnswers()]);
}

/* ---------------- storage: this browser (preview) ---------------- */
function localStore() {
  const K = 'sc-training-v1';
  let mem = { profile: null, attempts: [], answers: [], chats: [] };
  try { const s = localStorage.getItem(K); if (s) mem = { ...mem, ...JSON.parse(s) }; } catch { }
  const save = () => { try { localStorage.setItem(K, JSON.stringify(mem)); } catch { } };
  const now = () => new Date().toISOString();
  return {
    mode: 'local',
    async getProfile() { return mem.profile; },
    async saveProfile(p) { mem.profile = { full_name: 'You (preview)', email: 'this browser', company: '', ...mem.profile, ...p, id: 'local', role: 'admin' }; save(); return mem.profile; },
    async startAttempt(v) { const a = { id: 'a' + Date.now(), user_id: 'local', video_id: v.id, video_title: v.title, score: 0, total: 0, passed: false, started_at: now() }; mem.attempts.push(a); save(); return a.id; },
    async saveAnswer(x) { mem.answers.push({ ...x, user_id: 'local', created_at: now() }); save(); },
    async finishAttempt(id, patch) { const a = mem.attempts.find(a => a.id === id); if (a) Object.assign(a, patch, { completed_at: now() }); save(); },
    async myAttempts() { return mem.attempts.filter(a => a.completed_at); },
    async myAnswers() { return mem.answers; },
    async logChat(q, from) { mem.chats.push({ user_id: 'local', question: q, answered_from: from, created_at: now() }); save(); },
    async adminData() { return { profiles: mem.profile ? [mem.profile] : [], attempts: mem.attempts.filter(a => a.completed_at), answers: mem.answers, chats: [...mem.chats].reverse() }; },
    async signOut() { }
  };
}

/* ---------------- storage: Supabase (deployed) ---------------- */
function cloudStore(sb, user) {
  const all = async (table, cols, mod = q => q) => {
    const out = [];
    for (let i = 0; ; i += 1000) {
      const { data, error } = await mod(sb.from(table).select(cols)).range(i, i + 999);
      if (error) throw error;
      out.push(...data);
      if (data.length < 1000) return out;
    }
  };
  return {
    mode: 'cloud',
    async getProfile() { const { data } = await sb.from('profiles').select('*').eq('id', user.id).maybeSingle(); return data; },
    async saveProfile(p) {
      const row = { id: user.id, email: user.email, ...p }; delete row.role; delete row.created_at;
      const { data, error } = await sb.from('profiles').upsert(row).select().single();
      if (error) throw error; return data;
    },
    async startAttempt(v) {
      const { data, error } = await sb.from('quiz_attempts').insert({ user_id: user.id, video_id: v.id, video_title: v.title }).select('id').single();
      if (error) throw error; return data.id;
    },
    async saveAnswer(x) { await sb.from('answers').insert({ ...x, user_id: user.id }); },
    async finishAttempt(id, patch) { await sb.from('quiz_attempts').update({ ...patch, completed_at: new Date().toISOString() }).eq('id', id); },
    async myAttempts() { return all('quiz_attempts', '*', q => q.eq('user_id', user.id).not('completed_at', 'is', null)); },
    async myAnswers() { return all('answers', 'video_id,question_id,segment_id,correct,try_no,attempt_id,created_at', q => q.eq('user_id', user.id)); },
    async logChat(q, from) { await sb.from('chat_logs').insert({ user_id: user.id, question: q.slice(0, 1000), answered_from: from }); },
    async adminData() {
      const [profiles, att, answers, chats] = await Promise.all([
        all('profiles', '*'),
        all('quiz_attempts', '*', q => q.not('completed_at', 'is', null)),
        all('answers', 'user_id,video_id,question_id,segment_id,question,correct,try_no,created_at'),
        sb.from('chat_logs').select('*').order('created_at', { ascending: false }).limit(300).then(r => r.data || [])
      ]);
      return { profiles, attempts: att, answers, chats };
    },
    async token() { const { data } = await sb.auth.getSession(); return data.session?.access_token; },
    async signOut() { await sb.auth.signOut(); location.hash = '#home'; location.reload(); }
  };
}

/* ---------------- helpers ---------------- */
const myVideos = () => VIDEOS.filter(v => v.state === 'All' || v.state === profile?.state);
const isAdmin = () => profile?.role === 'admin';
const shuffle = a => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const pick = a => a[Math.floor(Math.random() * a.length)];
const pct = x => Math.round(x * 100) + '%';
const segAt = (v, t) => v.segments.find(s => t >= s.start && t < s.end);
const shortTitle = t => t.length > 34 ? t.slice(0, 32) + '…' : t;
const when = d => d ? new Date(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '—';

function progressMap(list = attempts) {
  const m = {};
  for (const a of list) {
    const p = m[a.video_id] ||= { best: 0, passed: false, count: 0, last: '' };
    p.best = Math.max(p.best, a.total ? a.score / a.total : 0);
    p.passed ||= !!a.passed; p.count++;
    if ((a.completed_at || '') > p.last) p.last = a.completed_at;
  }
  return m;
}

function missedSegs(videoId) {
  const last = attempts.filter(a => a.video_id === videoId).sort((a, b) => (b.completed_at || '').localeCompare(a.completed_at || ''))[0];
  if (!last) return new Set();
  return new Set(myAnswers.filter(x => x.attempt_id === last.id && !x.correct).map(x => x.segment_id));
}

/* ---------------- routing + nav ---------------- */
function route() {
  const h = location.hash.slice(1);
  quiz = h === 'v-' + current?.id ? quiz : null;
  if (!profile?.state || h === 'state') return renderState();
  if (h.startsWith('v-') && BYID[h.slice(2)]) return renderLesson(BYID[h.slice(2)]);
  if (h === 'admin' && isAdmin()) return renderAdmin();
  current = null;
  renderHome();
}

function nav(active) {
  const items = [['home', 'Modules']];
  if (isAdmin()) items.push(['admin', 'Admin']);
  $('nav').innerHTML = items.map(([h, l]) => `<a href="#${h}" class="${active === h ? 'on' : ''}">${l}</a>`).join('') +
    (profile?.state ? `<a href="#state" class="pill" title="Change state">${esc(profile.state)}</a>` : '') +
    (store?.mode === 'cloud' ? `<button id="signout">Sign out</button>` : '');
  $('signout')?.addEventListener('click', () => store.signOut());
  $('chatstate').textContent = profile?.state || '';
}

/* ---------------- auth (deployed only) ---------------- */
function renderAuth(mode = 'in', msg = '') {
  $('nav').innerHTML = '';
  const up = mode === 'up';
  $('main').innerHTML = `<div class="center">
    <h1>${up ? 'Create your account' : 'Sign in'}</h1>
    <p class="muted">${up ? 'Pick your state so you see the right training.' : 'Welcome back to Simply Closed TC Training.'}</p>
    ${msg ? `<p class="note">${esc(msg)}</p>` : ''}
    <form id="authf">
      ${up ? `<label for="a-name">Full name</label><input id="a-name" required autocomplete="name">` : ''}
      <label for="a-email">Email</label><input id="a-email" type="email" required autocomplete="email">
      <label for="a-pass">Password</label><input id="a-pass" type="password" required minlength="8" autocomplete="${up ? 'new-password' : 'current-password'}">
      ${up ? `<label for="a-state">State you work in</label><select id="a-state" required><option value="">Choose…</option>${STATES.map(s => `<option>${s}</option>`).join('')}</select>
      <label for="a-co">Company or brokerage (optional)</label><input id="a-co" autocomplete="organization">` : ''}
      <div class="row" style="margin-top:18px"><button class="btn em">${up ? 'Create account' : 'Sign in'}</button>
      <button type="button" class="btn ghost" id="a-switch">${up ? 'I have an account' : 'Create an account'}</button></div>
      ${up ? '' : `<p class="small"><a href="#" id="a-forgot">Forgot password?</a></p>`}
    </form></div>`;
  $('a-switch').onclick = () => renderAuth(up ? 'in' : 'up');
  $('a-forgot')?.addEventListener('click', async e => {
    e.preventDefault();
    const email = $('a-email').value.trim();
    if (!email) return renderAuth('in', 'Type your email first, then click "Forgot password?".');
    await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname });
    renderAuth('in', 'Check your email for a link to reset your password.');
  });
  $('authf').onsubmit = async e => {
    e.preventDefault();
    const email = $('a-email').value.trim(), password = $('a-pass').value;
    try {
      if (up) {
        const { data, error } = await sb.auth.signUp({ email, password, options: { emailRedirectTo: location.origin + location.pathname, data: { full_name: $('a-name').value.trim(), state: $('a-state').value, company: $('a-co').value.trim() } } });
        if (error) throw error;
        if (!data.session) return renderAuth('in', 'Account created. Check your email to confirm it, then sign in.');
        await enterCloud(data.session.user);
      } else {
        const { data, error } = await sb.auth.signInWithPassword({ email, password });
        if (error) throw error;
        await enterCloud(data.user);
      }
      await afterLogin();
    } catch (err) { renderAuth(mode, err.message || 'Could not sign in.'); }
  };
}

function renderNewPassword() {
  $('main').innerHTML = `<div class="center"><h1>Set a new password</h1>
    <form id="npf"><label for="np">New password</label><input id="np" type="password" minlength="8" required autocomplete="new-password">
    <div class="row" style="margin-top:18px"><button class="btn em">Save password</button></div></form></div>`;
  $('npf').onsubmit = async e => {
    e.preventDefault();
    const { error } = await sb.auth.updateUser({ password: $('np').value });
    if (error) return alertBox(error.message);
    location.hash = '#home'; location.reload();
  };
}
const alertBox = m => { const p = document.createElement('p'); p.className = 'note'; p.textContent = m; $('main').querySelector('.center')?.prepend(p); };

/* ---------------- state picker ---------------- */
function renderState() {
  nav('state');
  const cnt = s => VIDEOS.filter(v => v.state === s).length;
  const general = cnt('All');
  $('main').innerHTML = `<div class="center" style="max-width:720px">
    <h1>Which state do you work in?</h1>
    <p class="muted">You'll get that state's trainings plus the ${general} general modules everyone takes. You can change this later.</p>
    ${store.mode === 'local' && !profile ? `<label for="s-name">Your name</label><input id="s-name" autocomplete="name" placeholder="So your results show your name">` : ''}
    <div class="states">${STATES.map(s => `<button data-s="${s}" class="${profile?.state === s ? 'on' : ''}">${s}<br><span class="small muted">${cnt(s)} state modules</span></button>`).join('')}</div>
  </div>`;
  $('main').querySelectorAll('[data-s]').forEach(b => b.onclick = async () => {
    const patch = { state: b.dataset.s };
    const n = $('s-name')?.value.trim(); if (n) patch.full_name = n;
    profile = await store.saveProfile(patch);
    location.hash = '#home'; route();
  });
}

/* ---------------- home ---------------- */
function renderHome() {
  nav('home');
  const vids = myVideos(), pm = progressMap();
  const passed = vids.filter(v => pm[v.id]?.passed).length;
  const scored = vids.filter(v => pm[v.id]);
  const avg = scored.length ? scored.reduce((a, v) => a + pm[v.id].best, 0) / scored.length : 0;
  const next = vids.find(v => !pm[v.id]?.passed);
  const groups = [];
  const brokers = [...new Set(vids.filter(v => v.state !== 'All').map(v => v.broker))];
  for (const b of brokers) groups.push([`${profile.state} · ${b}`, vids.filter(v => v.state !== 'All' && v.broker === b)]);
  groups.push(['General · all states', vids.filter(v => v.state === 'All')]);

  $('main').innerHTML = `
  <section class="hero"><div class="wrap">
    <div>
      <h1>${esc(profile.full_name ? profile.full_name.split(' ')[0] + ', your' : 'Your')} ${esc(profile.state)} training</h1>
      <p>Watch each video, then take its quiz. Miss a question and you'll jump straight to the part of the video that explains it, then get a fresh question on the same idea.</p>
      ${next ? `<p style="margin-top:18px"><a class="btn pink" style="display:inline-block;text-decoration:none;padding:12px 18px;border-radius:10px" href="#v-${next.id}">${pm[next.id] ? 'Retake' : 'Start'}: ${esc(next.title)}</a></p>` : `<p style="margin-top:18px"><b>Every module passed. Nice work.</b></p>`}
    </div>
    <div>
      <div class="bigfig">${passed}<span style="font-size:.45em;opacity:.8"> / ${vids.length}</span></div>
      <div style="font-weight:700;margin:4px 0 10px">modules passed</div>
      <div class="bar"><b style="width:${vids.length ? passed / vids.length * 100 : 0}%"></b></div>
      <div class="stats"><span>Average best score ${scored.length ? pct(avg) : '—'}</span><span>Pass mark ${pct(PASS)}</span></div>
    </div>
  </div></section>
  <div class="wrap">
    ${store.mode === 'local' ? `<p class="note">Preview mode: progress is saved in this browser only, and videos don't load. In the live app every video plays inside the page, everyone signs in, and results go to the admin view.</p>` : ''}
    ${groups.map(([name, list]) => `<section class="group"><h2>${esc(name)} <span class="small muted">${list.length} modules</span></h2>
      <div class="mods">${list.map(v => modCard(v, pm[v.id])).join('')}</div></section>`).join('')}
    <div style="height:60px"></div>
  </div>`;
}

function modCard(v, p) {
  const status = !p ? `<span class="tag">Not started</span>` : p.passed ? `<span class="tag ok">Passed · ${pct(p.best)}</span>` : `<span class="tag warn">Best ${pct(p.best)} · retake</span>`;
  return `<a class="mod" href="#v-${v.id}"><h3>${esc(v.title)}</h3>
    ${v.objective ? `<p>${esc(v.objective)}</p>` : ''}
    <div class="meta">${status}<span>${Math.round(v.duration / 60)} min</span><span>${v.segments.length} chapters</span></div></a>`;
}

/* ---------------- lesson ---------------- */
function renderLesson(v) {
  nav('home');
  if (current?.id !== v.id) quiz = null;
  current = v;
  const p = progressMap()[v.id];
  const missed = missedSegs(v.id);
  $('main').innerHTML = `<div class="wrap lesson">
    <div>
      <p class="small"><a href="#home">← All modules</a></p>
      <div class="player" id="player"></div>
      <h2 style="margin-top:18px">${esc(v.title)}</h2>
      <div class="row small muted"><span>${v.state === 'All' ? 'All states' : esc(v.state + ' · ' + v.broker)}</span><span>${Math.round(v.duration / 60)} min</span>
        ${p ? `<span class="tag ${p.passed ? 'ok' : 'warn'}">Best score ${pct(p.best)}</span>` : ''}</div>
      ${v.objective ? `<p>${esc(v.objective)}</p>` : ''}
      <h3 style="margin-top:20px">Chapters</h3>
      ${missed.size ? `<p class="small muted">Chapters marked in pink were missed on your last quiz.</p>` : ''}
      <ul class="chapters" id="chapters">${v.segments.map(s => `<li data-t="${s.start}" data-seg="${s.id}" class="${missed.has(s.id) ? 'miss' : ''}"><span class="ts">${fmt(s.start)}</span><span>${esc(s.title)}</span></li>`).join('')}</ul>
    </div>
    <div><div class="panel sticky" id="quiz"></div></div>
  </div>`;
  $('chapters').onclick = e => { const li = e.target.closest('li'); if (li) seek(+li.dataset.t, true); };
  const t = pendingSeek ?? 0; pendingSeek = null;
  setPlayer(v, t, t > 0);
  renderQuiz();
}

const embedUrl = (id, t, auto) => `https://www.loom.com/embed/${id}?t=${Math.floor(t)}${auto ? '&autoplay=1' : ''}&hide_owner=true&hide_share=true&hide_title=true&hideEmbedTopBar=true`;
const HLS_JS = 'https://cdnjs.cloudflare.com/ajax/libs/hls.js/1.5.15/hls.min.js';
let stopAt = null, onStop = null;
const srcOf = id => { const x = SOURCES[id]; return typeof x === 'string' ? x : x?.src || ''; };

// Order of preference: your own hosted file (video-sources.json) → Loom embed → placeholder.
function setPlayer(v, t = 0, auto = false) {
  const el = $('player'); if (!el) return;
  const seg = segAt(v, t);
  document.querySelectorAll('#chapters li').forEach(li => li.classList.toggle('on', seg && li.dataset.seg === seg.id));
  const src = srcOf(v.id);
  if (src) {
    let vid = el.querySelector('video');
    if (!vid || vid.dataset.id !== v.id) {
      el.innerHTML = `<video controls playsinline preload="metadata" controlslist="nodownload" data-id="${v.id}"></video>`;
      vid = el.querySelector('video');
      attachSource(vid, src);
      vid.addEventListener('timeupdate', () => {
        if (stopAt != null && vid.currentTime >= stopAt) { vid.pause(); stopAt = null; onStop?.(); onStop = null; }
        const s = segAt(v, vid.currentTime);
        document.querySelectorAll('#chapters li').forEach(li => li.classList.toggle('on', s && li.dataset.seg === s.id));
      });
    }
    const go = () => { vid.currentTime = t; if (auto) vid.play().catch(() => { }); };
    vid.readyState >= 1 ? go() : vid.addEventListener('loadedmetadata', go, { once: true });
    return;
  }
  if (CFG.embedVideos) {
    el.innerHTML = `<iframe src="${embedUrl(v.id, t, auto)}" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen title="${esc(v.title)}"></iframe>`;
    return;
  }
  el.innerHTML = `<div class="alt"><span class="small" style="opacity:.8">${t ? 'Jump to' : 'Starts at'}</span><div class="t">${fmt(t)}</div>
    <div style="font-weight:700">${esc(seg?.title || v.title)}</div>
    <span class="small" style="opacity:.8;max-width:46ch">The video plays right here in the live app, starting at this moment. This preview can't load videos.</span></div>`;
}

async function attachSource(vid, src) {
  if (!/\.m3u8(\?|$)/.test(src) || vid.canPlayType('application/vnd.apple.mpegurl')) { vid.src = src; return; }
  if (!window.Hls) await new Promise((ok, no) => { const s = document.createElement('script'); s.src = HLS_JS; s.onload = ok; s.onerror = no; document.head.append(s); });
  const h = new window.Hls(); h.loadSource(src); h.attachMedia(vid);
}

// Play one chapter and pause at its end (own-hosted video only).
function playSegment(seg, done) {
  const own = !!srcOf(current?.id);
  stopAt = own ? seg.end : null; onStop = own ? done : null;
  seek(seg.start, true, true);
  return own;
}

function seek(t, scroll, keepStop) {
  if (!current) return;
  if (!keepStop) { stopAt = null; onStop = null; }
  setPlayer(current, t, true);
  if (scroll) $('player')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/* ---------------- quiz ---------------- */
function newQuiz(v) {
  const items = v.segments.map(s => ({ seg: s, pool: v.questions.filter(q => q.seg === s.id) }))
    .filter(it => it.pool.length)
    .map(it => { const q = pick(it.pool); return { ...it, q, used: new Set([q.id]), order: shuffle(q.options), tries: 0, firstRight: null }; });
  return { v, items, i: 0, phase: 'intro', attemptId: null, chosen: null };
}

function renderQuiz() {
  const el = $('quiz'); if (!el) return;
  const v = current;
  if (!quiz) quiz = newQuiz(v);
  const Q = quiz, it = Q.items[Q.i];
  const head = `<div class="qnum"><span>Quiz · ${Q.items.length} questions</span><span>${Q.phase === 'intro' || Q.phase === 'result' ? '' : `Question ${Q.i + 1} of ${Q.items.length}`}</span></div>
    ${Q.phase !== 'intro' && Q.phase !== 'result' ? `<div class="progress"><b style="width:${Q.i / Q.items.length * 100}%"></b></div>` : ''}`;

  if (Q.phase === 'intro') {
    const p = progressMap()[v.id];
    el.innerHTML = `${head}<h3 style="margin-top:12px">Check your understanding</h3>
      <p>One question for each chapter. Get one wrong and we'll take you back to that part of the video, then ask a new question on the same idea.</p>
      <p class="small muted">Your score counts answers you get right on the first try. Pass mark ${pct(PASS)}.${p ? ` Your best so far: ${pct(p.best)}.` : ''}</p>
      <div class="row"><button class="btn em" id="qstart">${p ? 'Retake quiz' : 'Start quiz'}</button></div>`;
    $('qstart').onclick = async () => {
      Q.attemptId = await store.startAttempt(v);
      Q.phase = 'ask'; renderQuiz();
    };
    return;
  }

  if (Q.phase === 'result') return renderResult(el, head);

  const q = it.q, correct = q.options[0];
  const optBtns = it.order.map((o, k) => {
    let cls = 'opt';
    if (Q.phase !== 'ask') { if (o === correct && (Q.phase === 'right' || Q.phase === 'reveal')) cls += ' right'; if (o === Q.chosen && o !== correct) cls += ' wrong'; }
    return `<button class="${cls}" data-k="${k}" ${Q.phase !== 'ask' ? 'disabled' : ''}>${esc(o)}</button>`;
  }).join('');
  const segLabel = `${esc(it.seg.title)} (${fmt(it.seg.start)}–${fmt(it.seg.end)})`;

  let after = '';
  if (Q.phase === 'right') {
    after = `<div class="fb good"><b>${it.tries ? 'Got it this time.' : 'Correct.'}</b> ${esc(q.explain)}</div>
      <button class="btn em" id="qnext">${Q.i + 1 < Q.items.length ? 'Next question' : 'See my results'}</button>`;
  } else if (Q.phase === 'wrong') {
    after = `<div class="fb bad"><b>Not quite.</b> This is covered in <b>${segLabel}</b>. Rewatch that part, then you'll get a new question on it.</div>
      <button class="btn pink" id="qreview">Review this part of the video</button>`;
  } else if (Q.phase === 'reveal') {
    after = `<div class="fb bad"><b>The answer is:</b> ${esc(correct)}<br><span style="color:var(--ink)">${esc(q.explain)}</span></div>
      <div class="row"><button class="btn ghost" id="qwatch">Watch ${fmt(it.seg.start)}</button><button class="btn em" id="qnext">${Q.i + 1 < Q.items.length ? 'Next question' : 'See my results'}</button></div>`;
  }

  if (Q.phase === 'review') {
    const lines = v.transcript.filter(([t]) => t >= it.seg.start && t < it.seg.end);
    el.innerHTML = `${head}<div class="review"><h3>Review: ${esc(it.seg.title)}</h3>
      <p class="small">${srcOf(v.id) ? (Q.reviewDone ? `<b>That's the end of this part.</b> Ready for a new question?` : `Playing <b>${fmt(it.seg.start)}–${fmt(it.seg.end)}</b>. The video stops by itself at the end of this part.`) : `The video is set to <b>${fmt(it.seg.start)}</b>. Watch until about <b>${fmt(it.seg.end)}</b>.`} The transcript of this part is below; tap a time to jump there.</p></div>
      <div class="lines" id="qlines">${lines.map(([t, x]) => `<p><b data-t="${t}">${fmt(t)}</b>${esc(x)}</p>`).join('')}</div>
      <div class="row"><button class="btn ghost" id="qreplay">Replay from ${fmt(it.seg.start)}</button><button class="btn em" id="qretry">I've reviewed it, ask me again</button></div>`;
    $('qlines').onclick = e => { const b = e.target.closest('b[data-t]'); if (b) seek(+b.dataset.t, true); };
    $('qreplay').onclick = () => playSegment(it.seg, () => { Q.reviewDone = true; if (Q.phase === 'review') renderQuiz(); });
    $('qretry').onclick = () => {
      const fresh = it.pool.filter(x => !it.used.has(x.id));
      it.q = fresh.length ? pick(fresh) : it.q;
      it.used.add(it.q.id); it.order = shuffle(it.q.options);
      Q.phase = 'ask'; Q.chosen = null; renderQuiz();
      $('quiz').scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
    return;
  }

  el.innerHTML = `${head}<h3 style="margin-top:12px">${esc(q.q)}</h3>
    ${it.tries && Q.phase === 'ask' ? `<p class="small muted">Try ${it.tries + 1} of ${MAX_TRIES} on this chapter</p>` : ''}
    <div class="opts" id="qopts">${optBtns}</div>${after}`;

  if (Q.phase === 'ask') $('qopts').onclick = e => { const b = e.target.closest('button[data-k]'); if (b) answer(it.order[+b.dataset.k]); };
  $('qnext')?.addEventListener('click', () => { Q.i++; Q.chosen = null; Q.phase = Q.i < Q.items.length ? 'ask' : 'result'; if (Q.phase === 'result') finish(); else renderQuiz(); });
  $('qreview')?.addEventListener('click', () => { Q.phase = 'review'; Q.reviewDone = false; renderQuiz(); playSegment(it.seg, () => { Q.reviewDone = true; if (Q.phase === 'review') renderQuiz(); }); });
  $('qwatch')?.addEventListener('click', () => playSegment(it.seg));
}

async function answer(choice) {
  const Q = quiz, it = Q.items[Q.i], q = it.q, ok = choice === q.options[0];
  Q.chosen = choice;
  it.tries += ok ? 0 : 1;
  if (it.firstRight === null) it.firstRight = ok;
  Q.phase = ok ? 'right' : it.tries >= MAX_TRIES ? 'reveal' : 'wrong';
  renderQuiz();
  store.saveAnswer({ attempt_id: Q.attemptId, video_id: Q.v.id, question_id: q.id, segment_id: it.seg.id, question: q.q, chosen: choice, correct: ok, try_no: it.tries + (ok ? 1 : 0) }).catch(() => { });
}

async function finish() {
  const Q = quiz;
  const score = Q.items.filter(i => i.firstRight).length, total = Q.items.length, passed = score / total >= PASS;
  Q.result = { score, total, passed };
  renderQuiz();
  await store.finishAttempt(Q.attemptId, { score, total, passed });
  await refreshMine();
}

function renderResult(el, head) {
  const Q = quiz, { score, total, passed } = Q.result;
  const missed = Q.items.filter(i => !i.firstRight);
  const vids = myVideos(), idx = vids.findIndex(v => v.id === Q.v.id), nextV = vids[idx + 1];
  el.innerHTML = `${head}<div class="result"><div class="bigfig">${pct(score / total)}</div>
    <p><b>${score} of ${total}</b> right on the first try. ${passed ? 'You passed this module.' : `You need ${pct(PASS)} to pass. Review the chapters below and try again.`}</p></div>
    ${missed.length ? `<h3>Chapters to review</h3><ul class="chapters" id="rmiss">${missed.map(i => `<li data-t="${i.seg.start}"><span class="ts">${fmt(i.seg.start)}</span><span>${esc(i.seg.title)}</span></li>`).join('')}</ul>` : ''}
    <div class="row" style="margin-top:16px"><button class="btn ${passed ? 'ghost' : 'em'}" id="qagain">Retake quiz</button>
      ${nextV ? `<a class="btn ${passed ? 'em' : 'ghost'}" style="text-decoration:none" href="#v-${nextV.id}">Next module</a>` : `<a class="btn ghost" style="text-decoration:none" href="#home">All modules</a>`}</div>`;
  $('rmiss')?.addEventListener('click', e => { const li = e.target.closest('li'); if (li) seek(+li.dataset.t, true); });
  $('qagain').onclick = () => { quiz = newQuiz(Q.v); renderLesson(Q.v); };
}

/* ---------------- chat ---------------- */
$('chatbtn').onclick = () => openChat(true);
$('chatclose').onclick = () => openChat(false);
function openChat(on) {
  $('chat').hidden = !on; $('chatbtn').hidden = on;
  if (on && !$('msgs').children.length) addMsg('a', `Ask me anything about the training${profile?.state ? ' for ' + profile.state : ''}. I answer from the videos first and link you to the exact moment. If the videos don't cover it, I'll search the web and show my sources.`);
  if (on) $('chatq').focus();
}
$('chatq').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('chatform').requestSubmit(); } });
$('chatform').onsubmit = async e => {
  e.preventDefault();
  const q = $('chatq').value.trim(); if (!q) return;
  $('chatq').value = ''; $('chatsend').disabled = true;
  addMsg('u', q);
  const bubble = addMsg('a', '…');
  try {
    const { answer, sources } = await ask(q, txt => bubble.innerHTML = renderAnswer(txt));
    bubble.innerHTML = renderAnswer(answer) + (sources?.length ? `<div class="srcs"><b>Web sources</b>${sources.filter(s => /^https?:\/\//.test(s.url)).map(s => `<a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.title || s.url)}</a>`).join('')}</div>` : '');
    chatHist.push({ role: 'user', content: q }, { role: 'assistant', content: answer });
    store.logChat(q, /\[\[v:/.test(answer) ? 'videos' : 'web').catch(() => { });
  } catch (err) {
    bubble.textContent = err.message || 'Sorry, the assistant is unavailable right now.';
  }
  $('chatsend').disabled = false;
  $('msgs').scrollTop = 1e9;
};

async function ask(q, onText) {
  const state = profile?.state || '';
  if (store.mode === 'cloud') {
    const r = await fetch('api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + await store.token() },
      body: JSON.stringify({ question: q, history: chatHist, state, video: current?.id || '' })
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || 'The assistant is unavailable right now.');
    return d;
  }
  const sample = await window.claude?.use?.('sample');
  if (!sample) throw new Error('The assistant runs in the deployed app (it uses your Anthropic API key). It is not available in this preview.');
  const passages = search(INDEX, q, { state, video: current?.id, k: 8 });
  const limits = sample.limits ? await sample.limits().catch(() => null) : null;
  const msgs = [...chatHist.slice(-6), { role: 'user', content: systemPrompt(state) + '\n\n' + userPrompt(q, passages) }];
  const r = await sample(msgs, { webSearch: !!limits?.webSearch, cache: false, onText: ({ text }) => onText(text) });
  return { answer: r.text, sources: r.sources || [] };
}

function addMsg(who, text) {
  const d = document.createElement('div');
  d.className = 'msg ' + who;
  if (who === 'u') d.textContent = text; else d.innerHTML = renderAnswer(text);
  $('msgs').append(d); $('msgs').scrollTop = 1e9;
  return d;
}

function renderAnswer(md) {
  let h = esc(md || '').replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
  h = h.split(/\n{2,}/).map(block => {
    const lines = block.split('\n');
    if (lines.every(l => /^\s*([-*•]|\d+\.)\s+/.test(l))) return '<ul>' + lines.map(l => '<li>' + l.replace(/^\s*([-*•]|\d+\.)\s+/, '') + '</li>').join('') + '</ul>';
    return '<p>' + lines.join('<br>') + '</p>';
  }).join('');
  return h.replace(/\[\[v:([0-9a-f]{32})@(\d+)\]\]/g, (m, id, t) => {
    const v = BYID[id]; if (!v) return '';
    return `<button class="cite" data-v="${id}" data-t="${t}" title="${esc(v.title)}">▶ ${esc(shortTitle(v.title))} · ${fmt(+t)}</button>`;
  });
}

document.addEventListener('click', e => {
  const c = e.target.closest('.cite[data-v]'); if (!c) return;
  const id = c.dataset.v, t = +c.dataset.t;
  if (current?.id === id) seek(t, true);
  else { pendingSeek = t; location.hash = '#v-' + id; }
  if (innerWidth < 700) openChat(false);
});

/* ---------------- admin ---------------- */
async function renderAdmin() {
  nav('admin');
  current = null;
  $('main').innerHTML = `<div class="wrap" style="padding-block:24px"><h1>Learner results</h1><p class="muted">Loading…</p></div>`;
  const d = adminCache = await store.adminData();
  const people = d.profiles.map(p => learnerStats(p, d));
  const done = d.attempts.length, passN = d.attempts.filter(a => a.passed).length;
  const avgFirst = done ? d.attempts.reduce((s, a) => s + (a.total ? a.score / a.total : 0), 0) / done : 0;

  // most-missed chapters
  const segMiss = new Map();
  for (const a of d.answers) {
    const k = a.video_id + '|' + a.segment_id, m = segMiss.get(k) || { n: 0, miss: 0 };
    m.n++; if (!a.correct) m.miss++; segMiss.set(k, m);
  }
  const hard = [...segMiss].filter(([, m]) => m.n >= 3).map(([k, m]) => { const [vid, sid] = k.split('|'); const v = BYID[vid]; return { v, s: v?.segments.find(x => x.id === sid), rate: m.miss / m.n, n: m.n }; })
    .filter(x => x.v && x.s).sort((a, b) => b.rate - a.rate).slice(0, 8);
  const nameOf = id => d.profiles.find(p => p.id === id)?.full_name || 'Unknown';

  $('main').innerHTML = `<div class="wrap" style="padding-block:24px 80px">
    <h1>Learner results</h1>
    ${store.mode === 'local' ? `<p class="note">Preview: only this browser's results show here. Once deployed, every learner who signs up appears in this view.</p>` : ''}
    <div class="kpis">
      <div class="kpi em"><b>${people.length}</b>learners</div>
      <div class="kpi"><b>${done}</b>quizzes completed</div>
      <div class="kpi"><b>${done ? pct(passN / done) : '—'}</b>of quizzes passed</div>
      <div class="kpi"><b>${done ? pct(avgFirst) : '—'}</b>average first-try score</div>
    </div>
    <div class="row" style="justify-content:space-between"><h2>Learners</h2><div class="row"><button class="btn ghost" id="csvcopy">Copy CSV</button><button class="btn" id="csvdl">Download CSV</button></div></div>
    <div class="scroll"><table class="stack"><thead><tr><th>Name</th><th>Email</th><th>State</th><th>Company</th><th>Modules passed</th><th>Avg best score</th><th>Last active</th></tr></thead>
    <tbody id="ltab">${people.sort((a, b) => (b.last || '').localeCompare(a.last || '')).map(p => `<tr class="click" data-id="${esc(p.id)}"><td><b>${esc(p.full_name || '—')}</b></td><td>${esc(p.email)}</td><td>${esc(p.state)}</td><td>${esc(p.company)}</td><td>${p.passed} / ${p.of}</td><td>${p.avg == null ? '—' : pct(p.avg)}</td><td>${when(p.last)}</td></tr>`).join('') || `<tr><td colspan="7" class="muted">No learners yet.</td></tr>`}</tbody></table></div>
    <div id="ldetail"></div>
    <h2 style="margin-top:36px">Chapters learners miss most</h2>
    ${hard.length ? hard.map(h => `<div class="hbar"><span><b>${esc(h.s.title)}</b><br><span class="small muted">${esc(h.v.title)} · ${fmt(h.s.start)} · ${h.n} answers</span></span><span class="row" style="flex-wrap:nowrap"><i style="width:${Math.max(6, h.rate * 80)}px"></i>${pct(h.rate)}</span></div>`).join('') : `<p class="muted">Shows once chapters have at least 3 answers.</p>`}
    <h2 style="margin-top:36px">What learners are asking the assistant</h2>
    ${d.chats.length ? `<div class="scroll"><table class="stack"><thead><tr><th>When</th><th>Learner</th><th>Question</th><th>Answered from</th></tr></thead><tbody>${d.chats.slice(0, 100).map(c => `<tr><td>${when(c.created_at)}</td><td>${esc(nameOf(c.user_id))}</td><td>${esc(c.question)}</td><td><span class="tag ${c.answered_from === 'videos' ? 'ok' : 'warn'}">${c.answered_from === 'videos' ? 'Videos' : 'Web'}</span></td></tr>`).join('')}</tbody></table></div><p class="small muted">Questions answered from the web point to topics the videos don't cover yet.</p>` : `<p class="muted">No questions yet.</p>`}
  </div>`;
  $('ltab').onclick = e => { const tr = e.target.closest('tr[data-id]'); if (tr) { adminSel = tr.dataset.id; learnerDetail(); } };
  const csv = toCSV(d);
  $('csvcopy').onclick = async () => { try { await navigator.clipboard.writeText(csv); $('csvcopy').textContent = 'Copied'; } catch { $('csvcopy').textContent = 'Copy blocked'; } };
  $('csvdl').onclick = () => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })); a.download = 'training-results.csv'; a.click(); };
  if (adminSel) learnerDetail();
}

function learnerStats(p, d) {
  const mine = d.attempts.filter(a => a.user_id === p.id);
  const pm = progressMap(mine);
  const vids = VIDEOS.filter(v => v.state === 'All' || v.state === p.state);
  const scored = Object.values(pm);
  const last = [...mine.map(a => a.completed_at), ...d.answers.filter(a => a.user_id === p.id).map(a => a.created_at)].sort().pop() || '';
  return { ...p, pm, of: vids.length, passed: vids.filter(v => pm[v.id]?.passed).length, avg: scored.length ? scored.reduce((s, x) => s + x.best, 0) / scored.length : null, last };
}

function learnerDetail() {
  const d = adminCache, p = d.profiles.find(x => x.id === adminSel); if (!p) return;
  const s = learnerStats(p, d);
  const vids = VIDEOS.filter(v => v.state === 'All' || v.state === p.state);
  const wrong = d.answers.filter(a => a.user_id === p.id && !a.correct);
  const byQ = new Map(); for (const a of wrong) byQ.set(a.question_id, { ...a, n: (byQ.get(a.question_id)?.n || 0) + 1 });
  $('ldetail').innerHTML = `<div class="panel" style="margin-top:20px">
    <div class="row" style="justify-content:space-between"><h2 style="margin:0">${esc(p.full_name || p.email)}</h2><button class="btn ghost" id="lclose">Close</button></div>
    <p class="muted">${esc(p.email)} · ${esc(p.state)}${p.company ? ' · ' + esc(p.company) : ''} · joined ${when(p.created_at)}</p>
    <div class="scroll"><table class="stack"><thead><tr><th>Module</th><th>Status</th><th>Best score</th><th>Attempts</th><th>Last attempt</th></tr></thead><tbody>
    ${vids.map(v => { const m = s.pm[v.id]; return `<tr><td>${esc(v.title)}</td><td>${!m ? '<span class="tag">Not started</span>' : m.passed ? '<span class="tag ok">Passed</span>' : '<span class="tag warn">Not passed</span>'}</td><td>${m ? pct(m.best) : '—'}</td><td>${m?.count || 0}</td><td>${when(m?.last)}</td></tr>`; }).join('')}
    </tbody></table></div>
    <h3 style="margin-top:22px">Questions missed</h3>
    ${byQ.size ? `<div class="scroll"><table class="stack"><thead><tr><th>Question</th><th>Module · chapter</th><th>Times wrong</th></tr></thead><tbody>${[...byQ.values()].sort((a, b) => b.n - a.n).map(a => { const v = BYID[a.video_id], sg = v?.segments.find(x => x.id === a.segment_id); return `<tr><td>${esc(a.question)}</td><td>${esc(v?.title || a.video_id)}${sg ? ' · ' + esc(sg.title) : ''}</td><td>${a.n}</td></tr>`; }).join('')}</tbody></table></div>` : `<p class="muted">No missed questions.</p>`}
  </div>`;
  $('lclose').onclick = () => { adminSel = null; $('ldetail').innerHTML = ''; };
  $('ldetail').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function toCSV(d) {
  const rows = [['Name', 'Email', 'State', 'Company', 'Module', 'Module state', 'Status', 'Best score %', 'Attempts', 'Last attempt']];
  for (const p of d.profiles) {
    const s = learnerStats(p, d);
    for (const v of VIDEOS.filter(v => v.state === 'All' || v.state === p.state)) {
      const m = s.pm[v.id];
      rows.push([p.full_name, p.email, p.state, p.company, v.title, v.state, !m ? 'Not started' : m.passed ? 'Passed' : 'Not passed', m ? Math.round(m.best * 100) : '', m?.count || 0, m?.last ? m.last.slice(0, 10) : '']);
    }
  }
  return rows.map(r => r.map(x => `"${String(x ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
}
