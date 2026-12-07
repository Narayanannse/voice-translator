// குரல் மொழிபெயர்ப்பு சர்வர் v2 - Node.js 18+
const http = require('http');
const { WebSocketServer } = require('ws');
const PORT = process.env.PORT || 3000;
const server = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'text/plain' }); r.end('Voice Translator server v3 OK'); });
const wss = new WebSocketServer({ server });
const users = new Map();
const send = (ws, o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };
const E = encodeURIComponent;

// ---------- Push அறிவிப்பு (Firebase) - FIREBASE_KEY இருந்தால் மட்டும் இயங்கும் ----------
let fb = null;
try {
  if (process.env.FIREBASE_KEY) {
    const admin = require('firebase-admin');
    admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_KEY)) });
    fb = admin; console.log('Firebase push ON');
  }
} catch (e) { console.log('Firebase init failed:', e.message); }
const tokens = new Map();      // id -> fcm token (நினைவகம்)
const pending = new Map();     // callee id -> { caller: ws, t: timer }
async function saveToken(id, token) {
  if (tokens.get(id) === token) return;
  tokens.set(id, token);
  if (fb) try { await fb.firestore().collection('vt_tokens').doc(id).set({ token, at: Date.now() }); } catch (e) { console.log('saveToken:', e.message); }
}
async function getToken(id) {
  if (tokens.has(id)) return tokens.get(id);
  if (fb) try { const d = await fb.firestore().collection('vt_tokens').doc(id).get(); if (d.exists) { tokens.set(id, d.data().token); return d.data().token; } } catch (e) { console.log('getToken:', e.message); }
  return null;
}
async function pushCall(id, from) {
  const token = await getToken(id); if (!fb || !token) return false;
  try {
    await fb.messaging().send({ token, data: { type: 'call', from }, android: { priority: 'high', ttl: 45000,
      notification: { channelId: 'calls', title: '\u{1F4DE} ' + from + ' அழைக்கிறார்', body: 'தொட்டு ஆப்பை திறக்கவும்', sound: 'ringtone', defaultVibrateTimings: true } } });
    return true;
  } catch (e) { console.log('push failed:', e.message); if (/registration-token|not-registered/i.test(e.message)) { tokens.delete(id); if (fb) fb.firestore().collection('vt_tokens').doc(id).delete().catch(() => {}); } return false; }
}
// ---------- கணக்கு / உள்நுழைவு (மெயில் + password + தனித்துவமான பயனர் பெயர்) ----------
const crypto = require('crypto');
const NAME_RE = /^[a-z0-9_]{3,20}$/;
const SECRET = process.env.AUTH_SECRET || (process.env.FIREBASE_KEY ? crypto.createHash('sha256').update(process.env.FIREBASE_KEY).digest('hex') : crypto.randomBytes(32).toString('hex'));
const memAcc = new Map(), memMail = new Map(); // Firebase இல்லாதபோது மட்டும் (restart ஆனால் அழியும்)
const sha = x => crypto.createHash('sha256').update(String(x)).digest('hex');
const scrypt = (pw, salt) => new Promise((res, rej) => crypto.scrypt(pw, salt, 32, (e, k) => e ? rej(e) : res(k.toString('hex'))));
const makeToken = name => { const p = Buffer.from(name + '|' + (Date.now() + 90 * 864e5)).toString('base64url'); return p + '.' + crypto.createHmac('sha256', SECRET).update(p).digest('base64url'); };
function verifyToken(t) {
  try {
    const [p, sg] = String(t || '').split('.'); if (!p || !sg) return null;
    const good = crypto.createHmac('sha256', SECRET).update(p).digest('base64url');
    if (sg.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sg), Buffer.from(good))) return null;
    const [name, exp] = Buffer.from(p, 'base64url').toString().split('|');
    return Date.now() < +exp && NAME_RE.test(name) ? name : null;
  } catch { return null; }
}
async function getAcc(name) { if (fb) { const d = await fb.firestore().collection('vt_accounts').doc(name).get(); return d.exists ? d.data() : null; } return memAcc.get(name) || null; }
async function nameByMail(mail) { const h = sha(mail); if (fb) { const d = await fb.firestore().collection('vt_emails').doc(h).get(); return d.exists ? d.data().name : null; } return memMail.get(h) || null; }
async function createAcc(name, email, pw) {
  const salt = crypto.randomBytes(16).toString('hex'), hash = await scrypt(pw, salt), eh = sha(email), rec = { email, salt, hash, at: Date.now() };
  if (fb) {
    const db = fb.firestore();
    await db.runTransaction(async tx => {
      const u = db.collection('vt_accounts').doc(name), e = db.collection('vt_emails').doc(eh);
      const [us, es] = await Promise.all([tx.get(u), tx.get(e)]);
      if (us.exists) throw new Error('NAME'); if (es.exists) throw new Error('MAIL');
      tx.set(u, rec); tx.set(e, { name });
    });
  } else {
    if (memAcc.has(name)) throw new Error('NAME'); if (memMail.has(eh)) throw new Error('MAIL');
    memAcc.set(name, rec); memMail.set(eh, name);
  }
}
// மெயில் அனுப்ப (இலவச Brevo API - HTTPS, Render-ல் தடை இல்லை). BREVO_API_KEY + MAIL_FROM இருந்தால் மட்டும் சரிபார்ப்பு இயங்கும்
const MAILER = !!(process.env.BREVO_API_KEY && process.env.MAIL_FROM);
async function sendMail(to, subject, text) {
  const r = await fetch('https://api.brevo.com/v3/smtp/email', { method: 'POST', headers: { 'api-key': process.env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ sender: { name: 'Voice Translator', email: process.env.MAIL_FROM }, to: [{ email: to }], subject, textContent: text }) });
  if (!r.ok) throw new Error('mail ' + r.status + ' ' + (await r.text()).slice(0, 200));
}
const pendingReg = new Map(); // email -> { salt, hash, code, exp, tries }
async function createAccAuto(email, pw) {
  for (let i = 0; i < 8; i++) {
    const name = String(100000 + crypto.randomInt(900000));
    try { await createAcc(name, email, pw); return name; } catch (e) { if (e.message !== 'NAME') throw e; }
  }
  throw new Error('id busy');
}
const aerr = e => e.message === 'NAME' ? '❌ இந்த பெயர் ஏற்கனவே எடுக்கப்பட்டது - வேறு பெயர் முயலுங்கள்' : e.message === 'MAIL' ? 'இந்த மெயில் ஏற்கனவே பதிவு செய்யப்பட்டுள்ளது - உள்நுழையுங்கள்' : (console.log('auth error:', e.message), 'சர்வர் பிழை - சிறிது நேரம் கழித்து முயலுங்கள்');
function clearPending(id) { const p = pending.get(id); if (p) { clearTimeout(p.t); pending.delete(id); } }

