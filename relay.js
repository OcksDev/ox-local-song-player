#!/usr/bin/env node
// OXLSP relay: runs on your PC and passes data between two OXLSP devices so they can sync from anywhere.
//
//   node relay.js                         start the relay (+ a free quick tunnel if cloudflared is installed)
//   node relay.js --tunnel tailscale      use Tailscale Funnel: a STABLE https address, so the link never changes (remembered)
//   node relay.js --tunnel quick          go back to the free cloudflared quick tunnel (new address on every start) (remembered)
//   node relay.js --url wss://my.address  you run your own tunnel / named Cloudflare tunnel / reverse proxy; show this link (remembered)
//   node relay.js --no-tunnel             only listen locally, this run only
//   node relay.js --port 9000             use another port (remembered, default 8787)
//   node relay.js --key XXXX-XXXX-XXXX-XXXX-XXXX   use the sync key from the app (Sync > Sync key): devices then find this relay
//                                         by themselves, nothing to copy around (remembered). The relay is only the BACKUP path;
//                                         devices normally connect straight to each other.
//   node relay.js --idle 30               a relay started by the app quits after 30 idle minutes (default: keeps running, so syncs start instantly)
//   node relay.js --autostart             start the relay by itself, hidden, every time you log in to this PC
//   node relay.js --autostart-remove      undo that
//   node relay.js --install-launcher      let the app's "Start relay on this PC" button start the relay (one time; needs --key too)
//   node relay.js --uninstall-launcher    undo that
//
// No packages to install, Node 18 or newer. The relay never stores anything: it forwards each message from one device
// to the other and forgets it. A link only works with the secret token. The current link is always saved in relay-link.txt
// (next to this script) and, when you run it in a window, copied to your clipboard.

'use strict';
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile, execFileSync } = require('child_process');

const args = process.argv.slice(2);
const argVal = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };

// When the relay runs hidden (started by the app's button or at login) nobody sees its window, so everything it says also goes
// to relay-log.txt next to this script. That file is where to look when "Start relay" seems to do nothing.
if (args.some((a) => /^oxlsp-relay:/i.test(a)) || !process.stdout.isTTY) {
  const LOG = path.join(__dirname, 'relay-log.txt');
  try { if (fs.statSync(LOG).size > 1048576) fs.writeFileSync(LOG, ''); } catch { /* no log yet */ }
  const orig = console.log;
  console.log = (...a) => { try { fs.appendFileSync(LOG, a.join(' ') + '\n'); } catch { /* ignore */ } try { orig(...a); } catch { /* no console */ } };
  console.log('\n----- ' + new Date().toLocaleString() + '  relay starting (' + (args.join(' ') || 'no options') + '), Node ' + process.version + ' -----');
}

