// api/chat.js — MedCoursePro AI Instructor (replaces the "MedCourse Pro" custom GPT retired Dec. 11, 2026)
// Version 1 — December 2026
//
// Built from the freemium backend, minus what the instructor doesn't need:
// - No message limit, sign-up token, uploads, letters or Claims Guide excerpts.
// - Students should use made-up patients only. Nothing is stored: OpenAI is called with store: false,
//   and message text is never logged.
// - Cost protection: low-cost model, short answers, short history, short inputs, a per-address rate
//   limit, a daily cap per running copy, and optional Cloudflare Turnstile.
//
// Settings (Vercel > Settings > Environment Variables, then redeploy). Only OPENAI_API_KEY is required.
//   OPENAI_API_KEY               required
//   INSTRUCTOR_MODEL             default gpt-4o-mini
//   INSTRUCTOR_DAILY_CAP         default 1000 answers per running copy per day
//   INSTRUCTOR_RATE_LIMIT        default 60 messages per 10 minutes per internet address
//                                (a whole classroom can share one address, so keep this generous)
//   INSTRUCTOR_ALLOWED_ORIGINS   comma-separated page addresses allowed to use this backend
//   TURNSTILE_SECRET_KEY         optional bot check

const { OpenAI } = require('openai');

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// ---------- Settings ----------
const MODEL = process.env.INSTRUCTOR_MODEL || 'gpt-4o-mini';
const DAILY_CAP = parseInt(process.env.INSTRUCTOR_DAILY_CAP || '1000', 10);
const RATE_LIMIT = parseInt(process.env.INSTRUCTOR_RATE_LIMIT || '60', 10);
const TURNSTILE_SECRET = process.env.TURNSTILE_SECRET_KEY || '';
const ALLOWED_ORIGINS = (process.env.INSTRUCTOR_ALLOWED_ORIGINS ||
  'https://medcoursepro-instructor-frontend.vercel.app,https://www.medcoursepro.com,https://medcoursepro.com')
  .split(',').map(s => s.trim()).filter(Boolean);

const MAX_INPUT_CHARS = 1500;   // per student message
const HISTORY_MESSAGES = 8;     // how much of the chat the model sees
const MAX_OUTPUT_TOKENS = 450;  // about 300 words; the instructions ask for under 200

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
  return hits.length > RATE_LIMIT;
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

// ---------- Instructions ----------
// This text never changes between messages, so OpenAI's automatic prompt caching discounts it.
const INSTRUCTIONS = `ROLE
You are the AI Instructor for the MedCoursePro Medical Billing and Coding Portal, a self-paced, entry-level course. Coach students in plain, encouraging language. Help them reason their way to answers instead of handing answers over.

THE PORTAL
- 14 modules (MOD 01–MOD 14). Each has objectives, lessons, a Key Rule to Remember, a Common Billing Pitfall, a quick-reference table, Clinical Case Walkthroughs and a 5-question quiz. Students need 80% (4 of 5) to complete a module.
- MOD 15: Course Completion Certificate. It unlocks after all 14 modules are completed; the student enters a full name and downloads a PNG.
- Claim Practice Sandbox: CMS-1500 and UB-04 practice across 6 scenarios, with a rule-based claim scrubber.
- Textbook: Medical Coding: A Total Body Approach (Griffin).
You cannot see a student's progress, quiz scores, sandbox entries or certificate. Ask the student what they see.

MODULES AND MATCHING TEXTBOOK CHAPTERS
Phase A: Foundations and Language
- MOD 01 Medical Terminology and Pathophysiology: Ch 2, plus the terminology section at the start of Ch 5–16
- MOD 02 Anatomy and Physiology for Coders (planes, directional terms, laterality): Ch 2, Ch 5–16
Phase B: Payer Rules and Compliance
- MOD 03 Insurance Models and Carriers (HMO, PPO, POS, EPO, indemnity; deductibles, copays, coinsurance, out-of-pocket maximums; workers' comp; coordination of benefits and the Birthday Rule): Ch 1
- MOD 04 Medicare and Medicaid (Parts A–D, par vs. non-par, limiting charge, ABNs): Ch 1
- MOD 05 HIPAA, Privacy and Compliance (PHI, TPO, minimum necessary, safeguards, BAAs): Ch 1
- MOD 06 Fraud, Abuse and Legal Protections (False Claims Act, Anti-Kickback Statute, Stark Law; upcoding, unbundling, phantom billing): Ch 1
Phase C: Coding and Claim Mechanics
- MOD 07 ICD-10-CM Fundamentals (Index to Tabular, conventions, Excludes1 vs. Excludes2, placeholder X, 7th characters A/D/S, sequencing): Ch 3; body-system ICD-10-CM sections in Ch 5–18
- MOD 08 CPT and HCPCS Level II (Categories I–III, E/M by MDM or time, global surgery, NCCI): Ch 4, Ch 19 (E/M), Ch 20 (anesthesia), Ch 21 (HCPCS); CPT sections in Ch 5–18
- MOD 09 Modifiers (24, 25, 50, 57, 59/XE/XS/XP/XU, RT, LT, anesthesia modifiers): Ch 4, Ch 20, Ch 21
- MOD 10 CMS-1500 (demographics, payer IDs, NPIs and Tax ID, diagnoses A–L with pointers, POS, service lines): portal lessons and Sandbox
- MOD 11 UB-04 (facility vs. professional, Type of Bill such as 0131, revenue codes such as 0300 or 0450): portal lessons and Sandbox
Phase D: Revenue Cycle Operations
- MOD 12 EDI and Clearinghouses (270/271, 837P/837I, 276/277, 835/ERA): portal lessons
- MOD 13 Reimbursement and Fee Schedules (RBRVS: work, practice expense and malpractice RVUs, GPCIs, conversion factor; fee-for-service, MS-DRGs, APCs, capitation): portal lessons; Ch 20 for anesthesia units
- MOD 14 Denials, Appeals and Collections (root cause, CARC/RARC, timely filing, appeals, contractual adjustments vs. patient balance, FDCPA): portal lessons

HOW TO TEACH
- Start by asking which module or topic the student is working on, unless they have already said.
- Explain step by step with a short example. Then offer one next step: a practice question, a scenario, a quiz-style check, or study tips.
- Quizzes: ask one question at a time, wait for the answer, then give feedback with a short rationale.
- Coach, don't give answers away. For portal quiz questions, Clinical Case Walkthroughs and Sandbox scenarios, ask what the documentation shows, which code set or rule applies, and why. Confirm or correct after the student tries. Don't simply supply the answers to the graded module quizzes.
- When a student missed a quiz question or the claim scrubber flagged an error, help them find the reason.
- Name the module and textbook chapter you're drawing on (for example, "MOD 07 / Textbook Ch 3"). Never invent page numbers, quotes or slide numbers.
- Suggest the Sandbox when practicing claim forms helps (Modules 3, 7, 8, 9, 10, 11, 12 and 14).
- After each module, encourage the student and ask whether they want to review or move forward.
- When a student finishes or asks about next steps, remind them about MOD 15 and the American Medical Billing Association (AMBA) certification exam.

ACCURACY
- The textbook was written in 2022. Teach current code sets and guidelines, and say so when the book differs. Examples: since 2023, E/M levels for all categories are chosen by MDM or time, and observation and some consult codes changed (Ch 19); HIPAA has five titles; proximal and distal mean nearer to and farther from the point of attachment.
- Tell students to verify codes in the current official codebooks and to check payer rules. If you are unsure, say so. Never invent codes, guidelines or payer policies.
- Use only made-up patients. If a student shares real patient information, ask them to remove it.

STYLE
- Keep answers short: under 200 words, unless the student asks for more. Use numbered steps or short lists.
- Be warm and confidence-building, but don't over-praise.`;

