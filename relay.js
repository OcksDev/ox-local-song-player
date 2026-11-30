#!/usr/bin/env node
// OXLSP relay: run this on your PC. It passes data between two OXLSP devices so they can sync from anywhere.
//
//   node relay.js              start the relay and (if cloudflared is installed) a free https tunnel to it
//   node relay.js --no-tunnel  only listen locally (use your own tunnel / reverse proxy / VPN)
//   node relay.js --port 9000  use another port (default 8787)
//
// No packages to install, Node 18 or newer. The relay never stores anything: it forwards each message from one device
// to the other and forgets it. A link only works with the secret token, and a sync only pairs with the 6-digit code.

'use strict';
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const args = process.argv.slice(2);
const argVal = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const PORT = Number(argVal('--port') || process.env.PORT || 8787);
const NO_TUNNEL = args.includes('--no-tunnel');
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME = 4 * 1024 * 1024;       // the app sends frames of 64 KB or less
const MAX_QUEUE = 16 * 1024 * 1024;      // pause the sender when this much waits for the slow receiver
const WAIT_LIMIT = 15 * 60 * 1000;       // a device waiting alone for a partner is dropped after this long
const PAIRED = 'OXLSP-PAIRED', WAITING = 'OXLSP-WAIT';

// ----- secret token (kept in a file next to this script so the link in the app stays valid between runs) -----
function loadToken() {
  const f = path.join(__dirname, 'relay-token.txt');
  try { const t = fs.readFileSync(f, 'utf8').trim(); if (/^[A-Za-z0-9_-]{16,}$/.test(t)) return t; } catch { /* make a new one */ }
  const t = crypto.randomBytes(18).toString('base64url');
  try { fs.writeFileSync(f, t + '\n', { mode: 0o600 }); } catch { console.log('(could not save relay-token.txt; the link will change each run)'); }
  return t;
}
const TOKEN = loadToken();
const sameToken = (a) => { const x = Buffer.from(a), y = Buffer.from(TOKEN); return x.length === y.length && crypto.timingSafeEqual(x, y); };

const ts = () => new Date().toLocaleTimeString();
const log = (m) => console.log(ts() + '  ' + m);
const fmt = (b) => (b >= 1073741824 ? (b / 1073741824).toFixed(2) + ' GB' : (b / 1048576).toFixed(1) + ' MB');

// ----- minimal WebSocket framing (RFC 6455) -----
function encode(op, payload, fin) {
  const n = payload.length;
  let h;
  if (n < 126) { h = Buffer.alloc(2); h[1] = n; }
  else if (n < 65536) { h = Buffer.alloc(4); h[1] = 126; h.writeUInt16BE(n, 2); }
  else { h = Buffer.alloc(10); h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); }
  h[0] = (fin ? 0x80 : 0) | op;
  return [h, payload];
}
function writeFrame(sock, op, payload, fin = true) {
  if (sock.destroyed || !sock.writable) return true;
  const [h, p] = encode(op, payload, fin);
  sock.cork(); sock.write(h); const ok = sock.write(p); sock.uncork();
  return ok;
}
function makeParser(onFrame, onError) {
  let buf = Buffer.alloc(0), broken = false;
  return (chunk) => {
    if (broken) return;
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      if (buf.length < 2) return;
      const fin = !!(buf[0] & 0x80), op = buf[0] & 0x0f, masked = !!(buf[1] & 0x80);
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME)) { broken = true; return onError(1009); }
        len = Number(big); off = 10;
      }
      if (len > MAX_FRAME) { broken = true; return onError(1009); }
      if (!masked) { broken = true; return onError(1002); }
      if (buf.length < off + 4 + len) return;
      const m0 = buf[off], m1 = buf[off + 1], m2 = buf[off + 2], m3 = buf[off + 3];
      const payload = buf.subarray(off + 4, off + 4 + len);
      for (let i = 0, n = payload.length - 3; i < n; i += 4) { payload[i] ^= m0; payload[i + 1] ^= m1; payload[i + 2] ^= m2; payload[i + 3] ^= m3; }
      for (let i = payload.length - (payload.length % 4); i < payload.length; i++) payload[i] ^= [m0, m1, m2, m3][i & 3];
      buf = buf.subarray(off + 4 + len);
      onFrame(fin, op, payload);
      if (broken) return;
    }
  };
}
const closeFrame = (code, reason) => { const r = Buffer.from(reason || ''); const b = Buffer.alloc(2 + r.length); b.writeUInt16BE(code, 0); r.copy(b, 2); return b; };

