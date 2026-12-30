#!/usr/bin/env node
'use strict';

/**
 * Telegram bot: one chat for Gemini (free AI Studio key) and Claude (Claude Code CLI
 * running on this machine with a Claude subscription login).
 *
 * No dependencies. Node 20+.
 *
 * Commands:
 *   /start  /help          help
 *   /both <text>           ask both, show both answers
 *   /claude <text>         Claude only
 *   /gemini <text>         Gemini only
 *   /mode                  pick the default model with buttons
 *   /reset                 forget the conversation history
 *   /status                check keys and the Claude login
 *   /id                    show your Telegram user id
 *
 * Plain text with no command uses the default mode.
 */

const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

// ---------------------------------------------------------------- config

const DEFAULT_SYSTEM_PROMPT = [
  'You are replying inside a Telegram chat.',
  'Answer in the language the user writes in (Egyptian Arabic stays Egyptian Arabic).',
  'Be direct and useful. Short paragraphs, no tables, no markdown headings.',
  'If the question is unclear, ask one short question.',
].join(' ');

// ALLOWED_USER_IDS from the environment, or from an allow.txt beside bot.js
// (one id or @username per line) when the environment has none.
function readAllowFile() {
  try {
    const file = path.join(__dirname, 'allow.txt');
    if (!fs.existsSync(file)) return '';
    return fs.readFileSync(file, 'utf8').replace(/[\s,]+/g, ',');
  } catch {
    return '';
  }
}

const CFG = {
  telegramToken: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),
  geminiKey: (process.env.GEMINI_API_KEY || '').trim(),
  geminiModel: (process.env.GEMINI_MODEL || 'gemini-3.8-flash').trim(),
  claudeModel: (process.env.CLAUDE_MODEL || 'sonnet').trim(),
  claudeBin: (process.env.CLAUDE_BIN || 'claude').trim(),
  claudeToken: (process.env.CLAUDE_OAUTH_TOKEN || process.env.CLAUDE_CODE_OAUTH_TOKEN || '').trim(),
  // PUBLIC_URL wins; on Render the platform supplies RENDER_EXTERNAL_URL.
  publicUrl: (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '')
    .trim()
    .replace(/\/+$/, ''),
  port: Number(process.env.PORT || 10000), // Render forwards to PORT, default 10000
  allowed: (process.env.ALLOWED_USER_IDS || readAllowFile())
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  defaultMode: ['both', 'claude', 'gemini'].includes((process.env.DEFAULT_MODE || '').toLowerCase())
    ? (process.env.DEFAULT_MODE || 'both').toLowerCase()
    : 'both',
  historyTurns: Math.max(0, Math.min(20, Number(process.env.HISTORY_TURNS || 8))),
  claudeTimeoutMs: Math.max(30, Number(process.env.CLAUDE_TIMEOUT_SECONDS || 240)) * 1000,
  geminiTimeoutMs: Math.max(15, Number(process.env.GEMINI_TIMEOUT_SECONDS || 90)) * 1000,
  systemPrompt: (process.env.SYSTEM_PROMPT || DEFAULT_SYSTEM_PROMPT).trim(),
  maxInput: 4000,
};

// Claude is optional: with no token (and no local `claude` login) the bot runs Gemini-only
// and says so, instead of failing.
const CLAUDE_ENABLED =
  Boolean(CFG.claudeToken) ||
  ['1', 'true', 'yes'].includes(String(process.env.CLAUDE_LOGIN_LOCAL || '').toLowerCase());

const CLAUDE_OFF = [
  '🤖 Claude مش متسجل على البوت لسه.',
  'لما يبقى عندك اشتراك Claude وتعمل setup-token على كمبيوتر، ضيف التوكن في إعدادات البوت وهو هيشتغل.',
  'دلوقتي البوت شغال بجيميناي.',
].join(' ');

const MAX_MESSAGE = 3800; // Telegram allows 4096; leave room for a label

// ---------------------------------------------------------------- state

const histories = new Map(); // chatId -> [{role:'user'|'assistant', text}]
const modes = new Map(); // chatId -> 'both' | 'claude' | 'gemini'
const queues = new Map(); // chatId -> promise chain

