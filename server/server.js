// குரல் மொழிபெயர்ப்பு சர்வர் - Node.js 18+ (இலவச Render/Railway-இல் இயங்கும்)
const http = require('http');
const { WebSocketServer } = require('ws');
const PORT = process.env.PORT || 3000;
const server = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'text/plain' }); r.end('Voice Translator server OK'); });
const wss = new WebSocketServer({ server });
const users = new Map(); // id -> ws
const send = (ws, o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };

// இலவச மொழிபெயர்ப்பு: முதலில் Google gtx (இலவசம், அதிகாரப்பூர்வமற்றது), தோல்வியுற்றால் MyMemory
async function translate(text, from, to) {
  if (from === to) return text;
  try {
    const u = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=' + from + '&tl=' + to + '&dt=t&q=' + encodeURIComponent(text);
    const j = await (await fetch(u)).json();
    const out = j[0].map(x => x[0]).join('');
    if (out) return out;
  } catch (e) {}
  try {
    const u = 'https://api.mymemory.translated.net/get?q=' + encodeURIComponent(text) + '&langpair=' + from + '|' + to;
    const j = await (await fetch(u)).json();
    if (j.responseData && j.responseData.translatedText) return j.responseData.translatedText;
  } catch (e) {}
  return null;
}

function cleanup(ws) {
  if (ws.id && users.get(ws.id) === ws) users.delete(ws.id);
  if (ws.peer) { send(ws.peer, { t: 'ended' }); ws.peer.peer = null; ws.peer = null; }
  if (ws.calling) { send(users.get(ws.calling), { t: 'ended' }); ws.calling = null; }
}

wss.on('connection', ws => {
  ws.alive = true;
  ws.on('pong', () => (ws.alive = true));
  ws.on('message', async raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    switch (m.t) {
      case 'reg': {
        const id = String(m.id || '').trim().toLowerCase().slice(0, 30);
        if (!id) return;
        const old = users.get(id); if (old && old !== ws) { try { old.close(); } catch {} }
        ws.id = id; ws.lang = m.lang || 'en'; users.set(id, ws); send(ws, { t: 'ok' }); break;
      }
      case 'lang': ws.lang = m.lang || ws.lang; break;
      case 'call': {
        const to = String(m.to || '').trim().toLowerCase(), target = users.get(to);
        if (!target || to === ws.id) return send(ws, { t: 'unavail' });
        if (target.peer || ws.peer) return send(ws, { t: 'busy' });
        ws.calling = to; send(target, { t: 'incoming', from: ws.id, lang: ws.lang }); break;
      }
      case 'cancel': { send(users.get(ws.calling), { t: 'ended' }); ws.calling = null; break; }
      case 'accept': {
        const caller = users.get(m.from);
        if (!caller || caller.calling !== ws.id) return send(ws, { t: 'ended' });
        caller.calling = null; caller.peer = ws; ws.peer = caller;
        send(caller, { t: 'start', peer: ws.id, peerLang: ws.lang });
        send(ws, { t: 'start', peer: caller.id, peerLang: caller.lang }); break;
      }
      case 'reject': { const c = users.get(m.from); if (c) { c.calling = null; send(c, { t: 'rejected' }); } break; }
      case 'say': {
        const p = ws.peer; if (!p || !m.text) return;
        const text = String(m.text).slice(0, 500);
        const tr = await translate(text, ws.lang, p.lang);
        send(p, { t: 'msg', text: tr || text, orig: text }); break;
      }
      case 'end': { if (ws.peer) { send(ws.peer, { t: 'ended' }); ws.peer.peer = null; ws.peer = null; } break; }
    }
  });
  ws.on('close', () => cleanup(ws));
  ws.on('error', () => {});
});

setInterval(() => wss.clients.forEach(ws => { if (!ws.alive) return ws.terminate(); ws.alive = false; ws.ping(); }), 30000);
server.listen(PORT, () => console.log('Server running on', PORT));