// ----- remembered settings (relay-config.json) -----
const CFG_FILE = path.join(__dirname, 'relay-config.json');
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')) || {}; } catch { /* first run */ }
const saveCfg = () => { try { fs.writeFileSync(CFG_FILE, JSON.stringify(cfg, null, 2) + '\n'); } catch { console.log('(could not save relay-config.json)'); } };
if (argVal('--port')) { cfg.port = Number(argVal('--port')); saveCfg(); }
if (argVal('--tunnel')) {
  const v = String(argVal('--tunnel')).toLowerCase();
  if (!['quick', 'tailscale', 'none'].includes(v)) { console.log('--tunnel must be quick, tailscale or none'); process.exit(1); }
  cfg.tunnel = v; saveCfg();
}
const KEY_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const normKey = (t) => { const k = String(t || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); return k.length === 20 && [...k].every((c) => KEY_CHARS.includes(c)) ? k : null; };
if (argVal('--key')) {
  const k = normKey(argVal('--key'));
  if (!k) { console.log('That is not a valid sync key (20 letters and digits, shown in the app under Sync > Sync key).'); process.exit(1); }
  cfg.key = k; saveCfg();
}
if (argVal('--url')) {
  let u = String(argVal('--url')).trim().replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:').replace(/\/+$/, '');
  if (!/^wss?:\/\//i.test(u)) u = 'wss://' + u;
  cfg.url = u; cfg.tunnel = 'none'; saveCfg();
}

const PORT = Number(process.env.PORT || cfg.port || 8787);
const MODE = args.includes('--no-tunnel') ? 'none' : (cfg.tunnel || 'quick');
process.on('uncaughtException', (e) => { console.log('Relay crashed: ' + (e && e.stack || e)); process.exit(1); });
console.log('Settings: tunnel=' + MODE + ', port=' + PORT + ', sync key ' + (cfg.key ? 'set' : 'NOT set (devices cannot find this relay by themselves)'));
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME = 4 * 1024 * 1024;       // the app sends frames of 64 KB or less
const WAIT_LIMIT = 15 * 60 * 1000;       // a device waiting alone for a partner is dropped after this long
const PAIRED = 'OXLSP-PAIRED', WAITING = 'OXLSP-WAIT';

// ----- start by itself when you log in -----
function autostart(remove) {
  const node = process.execPath, script = __filename, dir = __dirname;
  const plat = process.platform;
  try {
    if (plat === 'win32') {
      const f = path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'OXLSP-relay.vbs');
      if (remove) { try { fs.unlinkSync(f); } catch { /* not there */ } console.log('Autostart removed.'); return; }
      const q = (s) => s.replace(/"/g, '""');
      const vbs = 'Set s = CreateObject("WScript.Shell")\r\ns.CurrentDirectory = "' + q(dir) + '"\r\ns.Run "' + q('"' + node + '" "' + script + '"') + '", 0, False\r\n';
      fs.writeFileSync(f, vbs);
      spawn('wscript', [f], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      console.log('Done. The relay now starts hidden each time you log in, and has been started now.');
    } else if (plat === 'darwin') {
      const f = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.oxlsp.relay.plist');
      if (remove) { try { execFileSync('launchctl', ['unload', f]); } catch { /* ignore */ } try { fs.unlinkSync(f); } catch { /* ignore */ } console.log('Autostart removed.'); return; }
      const x = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n'
        + '<key>Label</key><string>com.oxlsp.relay</string>\n<key>ProgramArguments</key><array><string>' + x(node) + '</string><string>' + x(script) + '</string></array>\n'
        + '<key>WorkingDirectory</key><string>' + x(dir) + '</string>\n<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><true/>\n'
        + '<key>EnvironmentVariables</key><dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string></dict>\n</dict></plist>\n');
      try { execFileSync('launchctl', ['unload', f], { stdio: 'ignore' }); } catch { /* wasn't loaded */ }
      execFileSync('launchctl', ['load', '-w', f]);
      console.log('Done. The relay now starts by itself at login, and has been started now.');
    } else {
      const f = path.join(os.homedir(), '.config', 'systemd', 'user', 'oxlsp-relay.service');
      if (remove) { try { execFileSync('systemctl', ['--user', 'disable', '--now', 'oxlsp-relay']); } catch { /* ignore */ } try { fs.unlinkSync(f); } catch { /* ignore */ } console.log('Autostart removed.'); return; }
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, '[Unit]\nDescription=OXLSP relay\nAfter=network-online.target\n\n[Service]\nExecStart="' + node + '" "' + script + '"\nWorkingDirectory=' + dir + '\nRestart=on-failure\n\n[Install]\nWantedBy=default.target\n');
      execFileSync('systemctl', ['--user', 'daemon-reload']);
      execFileSync('systemctl', ['--user', 'enable', '--now', 'oxlsp-relay']);
      console.log('Done. The relay now starts by itself at login, and has been started now.');
    }
    console.log('Your current link is always in:  ' + path.join(dir, 'relay-link.txt'));
    if ((cfg.tunnel || 'quick') === 'quick' && !cfg.url) console.log('Tip: the free quick tunnel gets a NEW address at every start. For a link that never changes run once:  node relay.js --tunnel tailscale');
  } catch (e) { console.log('Could not set up autostart: ' + e.message); process.exitCode = 1; }
}
// ----- "Start relay on this PC" in the app: an oxlsp-relay:// link handler that starts this script hidden -----
// A web app cannot start programs, but it can open a link, and the system hands links it knows to the program registered for them.
const SCHEME = 'oxlsp-relay';
const LAUNCHED = args.some((a) => a.toLowerCase().startsWith(SCHEME + ':')); // started by the app's button
function launcher(remove) {
  const node = process.execPath, script = __filename, dir = __dirname, plat = process.platform;
  const sq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
  const sh = '#!/bin/sh\nexport PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"\ncd ' + sq(dir) + ' || exit 1\nnohup ' + sq(node) + ' ' + sq(script) + ' ' + SCHEME + '://start >/dev/null 2>&1 &\n';
  if (!remove && !cfg.key) {
    console.log('Add your sync key so the app can find the relay by itself:  node relay.js --key YOURKEY --install-launcher');
    console.log('(The key is shown in the app under Sync > Sync key.)');
    process.exitCode = 1; return;
  }
  try {
    if (plat === 'win32') {
      const k = 'HKCU\\Software\\Classes\\' + SCHEME;
      const vbsF = path.join(dir, 'relay-launch.vbs');
      if (remove) { try { execFileSync('reg', ['delete', k, '/f'], { stdio: 'ignore' }); } catch { /* not there */ } try { fs.unlinkSync(vbsF); } catch { /* ignore */ } console.log('Launcher removed.'); return; }
      const q = (s) => s.replace(/"/g, '""');
      fs.writeFileSync(vbsF, 'Set s = CreateObject("WScript.Shell")\r\ns.CurrentDirectory = "' + q(dir) + '"\r\ns.Run "' + q('"' + node + '" "' + script + '" ' + SCHEME + '://start') + '", 0, False\r\n');
      execFileSync('reg', ['add', k, '/ve', '/d', 'URL:OXLSP relay', '/f'], { stdio: 'ignore' });
      execFileSync('reg', ['add', k, '/v', 'URL Protocol', '/d', '', '/f'], { stdio: 'ignore' });
      execFileSync('reg', ['add', k + '\\shell\\open\\command', '/ve', '/d', 'wscript.exe "' + vbsF + '"', '/f'], { stdio: 'ignore' });
    } else if (plat === 'darwin') {
      const app = path.join(os.homedir(), 'Applications', 'OXLSP Relay Launcher.app');
      const lsreg = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
      if (remove) { try { execFileSync(lsreg, ['-u', app], { stdio: 'ignore' }); } catch { /* ignore */ } fs.rmSync(app, { recursive: true, force: true }); console.log('Launcher removed.'); return; }
      fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true });
      fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n'
        + '<key>CFBundleIdentifier</key><string>com.oxlsp.relay.launcher</string>\n<key>CFBundleName</key><string>OXLSP Relay Launcher</string>\n'
        + '<key>CFBundleExecutable</key><string>launch</string>\n<key>CFBundlePackageType</key><string>APPL</string>\n<key>LSUIElement</key><true/>\n'
        + '<key>CFBundleURLTypes</key><array><dict><key>CFBundleURLName</key><string>OXLSP relay</string><key>CFBundleURLSchemes</key><array><string>' + SCHEME + '</string></array></dict></array>\n'
        + '</dict></plist>\n');
      const exe = path.join(app, 'Contents', 'MacOS', 'launch');
      fs.writeFileSync(exe, sh, { mode: 0o755 });
      execFileSync(lsreg, ['-f', app]);
    } else {
      const apps = path.join(os.homedir(), '.local', 'share', 'applications');
      const desk = path.join(apps, 'oxlsp-relay.desktop');
      const shF = path.join(dir, 'relay-launch.sh');
      if (remove) { for (const f of [desk, shF]) { try { fs.unlinkSync(f); } catch { /* ignore */ } } try { execFileSync('update-desktop-database', [apps], { stdio: 'ignore' }); } catch { /* ignore */ } console.log('Launcher removed.'); return; }
      fs.writeFileSync(shF, sh, { mode: 0o755 });
      fs.mkdirSync(apps, { recursive: true });
      const dq = (s) => '"' + s.replace(/(["`$\\])/g, '\\$1') + '"';
      fs.writeFileSync(desk, '[Desktop Entry]\nType=Application\nName=OXLSP relay\nExec=' + dq(shF) + ' %u\nTerminal=false\nNoDisplay=true\nMimeType=x-scheme-handler/' + SCHEME + ';\n');
      execFileSync('xdg-mime', ['default', 'oxlsp-relay.desktop', 'x-scheme-handler/' + SCHEME]);
      try { execFileSync('update-desktop-database', [apps], { stdio: 'ignore' }); } catch { /* optional */ }
    }
    console.log('Done. In OXLSP on this PC, Sync > "Start relay on this PC" now starts the relay hidden in the background.');
    console.log('Your browser may ask once whether to open the link: allow it (and tick "always allow").');
    console.log('A relay started that way keeps running in the background so the next sync is instant (use --idle 30 to make it quit after 30 idle minutes).');
  } catch (e) { console.log('Could not set up the launcher: ' + e.message); process.exitCode = 1; }
}
if (args.includes('--install-launcher') || args.includes('--uninstall-launcher')) { launcher(args.includes('--uninstall-launcher')); return; }
if (args.includes('--autostart') || args.includes('--autostart-remove')) { autostart(args.includes('--autostart-remove')); return; }
if (args.includes('--help') || args.includes('-h')) { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 16).join('\n').replace(/^\/\/ ?/gm, '')); return; }