function fallbackMode() {
  return !CLAUDE_ENABLED && CFG.defaultMode === 'both' ? 'gemini' : CFG.defaultMode;
}

function modeFor(chatId) {
  return modes.get(chatId) || fallbackMode();
}

function pushHistory(chatId, userText, assistantText) {
  if (CFG.historyTurns === 0) return;
  const list = histories.get(chatId) || [];
  list.push({ role: 'user', text: userText });
  list.push({ role: 'assistant', text: assistantText });
  while (list.length > CFG.historyTurns * 2) list.shift();
  histories.set(chatId, list);
}

function historyFor(chatId) {
  return histories.get(chatId) || [];
}

// ---------------------------------------------------------------- text helpers

function chunkText(text, size = MAX_MESSAGE) {
  const out = [];
  let rest = String(text || '').trim();
  if (!rest) return [''];
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size);
    if (cut < size * 0.5) cut = rest.lastIndexOf(' ', size);
    if (cut < size * 0.5) cut = size;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

function clip(text, max) {
  const s = String(text || '');
  return s.length > max ? s.slice(0, max) + ' …' : s;
}

function transcriptForClaude(history, prompt) {
  const lines = history.map((m) => (m.role === 'user' ? 'User: ' : 'You: ') + clip(m.text, 1200));
  lines.push('User: ' + prompt);
  lines.push('You:');
  return lines.join('\n\n');
}

function geminiContents(history, prompt) {
  const contents = [];
  for (const m of history) {
    const role = m.role === 'user' ? 'user' : 'model';
    const last = contents[contents.length - 1];
    if (last && last.role === role) {
      last.parts[0].text += '\n\n' + clip(m.text, 2000);
    } else {
      contents.push({ role, parts: [{ text: clip(m.text, 2000) }] });
    }
  }
  while (contents.length && contents[0].role !== 'user') contents.shift();
  const last = contents[contents.length - 1];
  if (last && last.role === 'user') {
    last.parts[0].text += '\n\n' + prompt;
  } else {
    contents.push({ role: 'user', parts: [{ text: prompt }] });
  }
  return contents;
}

// ---------------------------------------------------------------- telegram

const TG_BASE = (process.env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '');
const GEMINI_BASE = (
  process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com'
).replace(/\/+$/, '');

function tgApiUrl(method) {
  return `${TG_BASE}/bot${CFG.telegramToken}/${method}`;
}