// ---------- மொழிபெயர்ப்பு ----------
const bad = s => !s || /MYMEMORY WARNING|QUERY LENGTH LIMIT|INVALID LANGUAGE|PLEASE SELECT/i.test(s);
async function req(url, opt = {}, ms = 6000) {
  const c = new AbortController(); const t = setTimeout(() => c.abort(), ms);
  try {
    const r = await fetch(url, { ...opt, signal: c.signal, headers: { 'User-Agent': 'Mozilla/5.0', ...(opt.headers || {}) } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}
// இலவச சேவைகள்: எல்லாம் ஒரே நேரத்தில் முயன்று, முதலில் வருவதை எடுக்கும் (வேகம் + நம்பகத்தன்மை)
const engines = [
  ['google', async (t, f, to) => (await req('https://translate.googleapis.com/translate_a/single?client=gtx&sl=' + f + '&tl=' + to + '&dt=t&q=' + E(t)))[0].map(x => x[0]).join('')],
  ['lingva', async (t, f, to) => (await req('https://lingva.ml/api/v1/' + f + '/' + to + '/' + E(t))).translation],
  ['lingva2', async (t, f, to) => (await req('https://lingva.thedaviddelta.com/api/v1/' + f + '/' + to + '/' + E(t))).translation],
  ['mymemory', async (t, f, to) => (await req('https://api.mymemory.translated.net/get?q=' + E(t) + '&langpair=' + (f === 'auto' ? 'Autodetect' : f) + '|' + to + (process.env.MM_EMAIL ? '&de=' + E(process.env.MM_EMAIL) : ''))).responseData.translatedText],
];
// விருப்பம்: இலவச Gemini key இருந்தால் பேச்சு வழக்கு தமிழ் மிக நன்றாக மொழிபெயரும்
const GKEY = process.env.GEMINI_API_KEY;
const GMODELS = [...new Set([process.env.GEMINI_MODEL, 'gemini-3.8-flash', 'gemini-3.5-flash-lite'].filter(Boolean))];
const LN = { ta: 'Tamil', hi: 'Hindi', en: 'English', te: 'Telugu', kn: 'Kannada', ml: 'Malayalam', bn: 'Bengali', mr: 'Marathi', gu: 'Gujarati', pa: 'Punjabi', ur: 'Urdu' };
async function gemini(text, from, to) {
  const sys = 'You are a live phone-call interpreter. Translate the speaker\'s words from ' + (LN[from] || from) + ' to ' + (LN[to] || to) +
    '. The text comes from speech recognition: the speaker may mix in English words, and the recognizer may have written English words in the native script (for example Tamil letters spelling "how are you"). Always translate the MEANING into natural ' + (LN[to] || to) + ', never just transliterate. The text is spoken, colloquial language and may contain small recognition errors; use context to fix them. ' +
    'Keep meaning, tone and register natural, the way a native speaker would say it in conversation. Output ONLY the translation, nothing else.';
  for (const model of [...GMODELS]) {
    try {
      const r = await req('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': GKEY },
        body: JSON.stringify({ systemInstruction: { parts: [{ text: sys }] }, contents: [{ parts: [{ text }] }], generationConfig: { temperature: 0.2 } })
      }, 9000);
      const out = (r.candidates[0].content.parts || []).map(p => p.text || '').join('').trim();
      if (out) { const i = GMODELS.indexOf(model); if (i > 0) GMODELS.unshift(GMODELS.splice(i, 1)[0]); return out; }
    } catch (e) { console.log('gemini', model, 'failed:', e.message); }
  }
  throw new Error('gemini unavailable');
}
const norm = s => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const latin = s => (String(s).match(/[A-Za-z]/g) || []).length > String(s).replace(/\s/g, '').length * 0.5;
async function translate(text, from, to) {
  // உரை ஆங்கில எழுத்தில் இருந்தால் (மூல மொழி என்னவாக இருந்தாலும்) மொழியை தானாக கண்டறியும்
  const src = latin(text) && from !== 'en' ? 'auto' : from;
  if (from === to && !(src === 'auto' && to !== 'en')) return text;
  if (GKEY) { try { return await gemini(text, from, to); } catch (e) {} }
  const s2 = src === to ? 'auto' : src;
  try {
    return await Promise.any(engines.map(([n, fn]) => fn(text, s2, to).then(o => {
      // மொழிபெயர்ப்பு = மூல உரையே என்றால் அதை ஏற்காமல் வேறு சேவையின் பதிலை எடுக்கும்
      if (bad(o) || (norm(o) === norm(text) && norm(text).length > 3)) throw new Error(n + ' bad/unchanged');
      return o;
    })));
  } catch (e) { console.log('ALL free translators failed:', (e.errors || []).map(x => x.message).join(' | ')); return null; }
}

// ---------- அழைப்பு ----------
function cleanup(ws) {
  if (ws.id && users.get(ws.id) === ws) users.delete(ws.id);
  if (ws.peer) { send(ws.peer, { t: 'ended' }); ws.peer.peer = null; ws.peer = null; }
  if (ws.calling) { clearPending(ws.calling); send(users.get(ws.calling), { t: 'ended' }); ws.calling = null; }
}
wss.on('connection', ws => {
  ws.alive = true;
  ws.on('pong', () => (ws.alive = true));
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    switch (m.t) {
      case 'reg': {
        const id = verifyToken(m.auth);
        if (!id) return send(ws, { t: 'authfail' });
        const old = users.get(id); if (old && old !== ws) { try { old.close(); } catch {} }
        ws.id = id; ws.lang = m.lang || 'en'; users.set(id, ws); send(ws, { t: 'ok', name: id });
        if (m.token) saveToken(id, String(m.token));
        // ஆப் மூடியிருந்தபோது வந்த அழைப்பு காத்திருந்தால் இப்போது ரிங் காட்டும்
        { const p = pending.get(id); if (p && p.caller.calling === id && p.caller.readyState === 1) { clearPending(id); send(ws, { t: 'incoming', from: p.caller.id, lang: p.caller.lang }); } }
        break;
      }
      case 'check': {
        const n = String(m.name || '').trim().toLowerCase();
        if (!NAME_RE.test(n)) return send(ws, { t: 'avail', name: n, ok: false, reason: '3-20 எழுத்து / எண் / _ மட்டும்' });
        getAcc(n).then(a => send(ws, { t: 'avail', name: n, ok: !a })).catch(e => send(ws, { t: 'avail', name: n, ok: false, reason: aerr(e) }));
        break;
      }
      case 'register': {
        if ((ws.tries = (ws.tries || 0) + 1) > 20) return ws.close();
        const email = String(m.email || '').trim().toLowerCase(), pw = String(m.password || '');
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(ws, { t: 'autherr', msg: 'சரியான மெயில் ஐடி தேவை' });
        if (pw.length < 6) return send(ws, { t: 'autherr', msg: 'Password குறைந்தது 6 எழுத்து' });
        (async () => {
          if (await nameByMail(email)) throw new Error('MAIL');
          if (!MAILER) { const id = await createAccAuto(email, pw); return send(ws, { t: 'authok', auth: makeToken(id), name: id }); }
          const code = String(crypto.randomInt(100000, 1000000));
          pendingReg.set(email, { pw, code, exp: Date.now() + 10 * 60000, tries: 0 });
          if (process.env.MAIL_DEBUG) console.log('CODE', email, code);
          else await sendMail(email, 'Voice Translator - உங்கள் சரிபார்ப்பு குறியீடு', 'உங்கள் குறியீடு: ' + code + '\n(10 நிமிடம் மட்டும் செல்லும்)\nYour verification code: ' + code);
          send(ws, { t: 'needcode', email });
        })().catch(e => send(ws, { t: 'autherr', msg: aerr(e) }));
        break;
      }
      case 'verify': {
        if ((ws.tries = (ws.tries || 0) + 1) > 20) return ws.close();
        const email = String(m.email || '').trim().toLowerCase(), p = pendingReg.get(email);
        if (!p || Date.now() > p.exp) return send(ws, { t: 'autherr', msg: 'குறியீடு காலாவதி - மீண்டும் பதிவு செய்யுங்கள்' });
        if (++p.tries > 5) { pendingReg.delete(email); return send(ws, { t: 'autherr', msg: 'அதிக தவறு - மீண்டும் பதிவு செய்யுங்கள்' }); }
        if (String(m.code || '').trim() !== p.code) return send(ws, { t: 'autherr', msg: '❌ குறியீடு தவறு' });
        pendingReg.delete(email);
        createAccAuto(email, p.pw).then(id => send(ws, { t: 'authok', auth: makeToken(id), name: id })).catch(e => send(ws, { t: 'autherr', msg: aerr(e) }));
        break;
      }
      case 'login': {
        if ((ws.tries = (ws.tries || 0) + 1) > 20) return ws.close();
        const idf = String(m.email || '').trim().toLowerCase(), pw = String(m.password || '');
        (async () => {
          const name = idf.includes('@') ? await nameByMail(idf) : idf;
          const a = name && NAME_RE.test(name) ? await getAcc(name) : null;
          const bad = () => send(ws, { t: 'autherr', msg: 'மெயில் / பயனர் பெயர் அல்லது password தவறு' });
          if (!a) return bad();
          const h = await scrypt(pw, a.salt);
          if (!crypto.timingSafeEqual(Buffer.from(h), Buffer.from(a.hash))) return bad();
          send(ws, { t: 'authok', auth: makeToken(name), name });
        })().catch(e => send(ws, { t: 'autherr', msg: aerr(e) }));
        break;
      }
      case 'lang': ws.lang = m.lang || ws.lang; break;
      case 'call': {
        const to = String(m.to || '').trim().toLowerCase(), target = users.get(to);
        if (to === ws.id) return send(ws, { t: 'unavail' });
        if (!target) {
          // ஆப் மூடியிருந்தால் push அனுப்பி 45 விநாடி காத்திருக்கும்
          if (!fb) return send(ws, { t: 'unavail' });
          pushCall(to, ws.id).then(ok => {
            if (!ok) return send(ws, { t: 'unavail' });
            clearPending(to); ws.calling = to;
            pending.set(to, { caller: ws, t: setTimeout(() => { pending.delete(to); if (ws.calling === to) { ws.calling = null; send(ws, { t: 'unavail' }); } }, 45000) });
          });
          return;
        }
        if (target.peer || ws.peer) return send(ws, { t: 'busy' });
        ws.calling = to; send(target, { t: 'incoming', from: ws.id, lang: ws.lang }); break;
      }
      case 'cancel': { clearPending(ws.calling); send(users.get(ws.calling), { t: 'ended' }); ws.calling = null; break; }
      case 'accept': {
        const caller = users.get(m.from);
        if (!caller || caller.calling !== ws.id) return send(ws, { t: 'ended' });
        caller.calling = null; caller.peer = ws; ws.peer = caller;
        send(caller, { t: 'start', peer: ws.id, peerLang: ws.lang });
        send(ws, { t: 'start', peer: caller.id, peerLang: caller.lang }); break;
      }
      case 'reject': { const c = users.get(m.from); if (c) { c.calling = null; send(c, { t: 'rejected' }); } break; }
      case 'say': {
        if (!ws.peer || !m.text) return;
        const text = String(m.text).slice(0, 500), id = m.id;
        if (m.lang) ws.lang = m.lang;
        // ஒவ்வொருவரின் வாக்கியங்களும் வரிசை மாறாமல் செல்லும்
        ws.q = (ws.q || Promise.resolve()).then(async () => {
          const dest = ws.peer; if (!dest) return;
          const tr = await translate(text, ws.lang, dest.lang);
          const pair = ws.lang + '>' + dest.lang;
          console.log('say', pair, JSON.stringify(text), '=>', JSON.stringify(tr));
          send(dest, { t: 'msg', text: tr || text, orig: text, fail: !tr, pair });
          send(ws, { t: 'sent', id, text: tr || '', fail: !tr, pair });
        }).catch(e => console.log('say error:', e.message));
        break;
      }
      case 'end': { if (ws.peer) { send(ws.peer, { t: 'ended' }); ws.peer.peer = null; ws.peer = null; } break; }
    }
  });
  ws.on('close', () => cleanup(ws));
  ws.on('error', () => {});
});
setInterval(() => wss.clients.forEach(ws => { if (!ws.alive) return ws.terminate(); ws.alive = false; ws.ping(); }), 30000);
server.listen(PORT, () => console.log('Server running on', PORT, GKEY ? '(Gemini ON)' : '(free translators only)'));