// ----- secret token (kept in a file next to this script so the link in the app stays valid between runs) -----
function loadToken() {
  const f = path.join(__dirname, 'relay-token.txt');
  try { const t = fs.readFileSync(f, 'utf8').trim(); if (/^[A-Za-z0-9_-]{16,}$/.test(t)) return t; } catch { /* make a new one */ }
  const t = crypto.randomBytes(18).toString('base64url');
  try { fs.writeFileSync(f, t + '\n', { mode: 0o600 }); } catch { console.log('(could not save relay-token.txt; the link will change each run)'); }
  return t;
}
const TOKEN = cfg.key ? crypto.createHash('sha256').update('oxlsp/relay/' + cfg.key).digest('base64url').slice(0, 32) : loadToken();
const sameToken = (a) => { const x = Buffer.from(a), y = Buffer.from(TOKEN); return x.length === y.length && crypto.timingSafeEqual(x, y); };

const ts = () => new Date().toLocaleTimeString();
const T0 = Date.now();
const log = (m) => console.log(ts() + ' (+' + ((Date.now() - T0) / 1000).toFixed(1) + 's)  ' + m); // +Ns = time since this relay started, to see where start-up time goes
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
// (the app's "Sync now" button uses one fixed code, so a third device that arrives while two are syncing is told "busy" and retries)
const rooms = new Map(); // code -> { peers: [peer, ...], bytes, started }
const peers = new Set();

function leave(peer, why) {
  if (peer.gone) return;
  peer.gone = true;
  peers.delete(peer);
  clearTimeout(peer.waitTimer);
  const r = rooms.get(peer.room);
  if (!r || !r.peers.includes(peer)) return;
  r.peers = r.peers.filter((p) => p !== peer);
  log('room ' + peer.room + ': a device left (' + why + ')');
  for (const o of r.peers) { writeFrame(o.sock, 8, closeFrame(4001, 'The other device left')); o.sock.end(); }
  if (!r.peers.length || r.peers.every((p) => p.gone || p.sock.destroyed || !p.sock.writable)) {
    if (r.paired) log('room ' + peer.room + ' finished: ' + fmt(r.bytes) + ' passed through in ' + Math.round((Date.now() - r.started) / 1000) + ' s');
    if (rooms.get(peer.room) === r) rooms.delete(peer.room);
  }
}

