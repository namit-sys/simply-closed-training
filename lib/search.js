// Shared by the browser (app.js) and the server (api/chat.js).
// Splits transcripts into ~90-second passages and ranks them with BM25.

const STOP = new Set('a an and are as at be but by can do does for from has have how i if in into is it its me my no not of on or our so that the their then there these they this to was we what when where which who why will with you your'.split(' '));

export function tokens(s) {
  return (s.toLowerCase().match(/[a-z0-9$%.]+/g) || [])
    .map(w => w.replace(/^[.]+|[.]+$/g, ''))
    .filter(w => w && !STOP.has(w))
    .map(w => w.length > 4 ? w.replace(/(ing|ed|es|s)$/, '') : w);
}

export function fmt(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
}

export function buildIndex(videos) {
  const docs = [];
  for (const v of videos) {
    let cur = null;
    for (const [t, text] of v.transcript) {
      if (!cur || t - cur.start > 90) {
        cur = { video: v.id, title: v.title, state: v.state, start: t, text: '' };
        docs.push(cur);
      }
      cur.text += (cur.text ? ' ' : '') + text;
    }
  }
  const df = new Map();
  for (const d of docs) {
    d.tf = new Map();
    const tk = tokens(d.title + ' ' + d.text);
    d.len = tk.length;
    for (const w of tk) d.tf.set(w, (d.tf.get(w) || 0) + 1);
    for (const w of d.tf.keys()) df.set(w, (df.get(w) || 0) + 1);
  }
  const avg = docs.reduce((a, d) => a + d.len, 0) / Math.max(1, docs.length);
  return { docs, df, avg, N: docs.length };
}

// state: learner's state ("Florida", ...). Videos for "All" are always included.
export function search(index, query, { state, video, k = 8 } = {}) {
  const q = [...new Set(tokens(query))];
  const out = [];
  for (const d of index.docs) {
    if (state && d.state !== 'All' && d.state !== state) continue;
    let s = 0;
    for (const w of q) {
      const f = d.tf.get(w);
      if (!f) continue;
      const idf = Math.log(1 + (index.N - index.df.get(w) + 0.5) / (index.df.get(w) + 0.5));
      s += idf * (f * 2.2) / (f + 1.2 * (0.25 + 0.75 * d.len / index.avg));
    }
    if (video && d.video === video) s *= 1.3;
    if (s > 0) out.push({ d, s });
  }
  out.sort((a, b) => b.s - a.s);
  return out.slice(0, k).map(x => x.d);
}

export function systemPrompt(state) {
  return `You are the training assistant for Simply Closed, a transaction coordination (TC) team. Learners are transaction coordinators${state ? ' working on ' + state + ' files' : ''}.

How to answer:
1. First use the TRAINING EXCERPTS provided with the question. They come from the team's own recorded training videos and are the team's official process. When they answer the question, base your answer on them and cite each point with a marker exactly like [[v:VIDEO_ID@SECONDS]] using the video id and start seconds shown on the excerpt. Put markers right after the sentence they support.
2. If the excerpts do not cover the question (or only partly), say so plainly in one short sentence ("This isn't covered in the training videos, so here is what I found online:") and then answer from web search, citing sources. Prefer official sources (state real estate commissions, state realtor associations, government sites, the software vendor's help pages).
3. Team process from the videos wins over general web information when they conflict; mention the difference.
4. Be concise and practical: short paragraphs or a few bullets, plain language, no headings. Under 220 words unless the learner asks for more.
5. You support TCs; you do not give legal, tax or lending advice to clients. If asked for that, say the licensed agent or broker should advise.
6. Transcripts are auto-generated, so product names can be misspelled (e.g. "Rebellion" means ReBillion, "Sky Slope" means SkySlope). Use the correct names.`;
}

export function userPrompt(question, passages) {
  const ex = passages.map(p =>
    `<excerpt video_id="${p.video}" seconds="${p.start}" time="${fmt(p.start)}" video_title="${p.title.replace(/"/g, "'")}" state="${p.state}">\n${p.text}\n</excerpt>`
  ).join('\n');
  return `TRAINING EXCERPTS (most relevant first):\n${ex || '(none found)'}\n\nLEARNER QUESTION:\n${question}`;
}
