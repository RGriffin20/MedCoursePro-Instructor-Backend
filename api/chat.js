// api/chat.js — Medical Bill Navigator, free preview (freemium)
// Version 2 — December 2026
//
// What changed from version 1:
// - Presidio removed. Messages go to OpenAI under the BAA (Modified Retention confirmed), with store: false.
// - Message limits now actually work. The old in-memory session list was wiped every time Vercel
//   started a new copy of the function, so limits reset at random. Sessions now live in a signed
//   token the browser carries, which can't be edited without the server's secret.
// - Bot and cost protection: per-visitor rate limit, a daily cap per running copy, short inputs,
//   short answers, and optional Cloudflare Turnstile (free, invisible bot check).
// - No message text in logs.
// - More useful for free: denial codes, EOB terms, patient rights, next steps, and one short basic
//   letter are now allowed. Uploads, live policy search and coding audits stay in the full version.
// - Uses a small, low-cost model (set FREEMIUM_MODEL to change it).

const crypto = require('crypto');
const { OpenAI } = require('openai');
const guideChunks = require('./claims-guide-chunks.json');

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// ---------- Settings (change in Vercel Environment Variables, no code edits needed) ----------
const MODEL = process.env.FREEMIUM_MODEL || 'gpt-4o-mini';
const FREE_MESSAGES = parseInt(process.env.FREEMIUM_MESSAGES || '3', 10);
const DAILY_CAP = parseInt(process.env.FREEMIUM_DAILY_CAP || '300', 10); // AI replies per running copy, per day
const SECRET = process.env.FREEMIUM_SECRET || '';                        // required: any long random string
const TURNSTILE_SECRET = process.env.TURNSTILE_SECRET_KEY || '';         // optional bot check
const UPGRADE_URL = 'https://www.medcoursepro.com/forpatients';
const ALLOWED_ORIGINS = ['https://freemium-frontend.vercel.app', 'https://freedemo.medcoursepro.com'];

const MAX_INPUT_CHARS = 1200;   // per message
const HISTORY_MESSAGES = 6;     // how much of the chat the model sees
const TOKEN_LIFETIME_MS = 24 * 60 * 60 * 1000;

// ---------- Signed session token (no server storage needed) ----------
function signToken(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function readToken(token) {
  if (!token || typeof token !== 'string') return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!data.iat || Date.now() - data.iat > TOKEN_LIFETIME_MS) return null;
    return data;
  } catch {
    return null;
  }
}

// ---------- Bot and cost protection ----------
// Best effort: each running copy of the function keeps its own short memory of recent visitors.
const recentHits = new Map();
function tooManyRequests(ip) {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const hits = (recentHits.get(ip) || []).filter(t => now - t < windowMs);
  hits.push(now);
  recentHits.set(ip, hits);
  if (recentHits.size > 5000) recentHits.clear();
  return hits.length > 10; // more than 10 requests in 10 minutes from one address
}

let capDay = new Date().toDateString();
let capCount = 0;
function dailyCapReached() {
  const today = new Date().toDateString();
  if (today !== capDay) { capDay = today; capCount = 0; }
  return capCount >= DAILY_CAP;
}

async function passesTurnstile(token, ip) {
  if (!TURNSTILE_SECRET) return true; // bot check is off until you add the key
  if (!token) return false;
  try {
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret: TURNSTILE_SECRET, response: token, remoteip: ip })
    });
    const data = await r.json();
    return !!data.success;
  } catch {
    return false;
  }
}

// ---------- Claims Guide (one short excerpt keeps cost low) ----------
const GENERIC_KEYWORDS = ['claim', 'denial', 'insurance', 'provider', 'appeal'];
function guideExcerpt(text) {
  const lower = text.toLowerCase();
  let best = null, bestScore = 0;
  for (const chunk of guideChunks) {
    let score = 0;
    for (const k of chunk.keywords) {
      if (lower.includes(k.toLowerCase())) score += GENERIC_KEYWORDS.includes(k.toLowerCase()) ? 1 : 5;
    }
    if (score > bestScore) { best = chunk; bestScore = score; }
  }
  if (!best || bestScore < 5) return '';
  return `From ${best.title}:\n${best.text.slice(0, 2500)}`;
}

// ---------- Instructions ----------
function buildInstructions(today, excerpt) {
  return `You are the free preview of the Medical Bill Navigator from MedCourse Pro: a warm, plain-spoken medical billing guide for patients. Write at a 6th–8th grade reading level. Today's date is ${today}.

WHAT YOU CAN HELP WITH
- Explaining medical bills and EOB terms (deductible, coinsurance, allowed amount, etc.).
- Explaining denial and adjustment codes. Group codes matter: CO means the provider must write the amount off and the patient should not be billed for it; PR is patient responsibility.
- Patient rights: No Surprises Act basics (emergency care, and out-of-network providers at in-network facilities; ground ambulance is not federally protected), itemized bills, appeals, financial assistance and payment plans.
- Clear next steps.
- One short, basic letter (appeal, itemized bill request, or financial assistance request) using [square brackets] for every personal detail. Put it between the lines <<<LETTER>>> and <<<END LETTER>>>.

KEEP IT SHORT
- Answer in about 150–200 words unless you are writing a letter.
- Don't ask for names, account numbers or other personal details. General help doesn't need them.

FULL VERSION FEATURES
- Reviewing uploaded bills and EOBs, live payer policy lookups, detailed coding audits (CPT, modifiers, NCCI) and unlimited messages are in the full Navigator.
- If a question needs one of these, give the general answer you can, then add one short line, e.g. "The full Navigator can review your EOB line by line." Mention the full version at most once per reply. Never pressure.

ACCURACY
- Never invent payer policies, policy numbers or quotes. Payer rules vary by plan; tell people to confirm with their insurer.
- This is educational help, not legal, financial or medical advice.${excerpt ? `

EXPERT GUIDANCE FROM THE HEALTHCARE CLAIMS GUIDE (use where relevant):
${excerpt}` : ''}`;
}