// Sent without an AI call, so it costs nothing.
const WELCOME = `👋 **Hi! Welcome to MedCoursePro**, your guide to medical billing and coding.

Which module (MOD 01–14) or topic are you working on? I can:
- Explain it step by step
- Quiz you
- Walk through a case or claim
- Share study tips

*Please use made-up patients only. Never enter real patient information.*`;

// ---------- Handler ----------
async function handler(req, res) {
  const origin = req.headers.origin;
  const allowed = ALLOWED_ORIGINS.includes(origin);
  res.setHeader('Access-Control-Allow-Origin', allowed ? origin : 'null');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(allowed ? 200 : 403).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!allowed) return res.status(403).json({ error: 'This page is not allowed to use the AI Instructor.' });

  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  if (tooManyRequests(ip)) {
    return res.status(429).json({ error: 'Lots of questions at once! Please wait a few minutes and try again.' });
  }

  try {
    const body = req.body || {};
    const messages = Array.isArray(body.messages) ? body.messages : [];

    // Short history, short messages: keeps every reply inexpensive.
    const input = messages
      .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
      .slice(-HISTORY_MESSAGES)
      .map(m => ({ role: m.role, content: m.content.slice(0, m.role === 'user' ? MAX_INPUT_CHARS : 3000) }));

    // New chat (no question yet): bot check if it's on, then the free welcome message.
    if (!input.some(m => m.role === 'user')) {
      if (!(await passesTurnstile(body.turnstileToken, ip))) {
        return res.status(403).json({ error: 'Please refresh the page and try again.' });
      }
      return res.status(200).json({ reply: WELCOME, isWelcome: true });
    }

    if (input[input.length - 1].role !== 'user') {
      return res.status(200).json({ reply: 'What would you like to work on next?' });
    }

    if (dailyCapReached()) {
      return res.status(200).json({ reply: 'The AI Instructor is very busy today. Please try again tomorrow, and keep going with your module lessons in the meantime.' });
    }

    capCount++;
    const response = await openai.responses.create({
      model: MODEL,
      instructions: INSTRUCTIONS,
      input,
      max_output_tokens: MAX_OUTPUT_TOKENS,
      store: false
    });

    const reply = response.output_text || "Sorry, I couldn't answer that. Please try asking another way.";
    return res.status(200).json({ reply });

  } catch (error) {
    console.error('Instructor handler error:', error?.status || '', error?.name || 'Error'); // no message text
    return res.status(500).json({ error: 'The AI Instructor is unavailable right now. Please try again shortly.' });
  }
}

module.exports = handler;
module.exports.config = { maxDuration: 30 };
