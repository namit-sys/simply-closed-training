// Vercel serverless function: POST /api/chat
// Body: { question, history: [{role, content}], state, video }
// Header: Authorization: Bearer <Supabase access token>
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildIndex, search, systemPrompt, userPrompt } from '../lib/search.js';

let INDEX;
function index() {
  if (!INDEX) {
    const { videos } = JSON.parse(readFileSync(join(process.cwd(), 'data.json'), 'utf8'));
    INDEX = buildIndex(videos);
  }
  return INDEX;
}

async function userFromToken(token) {
  const r = await fetch(`${process.env.SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: process.env.SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` }
  });
  return r.ok ? r.json() : null;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const user = token && await userFromToken(token);
  if (!user?.id) return res.status(401).json({ error: 'Please sign in again.' });

  const { question = '', history = [], state = '', video = '' } = req.body || {};
  const q = String(question).slice(0, 2000).trim();
  if (!q) return res.status(400).json({ error: 'Empty question' });

  const passages = search(index(), q, { state, video, k: 8 });
  const messages = [
    ...history.slice(-6).map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content).slice(0, 4000) })),
    { role: 'user', content: userPrompt(q, passages) }
  ];

  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5',
      max_tokens: 1200,
      system: systemPrompt(state),
      messages,
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }]
    })
  });
  const data = await r.json();
  if (!r.ok) return res.status(502).json({ error: data?.error?.message || 'The assistant is unavailable right now.' });

  let text = '';
  const sources = new Map();
  for (const b of data.content || []) {
    if (b.type !== 'text') continue;
    text += b.text;
    for (const c of b.citations || []) if (c.url) sources.set(c.url, c.title || c.url);
  }
  res.status(200).json({ answer: text.trim(), sources: [...sources].map(([url, title]) => ({ url, title })) });
}