function refuse(sock, status) {
  try { sock.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch { /* ignore */ }
  sock.destroy();
}

let pubBase = null, lastAnnounce = 'not yet';
const tokenTag = () => crypto.createHash('sha256').update('tag/' + TOKEN).digest('hex').slice(0, 12);

// ----- Spotify playlist songs for the app: GET /<secret>/spotify?id=<playlist id> -----
// Spotify's public embed page lists the first 100 songs of a public playlist (no login, no key). Browsers cannot read that page,
// so the app asks this relay, which reads it from the PC. Needs the same secret as the sync link; nothing is stored (60 s memory).
const spClean = (x) => String(x == null ? '' : x).replace(/\u00a0/g, ' ').trim();
function spFindEntity(o, depth) {
  if (!o || typeof o !== 'object' || depth > 9) return null;
  if (Array.isArray(o.trackList)) return o;
  for (const k of Object.keys(o)) { const r = spFindEntity(o[k], depth + 1); if (r) return r; }
  return null;
}
function spFindKey(o, key, depth) {
  if (!o || typeof o !== 'object' || depth > 12) return undefined;
  if (typeof o[key] === 'string' || typeof o[key] === 'number') return o[key];
  for (const k of Object.keys(o)) { const v = spFindKey(o[k], key, depth + 1); if (v !== undefined) return v; }
  return undefined;
}
// collects every song-like object (a spotify:track: uri plus a title) anywhere in the data, in page order
function spCollect(o, out, seen, depth) {
  if (!o || typeof o !== 'object' || depth > 16) return;
  if (Array.isArray(o)) { for (const x of o) spCollect(x, out, seen, depth + 1); return; }
  const uri = typeof o.uri === 'string' ? o.uri : (o.type === 'track' && typeof o.id === 'string' ? 'spotify:track:' + o.id : '');
  const m = /^spotify:track:([A-Za-z0-9]+)$/.exec(uri);
  if (m) {
    const title = spClean(o.title || o.name);
    let artist = spClean(o.subtitle);
    if (!artist) {
      const names = (x) => (Array.isArray(x) ? x : (x && Array.isArray(x.items) ? x.items : [])).map((a) => spClean(a && (a.name || (a.profile && a.profile.name)))).filter(Boolean);
      let ns = names(o.artists);
      if (!ns.length) ns = names(o.firstArtist).concat(names(o.otherArtists));
      if (!ns.length && o.albumOfTrack) ns = names(o.albumOfTrack.artists);
      artist = ns.join(', ');
    }
    if (title && !seen.has(m[1])) { seen.add(m[1]); out.push({ id: m[1], title, artist }); }
    return;
  }
  for (const k of Object.keys(o)) spCollect(o[k], out, seen, depth + 1);
}
// every <script> that holds JSON (plain, or URL-encoded as older embed pages had it)
function spJsonBlocks(html) {
  const blocks = [];
  const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    const t = m[1].trim();
    if (t.length < 100) continue;
    let j = null;
    if (t[0] === '{' || t[0] === '[') { try { j = JSON.parse(t); } catch { j = null; } }
    else if (/^%7B/i.test(t)) { try { j = JSON.parse(decodeURIComponent(t)); } catch { j = null; } }
    if (j) blocks.push(j);
  }
  return blocks;
}
function spMeta(html, prop) {
  const m = new RegExp('<meta[^>]+(?:property|name)="' + prop + '"[^>]+content="([^"]*)"', 'i').exec(html) || new RegExp('<meta[^>]+content="([^"]*)"[^>]+(?:property|name)="' + prop + '"', 'i').exec(html);
  return m ? m[1].replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'") : '';
}
// { name, tracks: [{ id, title, artist }], image } from an embed page, or null when it holds no songs
function spParseEmbed(html) {
  html = String(html || '');
  for (const j of spJsonBlocks(html)) {
    const ent = spFindEntity(j, 0);
    const tracks = [], seen = new Set();
    if (ent) spCollect(ent.trackList, tracks, seen, 0);
    if (!tracks.length) spCollect(j, tracks, seen, 0);
    if (!tracks.length) continue;
    let image = '';
    const srcs = (ent && ((ent.coverArt && ent.coverArt.sources) || (ent.visualIdentity && ent.visualIdentity.image))) || [];
    if (Array.isArray(srcs)) {
      const best = srcs.filter((x) => x && typeof x.url === 'string').sort((a, b) => (b.width || b.maxWidth || 0) - (a.width || a.maxWidth || 0))[0];
      if (best && /^https:\/\//i.test(best.url)) image = best.url;
    }
    if (!image) { const og = spMeta(html, 'og:image'); if (/^https:\/\//i.test(og)) image = og; }
    const name = spClean((ent && (ent.name || ent.title)) || spMeta(html, 'og:title'));
    return { name, tracks, image, token: spClean(spFindKey(j, 'accessToken', 0)) };
  }
  return null;
}
// a short reason for a page that held no songs (shown to you, so a failure can be told apart)
function spExplain(html) {
  html = String(html || '');
  if (/captcha|just a moment|access denied|unusual traffic/i.test(html.slice(0, 20000))) return 'blocked by a bot check, ' + html.length + ' bytes';
  const n = spJsonBlocks(html).length;
  return 'no song list in the page (' + html.length + ' bytes, ' + n + ' data block' + (n === 1 ? '' : 's') + (/__NEXT_DATA__/.test(html) ? ', has page data' : ', no page data') + ')';
}
const RELAY_FEAT = 3; // 3 = Spotify songs (all of them) + shut down from the app. A newer copy replaces an older running relay that is idle.
const SP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const spSleep = (ms) => new Promise((r2) => setTimeout(r2, ms));
async function spGetText(url, headers) {
  const r2 = await fetch(url, { headers: Object.assign({ 'User-Agent': SP_UA, 'Accept-Language': 'en-US,en;q=0.9' }, headers || {}), redirect: 'follow', signal: AbortSignal.timeout(20000) });
  if (!r2.ok) throw new Error('HTTP ' + r2.status + ' from ' + new URL(url).host);
  return r2.text();
}
// The embed page only lists 100 songs. The whole list comes from the same data service the Spotify web player uses
// (a "persisted query" named fetchPlaylist), asked with the anonymous token that every embed page carries. The query's id changes
// whenever Spotify updates its web player, so it is looked up in the web player's own code, not written in here.
// (--spotify-hash <64 hex characters> in the config can pin one by hand.)
let spHashMem = null;
async function spPlaylistHash() {
  if (cfg && /^[0-9a-f]{64}$/.test(String(cfg.spHash || ''))) return cfg.spHash;
  if (spHashMem && Date.now() - spHashMem.t < 6 * 3600 * 1000) return spHashMem.h;
  const home = await spGetText('https://open.spotify.com/');
  const urls = [...new Set([...home.matchAll(/https:\/\/[^"'\s\\]+\.js/g)].map((m) => m[0]))];
  const rank = (u) => (/web-player\.[0-9a-f]+\.js/.test(u) ? 0 : /web-player/.test(u) ? 1 : 2);
  urls.sort((x, y) => rank(x) - rank(y));
  for (const u of urls.slice(0, 14)) {
    let js = '';
    try { js = await spGetText(u); } catch { continue; }
    const m = /fetchPlaylist["']?\s*[,:]\s*["']?query["']?\s*[,:]\s*["']([0-9a-f]{64})["']/.exec(js);
    if (m) { spHashMem = { h: m[1], t: Date.now() }; return m[1]; }
  }
  throw new Error('could not find the playlist query in the web player code (Spotify changed it)');
}
async function spPathfinderPage(token, hash, id, offset, limit) {
  const vars = JSON.stringify({ uri: 'spotify:playlist:' + id, offset, limit, enableWatchFeedEntrypoint: false });
  const ext = JSON.stringify({ persistedQuery: { version: 1, sha256Hash: hash } });
  const url = 'https://api-partner.spotify.com/pathfinder/v1/query?operationName=fetchPlaylist&variables=' + encodeURIComponent(vars) + '&extensions=' + encodeURIComponent(ext);
  const txt = await spGetText(url, { 'Authorization': 'Bearer ' + token, 'Accept': 'application/json', 'App-Platform': 'WebPlayer' });
  let j;
  try { j = JSON.parse(txt); } catch { throw new Error('the data service did not answer with data'); }
  if (j && Array.isArray(j.errors) && j.errors.length) { spHashMem = null; throw new Error('the data service refused the query (' + String((j.errors[0] && j.errors[0].message) || 'error').slice(0, 80) + ')'); }
  return j;
}
async function spotifyAll(id, token) {
  const hash = await spPlaylistHash();
  const tracks = [], seen = new Set();
  let total = 0, name = '', offset = 0;
  for (let page = 0; page < 100; page++) { // up to 10 000 songs
    const j = await spPathfinderPage(token, hash, id, offset, 100);
    const pl = j && j.data && j.data.playlistV2;
    const content = pl && pl.content;
    if (!content) throw new Error('the data service answered without a playlist');
    const items = Array.isArray(content.items) ? content.items : [];
    if (page === 0) name = spClean(pl.name);
    total = Number(content.totalCount) || total;
    const got = [];
    spCollect(items, got, new Set(), 0);
    for (const t of got) if (!seen.has(t.id)) { seen.add(t.id); tracks.push(t); }
    if (!items.length) break;
    offset += items.length;
    if (total && offset >= total) break;
    await spSleep(150);
  }
  return { name, tracks, total: total || tracks.length };
}
const spCache = new Map();
async function spotifyPlaylist(id) {
  if (!/^[A-Za-z0-9]{10,40}$/.test(id || '')) throw new Error('bad playlist id');
  const hit = spCache.get(id);
  if (hit && Date.now() - hit.t < 60000) return hit.v;
  const html = await spGetText('https://open.spotify.com/embed/playlist/' + id, { 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' });
  const e = spParseEmbed(html);
  if (!e) throw new Error(spExplain(html));
  const out = { name: e.name, tracks: e.tracks, image: e.image, total: e.tracks.length, full: false, why: '' };
  if (e.tracks.length >= 100) {
    if (!e.token) out.why = 'no access token in the embed page';
    else {
      try {
        const f = await spotifyAll(id, e.token);
        if (f.tracks.length > e.tracks.length) { out.tracks = f.tracks; out.total = f.total; out.full = true; if (f.name) out.name = f.name; }
        else out.why = 'the data service returned ' + f.tracks.length + ' songs';
      } catch (err) { out.why = err.message; log('Spotify: could not read past the first 100 songs (' + err.message + ')'); }
    }
  }
  spCache.set(id, { t: Date.now(), v: out });
  return out;
}

const server = http.createServer((req, res) => {
  // /status, only from this PC itself (not through the tunnel): lets a newly started relay check on this one
  const local = /^(::ffff:)?127\.0\.0\.1$|^::1$/.test(req.socket.remoteAddress || '') && !req.headers['cf-connecting-ip'] && !req.headers['x-forwarded-for'];
  if (local && req.url === '/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ pid: process.pid, tag: tokenTag(), peers: peers.size, base: pubBase, announced: lastAnnounce, feat: RELAY_FEAT }));
    return;
  }
  // /hello: lets the app on this PC check, in a few milliseconds, that a relay with ITS sync key is already listening here
  // (it only returns a short hash of the token, never the token). That lets the app skip the tunnel for its own side.
  if (req.url === '/hello') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ tag: tokenTag() }));
    return;
  }
  // /<secret>/spotify?id=...: the songs of a public Spotify playlist (see above)
  let ru = null;
  try { ru = new URL(req.url, 'http://x'); } catch { /* falls through to the plain answer */ }
  const seg = ru ? ru.pathname.split('/').filter(Boolean) : [];
  // /<secret>/shutdown, only from this PC itself: stops the relay (the app's "Shut down the relay on this PC" button).
  // Syncing from the app starts it again.
  if (seg.length === 2 && seg[1] === 'shutdown') {
    const head = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
    let given = '';
    try { given = decodeURIComponent(seg[0]); } catch { /* wrong link */ }
    if (!local || !sameToken(given)) { res.writeHead(404, head); res.end('{}'); return; }
    log('Shut down from the app on this PC');
    res.writeHead(200, head);
    res.end(JSON.stringify({ ok: true, pid: process.pid }));
    setTimeout(shutdown, 200);
    return;
  }
  if (seg.length === 2 && seg[1] === 'spotify') {
    const head = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
    let given = '';
    try { given = decodeURIComponent(seg[0]); } catch { /* wrong link */ }
    if (!sameToken(given)) { res.writeHead(404, head); res.end('{}'); return; }
    spotifyPlaylist(ru.searchParams.get('id'))
      .then((v) => { log('Spotify playlist read for the app (' + v.tracks.length + ' songs' + (v.full ? '' : v.why ? ', only the first 100: ' + v.why : '') + ')'); res.writeHead(200, head); res.end(JSON.stringify(v)); })
      .catch((e) => { log('Spotify playlist lookup failed (' + e.message + ')'); res.writeHead(502, head); res.end(JSON.stringify({ error: e.message })); });
    return;
  }
  // a plain web request: tells you the relay is alive, nothing else
  res.writeHead(200, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
  res.end('OXLSP relay is running.\n');
});

server.on('upgrade', (req, sock) => {
  sock.on('error', () => { /* 'close' follows */ });
  let u;
  try { u = new URL(req.url, 'http://x'); } catch { return refuse(sock, '400 Bad Request'); }
  const key = req.headers['sec-websocket-key'];
  if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || !key || req.headers['sec-websocket-version'] !== '13') return refuse(sock, '400 Bad Request');
  let given = '';
  try { given = decodeURIComponent(u.pathname.replace(/^\//, '')); } catch { return refuse(sock, '400 Bad Request'); }
  if (!sameToken(given)) { log('refused a connection with a wrong link'); return refuse(sock, '404 Not Found'); }
  const code = u.searchParams.get('room') || '';
  if (!/^[A-Za-z0-9]{4,32}$/.test(code)) return refuse(sock, '400 Bad Request');
  let r = rooms.get(code);

  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  sock.setNoDelay(true);
  sock.setTimeout(0);

  if (r && r.peers.length >= 2) {
    // another pair is using this code right now: tell the app (code 4003) so it simply waits and tries again
    log('room ' + code + ' is busy, a device was asked to retry');
    writeFrame(sock, 8, closeFrame(4003, 'Relay busy'));
    sock.end();
    return;
  }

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

// a relay started by the app's button stops by itself once nobody has used it for a while
// Off by default: a relay that quits when idle means the next sync pays for a cold tunnel start (the slow part). --idle 30 brings it back.
if (argVal('--idle') != null) { cfg.idle = Math.max(0, Number(argVal('--idle')) || 0); saveCfg(); }
const IDLE_LIMIT = (cfg.idle || 0) * 60 * 1000;
let lastUse = Date.now();
if (LAUNCHED && IDLE_LIMIT) setInterval(() => { if (peers.size) lastUse = Date.now(); else if (Date.now() - lastUse > IDLE_LIMIT) { log('No syncing for ' + cfg.idle + ' minutes, stopping.'); shutdown(); } }, 30000).unref();

// keeps connections alive through tunnels and notices devices that vanished
setInterval(() => {
  for (const p of peers) {
    if (!p.alive) { p.sock.destroy(); continue; }
    p.alive = false;
    writeFrame(p.sock, 9, Buffer.alloc(0));
  }
}, 25000).unref();

// ----- announcing the address through the sync key (encrypted, on the free public ntfy.sh mailbox, no account) -----
async function announce(base) {
  if (!cfg.key || typeof fetch !== 'function' || typeof AbortSignal.timeout !== 'function') return false;
  try {
    const sha = (t) => crypto.createHash('sha256').update(t).digest();
    const topic = 'oxlsp-r-' + sha('oxlsp/topic/' + cfg.key).subarray(0, 20).toString('hex');
    const aes = await crypto.webcrypto.subtle.importKey('raw', sha('oxlsp/aes/' + cfg.key), 'AES-GCM', false, ['encrypt']);
    const iv = crypto.randomBytes(12);
    const ct = Buffer.from(await crypto.webcrypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, Buffer.from(JSON.stringify({ u: base, t: Date.now() }))));
    // the app reads the mailbox on ntfy.envs.net; ntfy.sh is also posted to for older app versions. One success is enough.
    const body = Buffer.concat([iv, ct]).toString('base64url');
    const errs = []; let okAny = false;
    for (const host of ['https://ntfy.envs.net/', 'https://ntfy.sh/']) {
      try { const r = await fetch(host + topic, { method: 'POST', body, signal: AbortSignal.timeout(8000) }); if (r.ok) okAny = true; else errs.push(host + ' answered ' + r.status); } catch (e) { errs.push(host + ' ' + e.message); }
    }
    if (!okAny) throw new Error(errs.join('; '));
    if (base) { lastAnnounce = 'ok ' + new Date().toISOString(); log('announced ' + base + ' through your sync key'); }
    return true;
  } catch (e) { lastAnnounce = 'failed: ' + e.message; log('could not announce the relay address (' + e.message + ')'); return false; }
}
let announceTimer = null;
function startAnnouncing(base) {
  clearInterval(announceTimer);
  announce(base).then((ok) => { if (ok) log('Address announced to your devices through your sync key.'); });
  announceTimer = setInterval(() => announce(base), 10 * 60 * 1000); // the mailbox forgets after about 12 hours, so say it again
}

// ----- showing the link -----
function copyText(t) {
  if (!process.stdout.isTTY) return false; // started hidden at login: do not touch the clipboard
  try {
    const [c, a] = process.platform === 'win32' ? ['clip', []] : process.platform === 'darwin' ? ['pbcopy', []] : ['xclip', ['-selection', 'clipboard']];
    const p = spawn(c, a, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    p.on('error', () => { /* no clipboard tool */ });
    p.stdin.on('error', () => { /* ignore */ });
    p.stdin.end(t);
    return true;
  } catch { return false; }
}
function showLink(base, holdAnnounce) {
  pubBase = base;
  const link = base + '/' + TOKEN;
  try { fs.writeFileSync(path.join(__dirname, 'relay-link.txt'), link + '\n', { mode: 0o600 }); } catch { /* ignore */ }
  const real = base.indexOf('YOUR-ADDRESS') < 0;
  const copied = real && !cfg.key && copyText(link);
  if (real && cfg.key && !holdAnnounce) startAnnouncing(base);
  const stable = MODE === 'tailscale' || MODE === 'none';
  if (cfg.key) {
    console.log('\n==============================================================');
    console.log(' Relay is up. Your devices find it by themselves through your sync key,');
    console.log(' so there is nothing to copy. (Link for manual use: relay-link.txt)');
    console.log('==============================================================\n');
    return;
  }
  console.log('\n==============================================================');
  console.log(' Relay link (paste it into OXLSP on BOTH devices):');
  console.log(' (Library > Sync with another device > Relay link)\n');
  console.log('   ' + link);
  console.log('\n Keep it private: anyone with it can use this relay.');
  if (copied) console.log(' It has been copied to your clipboard.');
  console.log(' It is also saved in relay-link.txt next to relay.js.');
  console.log(' Tip: skip all copying: in the app open Sync > Sync key, then run:  node relay.js --key YOURKEY');
  console.log(stable ? ' This address stays the same every time, so you only paste it once per device.'
    : ' The free quick tunnel gets a NEW address each time this starts. For a link that never changes: node relay.js --tunnel tailscale');
  console.log('==============================================================\n');
}

// ----- quick tunnel (cloudflared): a free https address so a phone on any network can reach this PC -----
// The link is only shown once the tunnel has really connected. Then we ask Cloudflare's public DNS (not this PC's own DNS, whose
// "not found" answers get cached and would slow every device on this network down) when the new address becomes visible.
async function dnsCheck(url) {
  if (typeof fetch !== 'function' || typeof AbortSignal.timeout !== 'function') return;
  const host = url.replace(/^https:\/\//, '');
  const t0 = Date.now();
  const seen = async (u, h) => { try { const x = await fetch(u + host + '&type=A', { headers: h, signal: AbortSignal.timeout(2500) }); const j = await x.json(); return !!(j && j.Answer && j.Answer.length); } catch { return false; } };
  while (Date.now() - t0 < 120000) {
    const [a, b] = await Promise.all([
      seen('https://cloudflare-dns.com/dns-query?name=', { accept: 'application/dns-json' }),
      seen('https://dns.google/resolve?name=', {}),
    ]);
    if (a && b) { log('Address is public. Ready.'); return; }
    await new Promise((r2) => setTimeout(r2, 250));
  }
  log('Address still not visible on public DNS after 2 minutes. Announcing anyway.');
}
let tunnelChild = null, tunnelFails = 0;
process.on('exit', () => { try { if (tunnelChild) tunnelChild.kill(); } catch { /* ignore */ } });
function startTunnel() {
  const targs = ['tunnel', '--no-autoupdate'];
  // TCP (http2) works on networks that block the default UDP/QUIC route, which is common on campus and public Wi-Fi
  if (!args.includes('--quic')) targs.push('--protocol', 'http2');
  targs.push('--url', 'http://127.0.0.1:' + PORT);
  const t = spawn('cloudflared', targs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  tunnelChild = t;
  let missing = false, health = null, misses = 0;
  let url = null, shown = false, registered = false, dnsOk = false, announcedNow = false;
  const tail = [];
  // announce only when BOTH are true: the tunnel is connected and the name is visible on public DNS. The DNS check starts
  // the moment the address is assigned, in parallel with the tunnel connecting, instead of after it.
  const go = () => {
    if (announcedNow || !registered || !dnsOk) return;
    announcedNow = true;
    if (cfg.key) startAnnouncing('wss://' + url.slice(8));
  };
  // The address is announced to the devices ONLY once it resolves on public DNS. Announcing earlier made devices ask for a name that did
  // not exist yet; their DNS then remembered "not found" and the first sync took a minute or two.
  const finish = () => {
    if (shown || !url) return;
    shown = true;
    log('Tunnel connected.');
    tunnelFails = 0;
    showLink('wss://' + url.slice(8), true);
    registered = true; go();
    // a tunnel can die quietly (laptop sleep, network change) while the old address is still announced. Check it every 5 minutes
    // and, if it stopped answering twice in a row, restart it so the next sync never meets a dead address.
    health = setInterval(async () => {
      try {
        const r = await fetch('https://' + url.slice(8) + '/', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
        if (!/OXLSP relay/.test(await r.text())) throw new Error('wrong answer');
        misses = 0;
      } catch (e) {
        if (++misses >= 2) { log('Tunnel stopped answering (' + e.message + '), restarting it.'); try { t.kill(); } catch { /* ignore */ } }
      }
    }, 5 * 60 * 1000);
    health.unref();
  };
  const onLine = (line) => {
    line = line.trim();
    if (!line) return;
    tail.push(line); if (tail.length > 12) tail.shift();
    const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(line);
    if (m && !url) { url = m[0]; log('Tunnel address assigned, connecting the tunnel...'); dnsCheck(url).then(() => { dnsOk = true; log('Address visible on public DNS.'); go(); }); }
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
      missing = true;
      console.log('\ncloudflared is not installed, so there is no internet address yet.');
      console.log('Easiest fix (free, stable link): install Tailscale (https://tailscale.com/download), then run:  node relay.js --tunnel tailscale');
      console.log('Or install cloudflared (free, no account): https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/');
      console.log('  Windows: winget install Cloudflare.cloudflared      Mac: brew install cloudflared');
      console.log('Then run this again. (Or use your own tunnel and point it at http://localhost:' + PORT + ')\n');
    } else console.log('tunnel problem: ' + e.message);
  });
  t.on('exit', (c) => {
    clearInterval(health); clearTimeout(timer);
    if (closing || missing) return;
    // tell the devices the old address is gone, then bring the tunnel back by itself (new address, announced once it is really reachable)
    clearInterval(announceTimer); announce(null);
    const wait = Math.min(30000, 2000 * Math.pow(2, Math.min(tunnelFails++, 4)));
    log('The tunnel stopped (' + c + '). Starting a new one in ' + Math.round(wait / 1000) + ' s.');
    setTimeout(startTunnel, wait);
  });
}

// ----- Tailscale Funnel: a stable public https address (yourpc.your-tailnet.ts.net) that survives restarts -----
const run = (cmd, a, ms) => new Promise((res) => execFile(cmd, a, { timeout: ms || 25000, windowsHide: true }, (err, out, errout) => res({ err, text: (String(out || '') + '\n' + String(errout || '')).trim(), out: String(out || '') })));
async function startTailscale() {
  log('Turning on Tailscale Funnel for port ' + PORT + '...');
  const f = await run('tailscale', ['funnel', '--bg', String(PORT)]);
  if (f.err && f.err.code === 'ENOENT') {
    console.log('\nTailscale is not installed. Install it once (free): https://tailscale.com/download , sign in, then run this again.\n');
    return;
  }
  const s = await run('tailscale', ['status', '--json'], 10000);
  let name = '';
  try { name = String(JSON.parse(s.out).Self.DNSName || '').replace(/\.$/, ''); } catch { /* not signed in? */ }
  if (f.err || !name) {
    console.log('\nTailscale Funnel did not start. What Tailscale said:\n' + (f.text || '(nothing)').split('\n').map((l) => '   ' + l).join('\n'));
    console.log('\nFirst time? Funnel must be allowed once for your account: open the link above (if any), or see https://tailscale.com/kb/1223/funnel');
    console.log('It also needs HTTPS certificates turned on in the Tailscale admin console under DNS. Then run this again.\n');
    return;
  }
  showLink('wss://' + name);
}
function relayUp() {
  if (MODE === 'tailscale') return startTailscale();
  if (MODE === 'none') return showLink(cfg.url || 'wss://YOUR-ADDRESS');
  return startTunnel();
}

// ----- another relay already has the port: keep it if it works, otherwise replace it -----
const localGet = (p) => new Promise((resolve) => {
  const rq = http.get({ host: '127.0.0.1', port: PORT, path: p, timeout: 3000 }, (r) => { let b = ''; r.on('data', (d) => { b += d; }); r.on('end', () => resolve(b)); });
  rq.on('error', () => resolve(null)); rq.on('timeout', () => { rq.destroy(); resolve(null); });
});
async function pidOnPort() {
  if (process.platform === 'win32') {
    const r = await run('netstat', ['-ano', '-p', 'tcp'], 10000);
    for (const line of r.out.split(/\r?\n/)) { const m = /^\s*TCP\s+\S+:(\d+)\s+\S+:0\s+\S+\s+(\d+)\s*$/i.exec(line); if (m && Number(m[1]) === PORT) return Number(m[2]); }
    return 0;
  }
  const r = await run('lsof', ['-t', '-i', 'tcp:' + PORT, '-s', 'TCP:LISTEN'], 10000);
  return Number((r.out.trim().split(/\s+/)[0]) || 0);
}
let takeovers = 0;
async function portTaken() {
  const raw = await localGet('/status');
  let st = null;
  try { st = JSON.parse(raw); } catch { /* an older relay.js without /status */ }
  if (st) {
    console.log('Another relay is already running (pid ' + st.pid + ', address ' + (st.base || 'none') + ', announced: ' + st.announced + ', devices connected: ' + st.peers + ').');
    const older = !(st.feat >= RELAY_FEAT);
    const healthy = !older && st.tag === tokenTag() && st.base && /^ok/.test(String(st.announced));
    if (older && st.peers === 0) console.log('That relay is an older version of this script, so it is being replaced by this one.');
    if (healthy) { console.log('It is working with your sync key, so it stays and this copy quits.'); process.exit(0); }
    if (st.peers > 0) { console.log('It is in the middle of a sync, so it stays and this copy quits.'); process.exit(0); }
  } else {
    const root = await localGet('/');
    if (!root || !/OXLSP relay/.test(root)) { console.log('Port ' + PORT + ' is used by another program. Choose another port with  node relay.js --port 9000  (on every start).'); process.exit(1); }
    console.log('An older relay (from before this update) is running.');
  }
  const pid = (st && st.pid) || await pidOnPort();
  if (!pid || pid === process.pid || takeovers++ >= 2) { console.log('Could not replace it. End node.exe in Task Manager (or restart the PC) and try again.'); process.exit(1); }
  console.log('It is not working with your current settings, so it is being replaced (stopping pid ' + pid + ').');
  try { process.kill(pid); } catch (e) { console.log('Could not stop it (' + e.message + '). End node.exe in Task Manager and try again.'); process.exit(1); }
  setTimeout(() => server.listen(PORT), 2000);
}
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') { portTaken(); return; }
  console.log('Relay problem: ' + e.message);
  process.exit(1);
});
server.listen(PORT, () => {
  log('OXLSP relay listening on port ' + PORT);
  console.log('   On this PC only:  ws://localhost:' + PORT + '/' + TOKEN);
  relayUp();
});
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  console.log('\nStopped.');
  try { await Promise.race([announce(null), new Promise((r) => setTimeout(r, 3000))]); } catch { /* ignore */ } // tell the devices the relay is gone
  process.exit(0);
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, shutdown);