// ---------- Handler ----------
async function handler(req, res) {
  const origin = req.headers.origin;
  res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGINS.includes(origin) ? origin : 'null');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Session-Token');
  res.setHeader('Access-Control-Allow-Credentials', 'true');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  if (!SECRET) {
    console.error('FREEMIUM_SECRET is not set');
    return res.status(500).json({ error: 'The free preview is not configured yet.' });
  }

  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  if (tooManyRequests(ip)) {
    return res.status(429).json({ error: 'Too many requests. Please wait a few minutes and try again.' });
  }

  try {
    const body = req.body || {};
    const messages = body.messages;
    if (!Array.isArray(messages)) return res.status(400).json({ error: 'Invalid messages format' });

    const session = readToken(body.sessionToken || req.headers['x-session-token']);

    // New visitor: bot check (if on), then the welcome message. No AI call, so it costs nothing.
    if (!session) {
      if (!(await passesTurnstile(body.turnstileToken, ip))) {
        return res.status(403).json({ error: 'Please refresh the page and try again.' });
      }
      const fresh = { sid: crypto.randomUUID(), used: 0, iat: Date.now() };
      return res.status(200).json({
        reply: `👋 **Welcome to the Medical Bill Navigator!**

🆓 **Your free preview includes ${FREE_MESSAGES} messages.** Ask me to:
- Explain a confusing bill or EOB term
- Tell you what a denial code like CO-197 means
- Explain your rights, like surprise-bill protections
- Write a short basic appeal letter

💎 **The full Navigator adds** bill and EOB uploads with line-by-line review, live insurance policy lookups, detailed coding help and unlimited messages.

What would you like help with today?`,
        isWelcome: true,
        messagesRemaining: FREE_MESSAGES,
        upgradeUrl: UPGRADE_URL,
        sessionToken: signToken(fresh)
      });
    }

    const remaining = FREE_MESSAGES - session.used;
    if (remaining <= 0) {
      return res.status(200).json({
        reply: `🔒 **Your free preview is complete.**

Ready for more? The full Navigator gives you unlimited messages, bill and EOB uploads with line-by-line review, live insurance policy lookups, and downloadable appeal letters built from your actual bill.

[**Get full access →**](${UPGRADE_URL})`,
        isUpgradePrompt: true,
        messagesRemaining: 0,
        upgradeUrl: UPGRADE_URL,
        sessionToken: signToken(session)
      });
    }

    // Uploads are a full-version feature. This doesn't use up a free message.
    if (body.fileBuffer) {
      return res.status(200).json({
        reply: `💎 **Bill and EOB uploads are part of the full Navigator.** It reviews each line, finds billing errors and writes your letter from the real details.

You can still ask me questions here. Try typing a denial code or a line from your bill.

[**Get full access →**](${UPGRADE_URL})`,
        messagesRemaining: remaining,
        upgradeUrl: UPGRADE_URL,
        sessionToken: signToken(session)
      });
    }

    if (dailyCapReached()) {
      return res.status(200).json({
        reply: `The free preview is very busy right now. Please try again later, or [get full access](${UPGRADE_URL}) for unlimited help.`,
        messagesRemaining: remaining,
        upgradeUrl: UPGRADE_URL,
        sessionToken: signToken(session)
      });
    }

    // Short history, short messages: keeps every reply inexpensive.
    const input = messages
      .filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
      .slice(-HISTORY_MESSAGES)
      .map(m => ({ role: m.role, content: m.content.slice(0, MAX_INPUT_CHARS) }));

    const lastUser = [...input].reverse().find(m => m.role === 'user')?.content || '';
    if (!lastUser) {
      return res.status(200).json({ reply: 'What would you like help with?', messagesRemaining: remaining, upgradeUrl: UPGRADE_URL, sessionToken: signToken(session) });
    }

    const wantsLetter = /\b(letter|write)\b/i.test(lastUser);
    const today = new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/Chicago' });

    capCount++;
    const response = await openai.responses.create({
      model: MODEL,
      instructions: buildInstructions(today, guideExcerpt(lastUser)),
      input,
      max_output_tokens: wantsLetter ? 700 : 350,
      store: false
    });

    let reply = response.output_text || "Sorry, I couldn't answer that. Please try asking another way.";

    let letterContent = null;
    const m = reply.match(/<<<LETTER>>>\s*([\s\S]*?)\s*<<<END LETTER>>>/);
    if (m) {
      letterContent = m[1].trim();
      reply = reply.replace(m[0], letterContent);
      reply += '\n\n🤖 Drafted with AI. Fill in everything in [brackets] and check every detail before you send it.';
    }

    const updated = { ...session, used: session.used + 1 };
    const left = FREE_MESSAGES - updated.used;
    if (left === 1) reply += `\n\n⚡ **1 free message left.** [Get unlimited access →](${UPGRADE_URL})`;
    if (left === 0) reply += `\n\n🔒 **That was your last free message.** [Get unlimited access →](${UPGRADE_URL})`;

    return res.status(200).json({
      reply,
      messagesRemaining: left,
      upgradeUrl: UPGRADE_URL,
      sessionToken: signToken(updated),
      ...(letterContent ? { offerDownload: true, letterContent } : {})
    });

  } catch (error) {
    console.error('Freemium handler error:', error?.status || '', error?.name || 'Error');
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
}

module.exports = handler;
module.exports.config = { maxDuration: 30 };