async function tg(method, params, timeoutMs = 30000) {
  const res = await fetch(tgApiUrl(method), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params || {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.json().catch(() => ({}));
  if (!body.ok) {
    const err = new Error(`Telegram ${method} failed: ${body.description || res.status}`);
    err.tgCode = body.error_code;
    throw err;
  }
  return body.result;
}

async function send(chatId, text, extra) {
  const parts = chunkText(text);
  let last = null;
  for (const part of parts) {
    last = await tg('sendMessage', {
      chat_id: chatId,
      text: part || '(فاضي)',
      disable_web_page_preview: true,
      ...(extra || {}),
    });
  }
  return last;
}

function startTyping(chatId) {
  const ping = () => {
    tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
  };
  ping();
  const timer = setInterval(ping, 4500);
  return () => clearInterval(timer);
}

// ---------------------------------------------------------------- gemini

async function askGemini(chatId, prompt) {
  if (!CFG.geminiKey) throw new Error('GEMINI_API_KEY مش متسجل في إعدادات البوت.');
  const url = `${GEMINI_BASE}/v1beta/models/${encodeURIComponent(
    CFG.geminiModel,
  )}:generateContent`;
  const payload = {
    systemInstruction: { parts: [{ text: CFG.systemPrompt }] },
    contents: geminiContents(historyFor(chatId), prompt),
    generationConfig: { temperature: 0.7, maxOutputTokens: 2048 },
  };
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': CFG.geminiKey },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(CFG.geminiTimeoutMs),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body?.error?.message || `HTTP ${res.status}`;
    throw new Error(`Gemini: ${msg}`);
  }
  if (body?.promptFeedback?.blockReason) {
    throw new Error(`Gemini رفض السؤال (${body.promptFeedback.blockReason}).`);
  }
  const candidate = body?.candidates?.[0];
  const parts = candidate?.content?.parts || [];
  const text = parts
    .filter((p) => p && typeof p.text === 'string' && !p.thought)
    .map((p) => p.text)
    .join('')
    .trim();
  if (!text) {
    throw new Error(
      candidate?.finishReason && candidate.finishReason !== 'STOP'
        ? `Gemini وقف (${candidate.finishReason}).`
        : 'Gemini رجع رد فاضي.',
    );
  }
  return text;
}

// ---------------------------------------------------------------- claude

function parseClaudeJson(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) return null;
  const candidates = [raw];
  const lines = raw.split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) candidates.push(lines[i]);
  for (const c of candidates) {
    try {
      const obj = JSON.parse(c);
      if (obj && typeof obj === 'object' && ('result' in obj || obj.type === 'result')) return obj;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

function askClaude(chatId, prompt) {
  return new Promise((resolve, reject) => {
    let workdir;
    try {
      workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-claude-'));
    } catch {
      workdir = os.tmpdir();
    }
    const args = [
      '-p',
      transcriptForClaude(historyFor(chatId), prompt),
      '--output-format',
      'json',
      '--model',
      CFG.claudeModel,
      '--max-turns',
      '3',
      '--permission-mode',
      'dontAsk',
      '--disallowedTools',
      '*',
      '--append-system-prompt',
      CFG.systemPrompt,
    ];
    const env = { ...process.env, DISABLE_AUTOUPDATER: '1' };
    delete env.ANTHROPIC_API_KEY; // never bill the API by accident
    delete env.ANTHROPIC_AUTH_TOKEN;
    if (CFG.claudeToken) env.CLAUDE_CODE_OAUTH_TOKEN = CFG.claudeToken;

    let child;
    try {
      child = spawn(CFG.claudeBin, args, { cwd: workdir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      cleanup();
      reject(new Error(`مش لاقي أمر claude على السيرفر (${e.message}).`));
      return;
    }

    let stdout = '';
    let stderr = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      cleanup();
      reject(new Error(`Claude خد وقت أكتر من ${Math.round(CFG.claudeTimeoutMs / 1000)} ثانية.`));
    }, CFG.claudeTimeoutMs);

    function cleanup() {
      clearTimeout(timer);
      try {
        fs.rmSync(workdir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }

    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (e) => {
      if (done) return;
      done = true;
      cleanup();
      reject(new Error(`مش قادر أشغل claude: ${e.message}`));
    });
    child.on('close', (code, signal) => {
      if (done) return;
      done = true;
      cleanup();
      if (signal === 'SIGKILL' && code === null) {
        reject(new Error('Claude اتقفل فجأة. غالبًا الذاكرة مش كفاية على الاستضافة.'));
        return;
      }
      const parsed = parseClaudeJson(stdout);
      if (code === 137) {
        reject(new Error('السيرفر قتل Claude (الذاكرة مش كفاية). شوف الملحق في الدليل.'));
        return;
      }
      if (!parsed) {
        const detail = (stderr || stdout || '').trim().split('\n').slice(-3).join(' ').slice(0, 400);
        reject(new Error(`Claude مرجعش رد مفهوم${detail ? ': ' + detail : '.'}`));
        return;
      }
      if (parsed.is_error) {
        const r = String(parsed.result || '').trim();
        reject(new Error(`Claude: ${r || 'حصل خطأ.'}`));
        return;
      }
      const text = String(parsed.result || '').trim();
      if (!text) {
        reject(new Error('Claude رجع رد فاضي.'));
        return;
      }
      resolve(text);
    });
  });
}

async function claudeAuthStatus() {
  return new Promise((resolve) => {
    const env = { ...process.env, DISABLE_AUTOUPDATER: '1' };
    delete env.ANTHROPIC_API_KEY;
    if (CFG.claudeToken) env.CLAUDE_CODE_OAUTH_TOKEN = CFG.claudeToken;
    let out = '';
    const child = spawn(CFG.claudeBin, ['auth', 'status', '--text'], { env });
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (out += d.toString()));
    child.on('error', (e) => resolve(`مش لاقي claude: ${e.message}`));
    child.on('close', () => resolve(out.trim() || 'مفيش نتيجة'));
  });
}

// ---------------------------------------------------------------- replies

const HELP = [
  'بوت واحد، موديلين: Claude و Gemini.',
  '',
  '/both سؤالك — الاتنين يجاوبوا',
  '/claude سؤالك — Claude بس',
  '/gemini سؤالك — Gemini بس',
  '/mode — تختار الافتراضي من زرار',
  '/reset — يمسح الهيستوري',
  '/status — حالة المفاتيح',
  '',
  'لو بعتت كلام عادي من غير أمر، بيرد بالموديل الافتراضي.',
  '',
  CLAUDE_ENABLED ? '' : '(Claude مش متسجل لسه، فكل الأوامر بترد بجيميناي.)',
].filter((l, i, a) => !(l === '' && a[i + 1] === '')).join('\n');

function label(mode) {
  return mode === 'claude' ? '🤖 Claude' : mode === 'gemini' ? '✨ Gemini' : '🤖 Claude + ✨ Gemini';
}

async function answer(chatId, prompt, wanted) {
  const stopTyping = startTyping(chatId);
  try {
    const jobs = [];
    const wantClaude = wanted === 'claude' || wanted === 'both';
    const wantGemini = wanted === 'gemini' || wanted === 'both';

    if (wantClaude && !CLAUDE_ENABLED) {
      if (wanted === 'claude') {
        await send(chatId, CLAUDE_OFF);
        return;
      }
    } else if (wantClaude) {
      jobs.push(['claude', askClaude(chatId, prompt)]);
    }
    if (wantGemini) jobs.push(['gemini', askGemini(chatId, prompt)]);

    const results = await Promise.allSettled(jobs.map(([, p]) => p));
    let answered = null;

    for (let i = 0; i < jobs.length; i++) {
      const name = jobs[i][0];
      const r = results[i];
      if (r.status === 'fulfilled') {
        const head = wanted === 'both' ? (name === 'claude' ? '🤖 Claude' : '✨ Gemini') : null;
        await send(chatId, head ? `${head}\n\n${r.value}` : r.value);
        if (!answered) answered = r.value;
      } else {
        const who = name === 'claude' ? 'Claude' : 'Gemini';
        await send(chatId, `⚠️ ${who} معلش: ${r.reason?.message || r.reason}`);
      }
    }

    if (wanted === 'both' && !CLAUDE_ENABLED) {
      await send(chatId, 'ملاحظة: Claude مش متسجل على البوت لسه، فالرد اللي فوق من جيميناي بس.');
    }

    if (answered) pushHistory(chatId, prompt, answered);
  } finally {
    stopTyping();
  }
}

function isAllowed(userId) {
  if (!CFG.allowed.length) return true;
  return CFG.allowed.includes(String(userId));
}

async function handleMessage(msg) {
  const chatId = msg.chat?.id;
  const userId = msg.from?.id;
  if (!chatId) return;

  if (!isAllowed(userId)) {
    await send(chatId, 'البوت ده خاص، مش مسموح لك تستخدمه.');
    return;
  }

  const raw = (msg.text || '').trim();
  if (!raw) {
    if (msg.voice || msg.audio) {
      await send(chatId, 'مش بسمع فويس نوت. اكتب الكلام وأنا أجاوب.');
    } else if (msg.photo || msg.document) {
      await send(chatId, 'مش بقدر أقرا صور أو ملفات هنا. ابعت نص.');
    }
    return;
  }

  const m = raw.match(/^\/([a-zA-Z_]+)(?:@\w+)?\s*([\s\S]*)$/);
  const cmd = m ? m[1].toLowerCase() : null;
  const rest = m ? m[2].trim() : raw;

  if (cmd) {
    if (['start', 'help'].includes(cmd)) {
      await send(chatId, HELP);
      return;
    }
    if (cmd === 'id') {
      await send(chatId, `Telegram user id: ${userId}\nchat id: ${chatId}`);
      return;
    }
    if (cmd === 'reset') {
      histories.delete(chatId);
      await send(chatId, 'مسحت الهيستوري. نبدأ من جديد.');
      return;
    }
    if (cmd === 'status') {
      const auth = CLAUDE_ENABLED ? await claudeAuthStatus() : 'مش متسجل، البوت شغال بجيميناي بس';
      const lines = [
        `Gemini key: ${CFG.geminiKey ? 'متسجل ✅' : 'ناقص ❌'}`,
        `Gemini model: ${CFG.geminiModel}`,
        `Claude: ${CLAUDE_ENABLED ? 'متسجل ✅' : 'مش متسجل ❌ (اختياري)'}`,
        `Claude login: ${auth}`,
        `الوضع الافتراضي: ${label(modeFor(chatId))}`,
      ];
      await send(chatId, lines.join('\n'));
      return;
    }
    if (cmd === 'mode') {
      const current = modeFor(chatId);
      await send(chatId, `الافتراضي دلوقتي: ${label(current)}`, {
        reply_markup: {
          inline_keyboard: [
            [
              { text: 'الاتنين مع بعض', callback_data: 'mode:both' },
              { text: 'Claude', callback_data: 'mode:claude' },
              { text: 'Gemini', callback_data: 'mode:gemini' },
            ],
          ],
        },
      });
      return;
    }
    if (['both', 'claude', 'gemini'].includes(cmd)) {
      if (!rest) {
        await send(chatId, `اكتب السؤال بعد الأمر، مثال: /${cmd} اشرحلي الفرق بين الهوية واللوجو`);
        return;
      }
      await answer(chatId, rest.slice(0, CFG.maxInput), cmd);
      return;
    }
    await send(chatId, 'أمر مش معروف. /help');
    return;
  }

  await answer(chatId, raw.slice(0, CFG.maxInput), modeFor(chatId));
}

async function handleCallback(cb) {
  const chatId = cb.message?.chat?.id;
  if (!chatId || !isAllowed(cb.from?.id)) return;
  const data = String(cb.data || '');
  if (data.startsWith('mode:')) {
    const picked = data.slice(5);
    if (['both', 'claude', 'gemini'].includes(picked)) {
      modes.set(chatId, picked);
      await tg('answerCallbackQuery', { callback_query_id: cb.id, text: 'تم' }).catch(() => {});
      await send(chatId, `تمام، الافتراضي بقى: ${label(picked)}`);
      return;
    }
  }
  await tg('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
}

function enqueue(chatId, job) {
  const prev = queues.get(chatId) || Promise.resolve();
  const next = prev.then(job, job).catch((e) => console.error('job failed:', e));
  queues.set(chatId, next);
  next.finally(() => {
    if (queues.get(chatId) === next) queues.delete(chatId);
  });
  return next;
}

async function dispatch(update) {
  try {
    if (update.message) {
      const chatId = update.message.chat?.id;
      if (!chatId) return;
      enqueue(chatId, () => handleMessage(update.message));
    } else if (update.callback_query) {
      const chatId = update.callback_query.message?.chat?.id || 'cb';
      enqueue(chatId, () => handleCallback(update.callback_query));
    }
  } catch (e) {
    console.error('dispatch error:', e);
  }
}

// ---------------------------------------------------------------- transports

let running = true;

async function pollLoop() {
  let offset = 0;
  console.log('mode: long polling');
  while (running) {
    try {
      const updates = await tg(
        'getUpdates',
        { offset, timeout: 50, allowed_updates: ['message', 'callback_query'] },
        70000,
      );
      for (const u of updates || []) {
        offset = u.update_id + 1;
        dispatch(u);
      }
    } catch (e) {
      console.error('poll error:', e.message);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

function webhookSecret() {
  return crypto.createHash('sha256').update(CFG.telegramToken).digest('hex').slice(0, 40);
}

async function webhookServer() {
  const secret = webhookSecret();
  const pathName = '/telegram';
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('bot is alive');
      return;
    }
    if (req.method === 'POST' && req.url === pathName) {
      if (req.headers['x-telegram-bot-api-secret-token'] !== secret) {
        res.writeHead(401);
        res.end('no');
        return;
      }
      let body = '';
      req.on('data', (c) => {
        body += c;
        if (body.length > 1e6) req.destroy();
      });
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok');
        try {
          dispatch(JSON.parse(body));
        } catch (e) {
          console.error('bad update:', e.message);
        }
      });
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(CFG.port, '0.0.0.0', resolve));
  console.log(`mode: webhook on port ${CFG.port}`);
  const hookUrl = `${CFG.publicUrl}${pathName}`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await tg('setWebhook', {
        url: hookUrl,
        secret_token: secret,
        allowed_updates: ['message', 'callback_query'],
        drop_pending_updates: false,
      });
      console.log('webhook set to', hookUrl);
      return;
    } catch (e) {
      console.error(`setWebhook failed (${attempt}/3):`, e.message);
      if (attempt < 3) await new Promise((r) => setTimeout(r, 5000));
    }
  }
  console.error(
    'تحذير: مش قادر أسجل الويبهوك. اتأكد إن PUBLIC_URL مكتوب صح وفيه https. البوت شغال بس مش هيوصله رسايل.',
  );
}

// ---------------------------------------------------------------- self test

function runSelfTest() {
  const assert = (cond, name) => {
    if (!cond) {
      console.error('FAIL', name);
      process.exit(1);
    }
    console.log('ok  ', name);
  };

  const long = 'a'.repeat(9000);
  const chunks = chunkText(long);
  assert(chunks.length === 3 && chunks.every((c) => c.length <= MAX_MESSAGE), 'chunkText splits under limit');
  assert(chunkText('hello\nworld').length === 1, 'chunkText keeps short text');
  assert(chunkText('').length === 1, 'chunkText handles empty');

  const hist = [
    { role: 'user', text: 'hi' },
    { role: 'assistant', text: 'hello' },
    { role: 'user', text: 'q2' },
  ];
  const g = geminiContents(hist, 'now');
  assert(g.length === 3 && g[0].role === 'user' && g[1].role === 'model', 'gemini roles map');
  assert(g[g.length - 1].role === 'user' && g[g.length - 1].parts[0].text.endsWith('now'), 'prompt appended');

  const g2 = geminiContents([{ role: 'assistant', text: 'orphan' }], 'q');
  assert(g2.length === 1 && g2[0].role === 'user', 'leading model turn dropped');

  const t = transcriptForClaude(hist, 'now');
  assert(t.includes('User: hi') && t.includes('You: hello') && t.trimEnd().endsWith('You:'), 'claude transcript');

  const parsed = parseClaudeJson(
    'noise line\n{"type":"result","subtype":"success","result":"answer","is_error":false}\n',
  );
  assert(parsed && parsed.result === 'answer', 'parseClaudeJson finds json among noise');
  assert(parseClaudeJson('not json') === null, 'parseClaudeJson rejects junk');

  assert(clip('abcdef', 3).startsWith('abc'), 'clip');
  console.log('\nall good');
}

// ---------------------------------------------------------------- boot

function checkConfig() {
  const problems = [];
  if (!CFG.telegramToken) problems.push('TELEGRAM_BOT_TOKEN ناقص');
  if (!CFG.geminiKey) problems.push('GEMINI_API_KEY ناقص (Gemini مش هيشتغل)');
  if (!CLAUDE_ENABLED) {
    console.log('info: Claude مش متسجل، البوت هيشتغل بجيميناي بس.');
  }
  for (const p of problems) console.warn('warn:', p);
  if (!CFG.telegramToken) {
    console.error('لازم TELEGRAM_BOT_TOKEN.');
    process.exit(1);
  }
}

async function main() {
  if (process.argv.includes('--selftest')) {
    runSelfTest();
    return;
  }
  checkConfig();
  const me = await tg('getMe', {}).catch((e) => {
    console.error('Telegram token مش شغال:', e.message);
    process.exit(1);
  });
  console.log(`bot: @${me.username}`);
  console.log(
    `default mode: ${fallbackMode()} | gemini: ${CFG.geminiModel} | claude: ${
      CLAUDE_ENABLED ? CFG.claudeModel : 'off (no token)'
    }`,
  );

  if (CFG.publicUrl) {
    await webhookServer();
  } else {
    await tg('deleteWebhook', { drop_pending_updates: false }).catch(() => {});
    pollLoop();
  }

  const shutdown = async () => {
    running = false;
    console.log('bye');
    setTimeout(() => process.exit(0), 300);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((e) => {
  console.error('fatal:', e);
  process.exit(1);
});