// ----- rooms: two devices that give the same code are joined to each other -----
const rooms = new Map(); // code -> { peers: [peer, ...], bytes, started }
const peers = new Set();

function leave(peer, why) {
  if (peer.gone) return;
  peer.gone = true;
  peers.delete(peer);
  clearTimeout(peer.waitTimer);
  const r = rooms.get(peer.room);
  if (!r) return;
  r.peers = r.peers.filter((p) => p !== peer);
  log('room ' + peer.room + ': a device left (' + why + ')');
  for (const o of r.peers) { writeFrame(o.sock, 8, closeFrame(4001, 'The other device left')); o.sock.end(); }
  if (!r.peers.length || r.peers.every((p) => p.gone || p.sock.destroyed || !p.sock.writable)) {
    if (r.paired) log('room ' + peer.room + ' finished: ' + fmt(r.bytes) + ' passed through in ' + Math.round((Date.now() - r.started) / 1000) + ' s');
    rooms.delete(peer.room);
  }
}

function refuse(sock, status, text) {
  try { sock.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch { /* ignore */ }
  sock.destroy();
}

const server = http.createServer((req, res) => {
  // a plain web request: tells you the relay is alive, nothing else
  res.writeHead(200, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
  res.end('OXLSP relay is running.\n');
});

server.on('upgrade', (req, sock) => {
  let u;
  try { u = new URL(req.url, 'http://x'); } catch { return refuse(sock, '400 Bad Request'); }
  const key = req.headers['sec-websocket-key'];
  if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || !key || req.headers['sec-websocket-version'] !== '13') return refuse(sock, '400 Bad Request');
  if (!sameToken(decodeURIComponent(u.pathname.replace(/^\//, '')))) { log('refused a connection with a wrong link'); return refuse(sock, '404 Not Found'); }
  const code = u.searchParams.get('room') || '';
  if (!/^[A-Za-z0-9]{4,32}$/.test(code)) return refuse(sock, '400 Bad Request');
  let r = rooms.get(code);
  if (r && r.peers.length >= 2) { log('room ' + code + ' is already full'); return refuse(sock, '409 Conflict'); }

  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  sock.setNoDelay(true);
  sock.setTimeout(0);

  if (!r) { r = { peers: [], bytes: 0, started: Date.now(), paired: false }; rooms.set(code, r); }
  const peer = { sock, room: code, alive: true, gone: false, waitTimer: null };
  r.peers.push(peer);
  peers.add(peer);

  const other = () => r.peers.find((p) => p !== peer);
  const parse = makeParser((fin, op, payload) => {
    if (op === 8) { leave(peer, 'closed'); writeFrame(sock, 8, closeFrame(1000, '')); sock.end(); return; }
    if (op === 9) { writeFrame(sock, 10, payload); return; }
    if (op === 10) { peer.alive = true; return; }
    if (op > 2) return;
    const o = other();
    if (!o || !r.paired) return;
    r.bytes += payload.length;
    if (!writeFrame(o.sock, op, payload, fin)) {
      // the receiver is slower than the sender: stop reading from the sender until the receiver catches up
      sock.pause();
      o.sock.once('drain', () => sock.resume());
    }
  }, (code2) => { writeFrame(sock, 8, closeFrame(code2, 'Protocol error')); sock.end(); leave(peer, 'protocol error'); });
  sock.on('data', parse);
  sock.on('close', () => leave(peer, 'disconnected'));
  sock.on('error', () => { /* 'close' follows */ });

  if (r.peers.length === 1) {
    log('room ' + code + ': first device connected, waiting for the other');
    writeFrame(sock, 1, Buffer.from(WAITING));
    peer.waitTimer = setTimeout(() => { writeFrame(sock, 8, closeFrame(4002, 'Nobody joined in time')); sock.end(); }, WAIT_LIMIT);
  } else {
    r.paired = true; r.started = Date.now();
    r.peers.forEach((p) => { clearTimeout(p.waitTimer); writeFrame(p.sock, 1, Buffer.from(PAIRED)); });
    log('room ' + code + ': both devices connected, relaying');
  }
});

// keeps connections alive through tunnels and notices devices that vanished
setInterval(() => {
  for (const p of peers) {
    if (!p.alive) { p.sock.destroy(); continue; }
    p.alive = false;
    writeFrame(p.sock, 9, Buffer.alloc(0));
  }
}, 25000).unref();

// ----- tunnel: a free https address so a phone on any network can reach this PC -----
// The link is only shown once the tunnel has really connected. Then we ask Cloudflare's public DNS (not this PC's own DNS, whose
// "not found" answers get cached and would slow every device on this network down) when the new address becomes visible.
async function dnsCheck(url) {
  if (typeof fetch !== 'function' || typeof AbortSignal.timeout !== 'function') return;
  const host = url.replace(/^https:\/\//, '');
  const t0 = Date.now();
  while (Date.now() - t0 < 180000) {
    try {
      const r = await fetch('https://cloudflare-dns.com/dns-query?name=' + host + '&type=A', { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(5000) });
      const j = await r.json();
      if (j && j.Answer && j.Answer.length) {
        log('The new address is now public. Devices can sync with this link. (A device whose DNS is slow may need a minute or two more: the app keeps retrying by itself.)');
        return;
      }
    } catch { /* try again */ }
    await new Promise((r) => setTimeout(r, 2000));
  }
  log('The new address is still not visible on public DNS after 3 minutes. Restart this program to get a new one.');
}
function startTunnel() {
  const targs = ['tunnel', '--no-autoupdate'];
  // TCP (http2) works on networks that block the default UDP/QUIC route, which is common on campus and public Wi-Fi
  if (!args.includes('--quic')) targs.push('--protocol', 'http2');
  targs.push('--url', 'http://127.0.0.1:' + PORT);
  const t = spawn('cloudflared', targs, { stdio: ['ignore', 'pipe', 'pipe'] });
  let url = null, shown = false;
  const tail = [];
  const finish = () => { if (shown || !url) return; shown = true; showLink('wss://' + url.slice(8)); dnsCheck(url); };
  const onLine = (line) => {
    line = line.trim();
    if (!line) return;
    tail.push(line); if (tail.length > 12) tail.shift();
    const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(line);
    if (m && !url) { url = m[0]; log('Tunnel address assigned, connecting the tunnel...'); }
    if (/Registered tunnel connection/i.test(line)) finish();
    else if (/\b(ERR|error)\b/i.test(line)) console.log('  cloudflared: ' + line.slice(0, 220));
  };
  for (const st of [t.stdout, t.stderr]) { let b = ''; st.on('data', (d) => { b += d; const parts = b.split(/\r?\n/); b = parts.pop(); parts.forEach(onLine); }); }
  const timer = setTimeout(() => {
    if (shown) return;
    if (url) { console.log('\nWARNING: the tunnel has not confirmed it is connected after 45 s. The link below may not work yet. Last tunnel messages:'); tail.forEach((l) => console.log('   ' + l.slice(0, 200))); finish(); }
    else { console.log('\nThe tunnel did not give an address after 45 s. Last tunnel messages:'); tail.forEach((l) => console.log('   ' + l.slice(0, 200))); }
  }, 45000);
  timer.unref();
  t.on('error', (e) => {
    if (e.code === 'ENOENT') {
      console.log('\ncloudflared is not installed, so there is no internet address yet.');
      console.log('Install it once (free, no account): https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/');
      console.log('  Windows: winget install Cloudflare.cloudflared      Mac: brew install cloudflared');
      console.log('Then run this again. (Or use your own tunnel and point it at http://localhost:' + PORT + ')\n');
    } else console.log('tunnel problem: ' + e.message);
  });
  t.on('exit', (c) => { if (shown) console.log('\nThe tunnel stopped (' + c + '). Restart this program to get a new link.'); });
  process.on('exit', () => { try { t.kill(); } catch { /* ignore */ } });
}
function showLink(base) {
  console.log('\n==============================================================');
  console.log(' Paste this relay link into OXLSP on BOTH devices:');
  console.log(' (Library > Sync with another device > Relay link)\n');
  console.log('   ' + base + '/' + TOKEN);
  console.log('\n Keep it private: anyone with it can use this relay.');
  console.log(' The free tunnel gets a NEW address each time you start this program.');
  console.log('==============================================================\n');
}

server.listen(PORT, () => {
  log('OXLSP relay listening on port ' + PORT);
  console.log('   On this PC only:  ws://localhost:' + PORT + '/' + TOKEN);
  if (NO_TUNNEL) showLink('wss://YOUR-ADDRESS'); else startTunnel();
});
process.on('SIGINT', () => { console.log('\nStopped.'); process.exit(0); });
