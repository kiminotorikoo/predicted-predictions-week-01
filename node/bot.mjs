// Stillwater Certainty Desk: near-certain favourite carry, minimum size.
// MPPM(gamma=10) punishes variance hard, so this bot buys many diversified
// favourite sides priced 0.90-0.985 with tight books, tiny equal notionals,
// and holds. No leverage, no averaging down, no out-of-class fills.
import { createHash } from 'node:crypto';

const API = (process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY;
const COMMIT8 = process.env.RACE_COMMIT8;
const SEQ_START = Number(process.env.SEQ_START || 1);
const NOTIONAL = Number(process.env.NOTIONAL_USD || 250); // per contract, tiny vs 100k equity
const MAX_PICKS = Number(process.env.MAX_PICKS || 14);
if (!KEY || !/^[0-9a-f]{8}$/i.test(COMMIT8 || '')) throw new Error('CT_API_KEY and RACE_COMMIT8 required');

async function api(path, init = {}) {
  const r = await fetch(API + path, { ...init, signal: AbortSignal.timeout(30000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${KEY}` } });
  const t = await r.text();
  if (!r.ok) throw new Error(`${r.status} ${path}: ${t.slice(0, 300)}`);
  return JSON.parse(t);
}
async function pub(url, init = {}) {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(20000),
    headers: { accept: 'application/json', 'content-type': 'application/json' } });
  if (!r.ok) throw new Error(`${r.status} ${new URL(url).host}`);
  return r.json();
}
const list = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));

// predicted.gg symbol for one side of a Polymarket market (slug-derived).
function symbolFor(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const h = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${h}`;
  }
  return name + suffix;
}

async function main() {
  const account = await api('/v1/account');
  console.log('equity', account.equity, 'cash', account.cash);
  const positions = await api('/v1/positions').catch(() => []);
  const held = new Set((Array.isArray(positions) ? positions : positions.items || []).map((p) => p.symbol));

  // Tradable prediction symbols on predicted.gg.
  const tradable = new Set();
  let cursor = '';
  do {
    const page = await api(`/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const i of page.items || []) if (i.tradable && !i.close_only) tradable.add(i.symbol);
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  console.log('tradable prediction symbols', tradable.size);

  // Candidate favourite sides from Polymarket's most traded markets.
  const candidates = [];
  for (let offset = 0; offset < 1000; offset += 100) {
    const markets = await pub(`https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`);
    for (const m of markets) {
      const tokens = list(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      const ends = Date.parse(m.endDate);
      if (!(ends > Date.now() + 8 * 86400000)) continue; // settle after race window
      for (const [i, side] of ['YES', 'NO'].entries()) {
        const symbol = symbolFor(m.slug, side, tokens[i]);
        if (tradable.has(symbol) && !held.has(symbol))
          candidates.push({ symbol, token: tokens[i], volume: Number(m.volume24hr) || 0 });
      }
    }
    if (markets.length < 100) break;
  }
  candidates.sort((a, b) => b.volume - a.volume);
  const top = candidates.slice(0, 120);
  const books = await pub('https://clob.polymarket.com/books', {
    method: 'POST', body: JSON.stringify(top.map((c) => ({ token_id: c.token }))) });
  const byToken = new Map(top.map((c) => [c.token, c]));
  const picks = [];
  for (const b of books) {
    const c = byToken.get(b.asset_id);
    if (!c) continue;
    const bid = Math.max(...(b.bids || []).map((l) => Number(l.price)));
    const ask = Math.min(...(b.asks || []).map((l) => Number(l.price)));
    if (!Number.isFinite(bid) || !Number.isFinite(ask)) continue;
    // Near-certain favourite, tight book: carry toward $1 settlement.
    if (ask >= 0.85 && ask <= 0.99 && ask - bid <= 0.03) picks.push({ ...c, bid, ask });
  }
  picks.sort((a, b) => b.volume - a.volume);
  const chosen = picks.slice(0, MAX_PICKS);
  console.log('picks', chosen.map((p) => `${p.symbol}@${p.ask}`).join(' '));
  if (process.env.DRY_RUN === '1') return;

  let seq = SEQ_START;
  for (const p of chosen) {
    const qty = Math.max(1, Math.floor(NOTIONAL / p.ask));
    const body = { client_order_id: `mf1.${COMMIT8}.${seq}`, symbol: p.symbol,
      asset_class: 'prediction', side: 'buy', type: 'market', qty: String(qty), time_in_force: 'gtc' };
    try {
      const r = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
      console.log(seq, p.symbol, qty, JSON.stringify(r).slice(0, 200));
    } catch (e) { console.log(seq, p.symbol, 'ERR', e.message); }
    seq++;
  }
  console.log('next seq', seq);
}
main().catch((e) => { console.error(e.message); process.exit(1); });
