// Santa Putt high scores — Cloudflare Worker + D1 (binding: DB)
//   GET  /scores?limit=5  -> { scores: [{ name, strokes, ms, t }] }
//   POST /scores          <- { name, strokes, ms, holes:[...] } -> { ok, rank, scores }
// Lower strokes wins; ties broken by faster time.

const ORIGINS = ['https://santaputt.com', 'https://www.santaputt.com'];
const HOLES = 12, MAX_SHOTS = 10;
const MIN_MS = 15000, MAX_MS = 3 * 3600 * 1000;
const MAX_SUBMITS_PER_HOUR = 15;
const BLOCKED = /(fuck|shit|cunt|nigg|fag|bitch|dick|cock|pussy|slut|whore|rape|nazi|hitler)/i;

function cors(req) {
  const o = req.headers.get('Origin');
  return {
    'access-control-allow-origin': ORIGINS.includes(o) ? o : ORIGINS[0],
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-allow-headers': 'content-type',
    'vary': 'Origin',
  };
}
const json = (req, body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors(req) },
  });

async function hashIp(req) {
  const ip = req.headers.get('cf-connecting-ip') || 'unknown';
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('sp:' + ip));
  return [...new Uint8Array(buf)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
}
function cleanName(raw) {
  const s = String(raw || '').normalize('NFKC').replace(/[^\p{L}\p{N} ._\-']/gu, '').replace(/\s+/g, ' ').trim().slice(0, 10);
  if (!s || BLOCKED.test(s.replace(/[^a-z]/gi, ''))) return null;
  return s;
}
async function top(db, limit) {
  const { results } = await db
    .prepare('SELECT name, strokes, ms, created_at AS t FROM scores ORDER BY strokes ASC, ms ASC, created_at ASC LIMIT ?')
    .bind(limit).all();
  return results;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
    if (url.pathname !== '/scores') return json(req, { error: 'not found' }, 404);
    const db = env.DB;
    try {
      if (req.method === 'GET') {
        const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '5', 10) || 5, 1), 50);
        return json(req, { scores: await top(db, limit) });
      }
      if (req.method === 'POST') {
        if (!ORIGINS.includes(req.headers.get('Origin'))) return json(req, { error: 'forbidden' }, 403);
        let b;
        try { b = await req.json(); } catch { return json(req, { error: 'bad json' }, 400); }
        const name = cleanName(b.name);
        if (!name) return json(req, { error: 'Please choose a different name' }, 400);
        const holes = Array.isArray(b.holes) ? b.holes.map(Number) : [];
        if (holes.length !== HOLES || holes.some(h => !Number.isInteger(h) || h < 1 || h > MAX_SHOTS))
          return json(req, { error: 'bad round' }, 400);
        const strokes = holes.reduce((a, c) => a + c, 0);
        if (Number(b.strokes) !== strokes) return json(req, { error: 'bad strokes' }, 400);
        const ms = Math.floor(Number(b.ms));
        if (!Number.isFinite(ms) || ms < MIN_MS || ms > MAX_MS) return json(req, { error: 'bad time' }, 400);

        const ip = await hashIp(req), now = Date.now();
        const recent = await db.prepare('SELECT COUNT(*) AS n FROM scores WHERE ip_hash = ? AND created_at > ?').bind(ip, now - 3600000).first();
        if (recent && recent.n >= MAX_SUBMITS_PER_HOUR) return json(req, { error: 'Too many submissions, try later' }, 429);

        await db.prepare('INSERT INTO scores (name, strokes, ms, holes, created_at, ip_hash) VALUES (?, ?, ?, ?, ?, ?)')
          .bind(name, strokes, ms, holes.join(','), now, ip).run();
        const r = await db.prepare('SELECT COUNT(*) + 1 AS rank FROM scores WHERE strokes < ? OR (strokes = ? AND ms < ?)')
          .bind(strokes, strokes, ms).first();
        return json(req, { ok: true, rank: r.rank, scores: await top(db, 5) });
      }
      return json(req, { error: 'method' }, 405);
    } catch (e) {
      return json(req, { error: 'server error' }, 500);
    }
  },
};
