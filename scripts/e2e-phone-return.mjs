// A phone signs in with bWalletX on that same phone and comes back, in headless Chrome over CDP.
//   node scripts/e2e-phone-return.mjs      (needs openssl, Google Chrome, and next to this repo, with node_modules:
//                                           ../bdrivex-api and ../bwalletx-connect; or API_DIR and CONNECT_DIR)
//   CONNECTOR=<connect.js> node …          the shared connector to serve; without it the pages use this site's own copy
// Everything is local: the pages keep their real addresses and security policy, and Chrome finds those addresses on this
// computer (its own server for each) and no others. The storage server is bdrivex-api on a temp folder, the pairing
// service is the relay's own code, and the wallet is a pretend phone with a throwaway key. Pictures go to OUT_DIR.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as http, request } from 'node:http';
import { createServer as https } from 'node:https';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url)), SITE_DIR = resolve(here, '..');
const API_DIR = resolve(process.env.API_DIR || join(SITE_DIR, '../bdrivex-api'));
const CONNECT_DIR = resolve(process.env.CONNECT_DIR || join(SITE_DIR, '../bwalletx-connect'));
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const tmp = mkdtempSync(join(tmpdir(), 'bdx-phone-'));
const OUT = process.env.OUT_DIR || join(tmpdir(), 'bdx-phone-shots');
mkdirSync(OUT, { recursive: true });
const free = () => new Promise((r) => { const s = http().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const SITE = 'https://bdrivex.com', API_PORT = await free(), SITE_PORT = await free(), DEBUG = await free();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const ok = (c, w) => { console.log(`${c ? '  ok ' : '  FAIL'} ${w}`); if (!c) fails++; return c; };
const from = (dir, p) => import(pathToFileURL(join(dir, p)).href);

// ---- the pretend phone and the relay, from the connector's own tests
const { build } = await from(API_DIR, 'node_modules/esbuild/lib/main.js');
await build({ stdin: { contents: `export { fakePhone } from './test/phone.ts'; export { PrivateKey, ProtoWallet } from '@bsv/sdk';`, resolveDir: CONNECT_DIR }, bundle: true, format: 'esm', platform: 'node', outfile: join(tmp, 'phone.mjs'), logLevel: 'silent' });
await build({ entryPoints: [join(here, 'test-wallet.js')], bundle: true, format: 'iife', nodePaths: [join(API_DIR, 'node_modules')], outfile: join(tmp, 'wallet.js'), logLevel: 'silent' });
const { fakePhone, PrivateKey, ProtoWallet } = await from(tmp, 'phone.mjs');
const { createRelay } = await from(CONNECT_DIR, 'test/fixtures/relay.mjs');
const { WebSocket: WS } = await from(CONNECT_DIR, 'node_modules/ws/wrapper.mjs');
const { api, makeLink, saveKeyWrap, uploadFile } = await import(join(SITE_DIR, 'js/bdx-client.js'));

// ---- servers
const procs = [
  spawn(process.execPath, [join(API_DIR, 'src/server.js')], { env: { ...process.env, PORT: String(API_PORT), DATA_DIR: join(tmp, 'data'), ALLOWED_ORIGINS: SITE, SIGNUP: 'open', SHARING: 'open', SESSION_SECRET: randomBytes(32).toString('hex') }, stdio: ['ignore', 'ignore', 'inherit'] }),
  spawn(process.execPath, [join(SITE_DIR, 'scripts/dev.mjs')], { env: { ...process.env, PORT: String(SITE_PORT) }, stdio: 'ignore' }),
];
const relayServer = http((_q, r) => r.writeHead(404).end());
createRelay({ server: relayServer, legacyUntil: Infinity });
await new Promise((r) => relayServer.listen(0, '127.0.0.1', r));
const RELAY_PORT = relayServer.address().port;
const lib = process.env.CONNECTOR ? readFileSync(process.env.CONNECTOR) : null;
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=local', '-keyout', join(tmp, 'k.pem'), '-out', join(tmp, 'c.pem')], { stdio: 'ignore' });
const PORTS = { 'bdrivex.com': SITE_PORT, 'files.bdrivex.com': API_PORT, 'relay.bwallet.space': RELAY_PORT };
const front = https({ key: readFileSync(join(tmp, 'k.pem')), cert: readFileSync(join(tmp, 'c.pem')) }, (q, r) => {
  if (q.headers.host === 'connect.bwalletx.com') return lib ? r.writeHead(200, { 'content-type': 'text/javascript', 'access-control-allow-origin': '*' }).end(lib) : r.writeHead(404).end();
  const up = request({ port: PORTS[q.headers.host], host: '127.0.0.1', path: q.url, method: q.method, headers: q.headers }, (a) => { r.writeHead(a.statusCode, a.headers); a.pipe(r); });
  up.on('error', () => r.destroy());
  if (process.env.DEBUG && /auth/.test(q.url) && q.method === 'POST') { let b = ''; q.on('data', (d) => (b += d)); up.on('response', (a) => console.log('   ', q.url, a.statusCode, b.slice(0, 130))); }
  q.pipe(up);
});
front.on('upgrade', (q, socket, head) => {
  const up = connect(PORTS[q.headers.host], '127.0.0.1', () => {
    up.write(`GET ${q.url} HTTP/1.1\r\n${q.rawHeaders.reduce((t, x, i) => t + x + (i % 2 ? '\r\n' : ': '), '')}\r\n`);
    up.write(head);
    up.pipe(socket).pipe(up);
  });
  for (const s of [up, socket]) s.on('error', () => { up.destroy(); socket.destroy(); });
});
await new Promise((r) => front.listen(0, '127.0.0.1', r));
const FRONT = front.address().port, BASE = `http://127.0.0.1:${API_PORT}`;
for (const u of [`${BASE}/health`, `http://127.0.0.1:${SITE_PORT}/`]) for (let i = 0; ; i++) { try { await fetch(u); break; } catch { if (i > 60) throw new Error(`${u} did not start`); await sleep(150); } }

// ---- Chrome, as an iPhone
const profile = join(tmp, 'profile');
const map = [...Object.keys(PORTS), 'connect.bwalletx.com'].map((h) => `MAP ${h}:443 127.0.0.1:${FRONT}`).join(', ');
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${DEBUG}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--ignore-certificate-errors', `--host-resolver-rules=${map}, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`, 'about:blank'], { stdio: 'ignore' });
procs.push(chrome);
process.on('exit', () => { for (const p of procs) try { p.kill(); } catch {} try { rmSync(tmp, { recursive: true, force: true }); } catch {} });
for (const how of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(how, () => process.exit(1));
setTimeout(() => { console.error('It took too long.'); process.exit(1); }, 290_000).unref();
for (let i = 0; ; i++) { try { await fetch(`http://127.0.0.1:${DEBUG}/json/version`); break; } catch { if (i > 60) throw new Error('Chrome did not start'); await sleep(200); } }
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1';
const tabs = [];
async function tab(url, { phone = true, width = phone ? 390 : 1280, height = phone ? 844 : 900, wallet } = {}) {
  const t = await (await fetch(`http://127.0.0.1:${DEBUG}/json/new?about:blank`, { method: 'PUT' })).json();
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let n = 0;
  const wait = new Map(), logs = [], went = [];
  const send = (method, params = {}) => new Promise((r) => { wait.set(++n, r); ws.send(JSON.stringify({ id: n, method, params })); });
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id) { wait.get(d.id)?.(d); wait.delete(d.id); }
    if (d.method === 'Runtime.exceptionThrown') logs.push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text);
    if (d.method === 'Page.frameRequestedNavigation') went.push(d.params.url);
    if (d.method === 'Log.entryAdded' && /Content Security Policy/.test(d.params.entry.text)) logs.push(d.params.entry.text);
  };
  for (const m of ['Page', 'Runtime', 'Log']) await send(`${m}.enable`);
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: phone });
  if (phone) {
    await send('Emulation.setUserAgentOverride', { userAgent: UA, platform: 'iPhone' });
    await send('Emulation.setTouchEmulationEnabled', { enabled: true });
  }
  const ev = async (expression) => { const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }); if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || 'eval'); return r.result?.result?.value; };
  const until = async (e, ms = 15_000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await ev(e).catch(() => false)) return true; return false; };
  const text = () => ev('document.body.innerText');
  const says = async (words, ms) => (await until(`document.body.innerText.includes(${JSON.stringify(words)})`, ms)) || (console.log('    it says:', (await text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 700)), false);
  const shot = async (name) => { const r = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(join(OUT, name), Buffer.from(r.result.data, 'base64')); };
  const one = { ev, until, text, says, shot, look: () => send('Page.bringToFront'), logs, went, click: (sel) => ev(`document.querySelector(${JSON.stringify(sel)}).click()`), close: async () => { ws.close(); await fetch(`http://127.0.0.1:${DEBUG}/json/close/${t.id}`); } };
  tabs.push(one);
  if (wallet) await send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__TEST_KEY = '${wallet.toHex()}';\n${readFileSync(join(tmp, 'wallet.js'))}\naddEventListener('brc100:requestWallet', () => dispatchEvent(new CustomEvent('brc100:announceWallet', { detail: { info: { rdns: 'com.bwalletx.extension' }, wallet: window.CWI } })));` });
  await send('Page.navigate', { url });
  await one.look(); // a new tab is the one the person sees; Chrome slows the timers of the others down
  return one;
}
const clean = async () => {
  for (const t of tabs.splice(0)) { ok(!t.logs.length, `no errors in the page${t.logs.length ? ': ' + t.logs.join(' | ').slice(0, 300) : ''}`); await t.ev('localStorage.clear()').catch(() => {}); await t.close(); }
};

/**
 * The wallet app. `front(false)`: it is behind the browser. It still says hello to a tab that connects, as it does in its
 * first moments there, and does nothing that is asked of it until it is opened. `silent`: it doesn't even say hello.
 */
function walletApp(link, root, { silent = false, ...opts } = {}) {
  if (process.env.DEBUG) console.log('    link', link);
  let inFront = true, held = [];
  const socket = (url) => {
    const u = new URL(url);
    const ws = new WS(`ws://127.0.0.1:${RELAY_PORT}${u.pathname}${u.search}`);
    let hear = () => {};
    ws.onmessage = (m) => (inFront || (!silent && JSON.parse(String(m.data)).t === 'relay') ? hear(m) : held.push(() => hear(m)));
    return { get readyState() { return ws.readyState; }, send: (d) => ws.send(d), close: () => ws.close(), set onmessage(f) { hear = f; }, set onopen(f) { ws.onopen = f; }, set onclose(f) { ws.onclose = f; }, set onerror(f) { ws.onerror = f; } };
  };
  const phone = fakePhone(link, socket, root, { fold: true, v2: true, ...opts });
  return { phone, front(yes) { inFront = yes; if (yes) for (const f of held.splice(0)) f(); } };
}
/** Press the sign-in button and get what "Open bWalletX" on the sheet would open. */
const pressed = async (t, button) => {
  await t.until(`document.readyState === 'complete' && !!document.querySelector(${JSON.stringify(button)})?.offsetParent`);
  await t.click(button);
  if (!(await t.until(`document.querySelector('.bwx-ov a.bwx-primary')?.href.includes('/pair?')`))) { await t.says('Open bWalletX', 0); await t.shot('no-sheet.png'); throw new Error(`no sheet: ${t.logs}`); }
  await sleep(800); // a person takes longer: the page is connected to the pairing service by then
  return t.ev(`document.querySelector('.bwx-ov a.bwx-primary').href`);
};
const back = async (w) => { if (process.env.DEBUG) console.log('    returns to', String(w.phone.returnTo).slice(0, 90)); for (let i = 0; !w.phone.returnTo && i < 100; i++) await sleep(50); return w.phone.returnTo; };

// ---- somebody's files, and one sent to somebody else
const person = () => { const root = PrivateKey.fromRandom(); return { root, key: root.toPublicKey().toString(), wallet: new ProtoWallet(root) }; };
const owner = person(), friend = person(), stranger = person();
const post = async (p, b) => { const r = await fetch(BASE + p, { method: 'POST', headers: { 'content-type': 'application/json', origin: SITE }, body: JSON.stringify(b) }); if (!r.ok) throw new Error(`${p} ${r.status} ${await r.text()}`); return r.json(); };
const c = await post('/v1/auth/challenge', {});
const { signature } = await owner.wallet.createSignature({ protocolID: c.protocolID, keyID: c.keyID, counterparty: 'anyone', data: [...Buffer.from(c.message)] });
const { token } = await post('/v1/auth/verify', { identityKey: owner.key, nonce: c.nonce, signature });
let sent;
for (const name of ['holiday-plan.pdf', 'garden.jpg']) {
  const body = new Uint8Array(randomBytes(40_000));
  sent = await uploadFile({ base: BASE, token, source: { size: body.length, read: async (a, b) => body.slice(a, b) }, name, type: 'application/pdf' });
  await saveKeyWrap({ base: BASE, token, wallet: owner.wallet, hash: sent.hash, key: sent.key });
}
const link = await makeLink({ base: BASE, token, site: SITE, hash: sent.hash, key: sent.key, ttl: 86400, recipient: friend.key, recipientLabel: '$afriend', wallet: owner.wallet });
void api;

const CONNECT = '[data-bwx-connect] button'; // on the front page
const ONLY = process.env.ONLY;
const scene = async (name, run) => { if (ONLY && !name.includes(ONLY)) return; console.log(name); try { await run(); } catch (e) { ok(false, `it stopped: ${e.message}`); } await clean(); };

// ================= /send
await scene('/send: signs in on the phone, and comes back in a new tab', async () => {
  const first = await tab(`${SITE}/send`);
  const w = walletApp(await pressed(first, '#signin'), owner.root);
  const to = await back(w);
  w.front(false); // the person is back in the browser
  const next = await tab(to);
  ok(await next.until(`location.pathname === '/send' && !document.querySelector('#app').hidden`), 'the new tab goes on to /send, signed in');
  ok(await next.says('Your files'), 'the files are there');
  ok(await next.until(`document.querySelectorAll('#files li .ext').length === 2`), 'both of them');
  ok(await next.says('Open bWalletX to unlock your files, then come back here.'), 'it says how to unlock them');
  ok(!w.phone.requests.length, 'the wallet was asked for nothing more to sign in');
  await next.shot('send-back.png');
  await next.click('#unlock');
  ok(await next.until('true') && (await sleep(200), next.went.includes('bwalletx://open')), 'the button opens bWalletX');
  w.front(true);
  ok(await next.says('holiday-plan.pdf') && await next.says('garden.jpg'), 'after one trip to bWalletX the names are there');
  ok(w.phone.requests.join() === 'decrypt,decrypt', `it was asked for the two keys, once each (${w.phone.requests})`);
  await next.shot('send-open.png');
  await first.look(); // the person goes back to it
  ok(await first.says('your sign-in carries on there'), 'the tab it was started in says to carry on in the other one');
  ok(await first.ev(`document.querySelector('#gate-err').hidden && !document.querySelector('.bwx-ov')`), 'and shows no error and no sheet');
  await first.shot('send-first-tab.png');
  await next.ev('location.reload()');
  await sleep(500);
  ok(await next.says('holiday-plan.pdf'), 'after a reload: still signed in, and the files open');
});

await scene('/send: a wallet that signs nothing with Connect', async () => {
  const first = await tab(`${SITE}/send`);
  const w = walletApp(await pressed(first, '#signin'), owner.root, { fold: false });
  const to = await back(w);
  w.front(false);
  const next = await tab(to);
  ok(await next.says('One more step: open bWalletX and approve the sign-in'), 'the new tab says what is left to do');
  await next.shot('send-one-more-step.png');
  w.front(true);
  ok(await next.until(`location.pathname === '/send' && !document.querySelector('#app').hidden`), 'and is signed in once that is approved');
  ok(await next.says('holiday-plan.pdf'), 'with the files');
});

await scene('/send: the first tab finished connecting by itself', async () => {
  const first = await tab(`${SITE}/send`);
  const w = walletApp(await pressed(first, '#signin'), owner.root, { fold: false });
  const to = await back(w);
  ok(await first.until(`!document.querySelector('#app').hidden`), 'the first tab signs in');
  const next = await tab(to);
  ok(await next.until(`location.pathname === '/send' && !document.querySelector('#app').hidden`), 'and so does the tab bWalletX opened');
});

// ================= /s/:id
await scene('/send: bWalletX is asleep by the time the new tab is there', async () => {
  const first = await tab(`${SITE}/send`);
  const w = walletApp(await pressed(first, '#signin'), owner.root, { silent: true });
  const to = await back(w);
  w.front(false);
  const next = await tab(to);
  ok(await next.says('One more step: open bWalletX and approve the sign-in', 45_000), 'the new tab says what is left to do');
  w.front(true);
  ok(await next.until(`location.pathname === '/send' && !document.querySelector('#app').hidden`), 'and is signed in once that is approved');
  await first.look();
  await sleep(3000);
  if (process.env.DEBUG) console.log((await first.text()).replace(/\s+/g, ' ').slice(300, 800), w.phone.requests);
});

await scene('/s: a file sent to this person', async () => {
  const first = await tab(link.url);
  const w = walletApp(await pressed(first, '#b-signin'), friend.root);
  const to = await back(w);
  w.front(false);
  const next = await tab(to);
  ok(await next.says('You’re signed in. Open bWalletX to unlock the file, then come back here.'), 'the new tab goes on to the file, signed in');
  ok((await next.ev('location.href')) === link.url, 'on the file’s own page');
  await next.shot('s-back.png');
  w.front(true);
  ok(await next.says('garden.jpg'), 'and shows the file once bWalletX has unlocked it');
  ok(w.phone.requests.join() === 'decrypt', `one question to the wallet (${w.phone.requests})`);
  await next.shot('s-open.png');
  await first.look(); // the person goes back to it
  ok(await first.says('your sign-in carries on there'), 'the tab it was started in says to carry on in the other one');
  ok(await first.ev(`document.querySelector('#b-err').hidden`), 'and shows no error');
  await first.shot('s-first-tab.png');
});

await scene('/s: it was sent to somebody else', async () => {
  const first = await tab(link.url);
  const w = walletApp(await pressed(first, '#b-signin'), stranger.root);
  const next = await tab(await back(w));
  ok(await next.says('This file was sent to someone else.'), 'the new tab says so');
});

await scene('/s: a wallet that signs nothing with Connect', async () => {
  const first = await tab(link.url);
  const w = walletApp(await pressed(first, '#b-signin'), friend.root, { fold: false });
  const to = await back(w);
  w.front(false);
  const next = await tab(to);
  ok(await next.says('One more step: open bWalletX and approve the sign-in'), 'the new tab says what is left to do');
  w.front(true);
  ok(await next.says('garden.jpg'), 'and shows the file after it');
});

await scene('the front page: Connect after a sign-in that was given up', async () => {
  const gaveUp = await tab(`${SITE}/send`);
  await pressed(gaveUp, '#signin');
  await gaveUp.ev(`document.querySelector('.bwx-ov').remove()`);
  const front = await tab(`${SITE}/`);
  const w = walletApp(await pressed(front, CONNECT), owner.root, { fold: false });
  const to = await back(w);
  ok(await front.until(`!!localStorage.getItem('bwalletx.connect.pairing.v1')`, 30_000), 'the front page connects by itself');
  const next = await tab(to);
  await sleep(4000);
  ok((await next.ev('location.pathname')) === '/', 'the tab bWalletX opened stays on the front page');
});

await scene('/send: another wallet was connected before the sign-in was finished', async () => {
  const front = await tab(`${SITE}/`);
  walletApp(await pressed(front, CONNECT), stranger.root);
  ok(await front.until(`localStorage.getItem('bwx:connected')?.startsWith('${stranger.key} ')`, 40_000), 'the other wallet is connected');
  const c = await post('/v1/auth/challenge', {});
  const { signature } = await owner.wallet.createSignature({ protocolID: c.protocolID, keyID: c.keyID, counterparty: 'anyone', data: [...Buffer.from(c.message)] });
  await front.ev(`sessionStorage.setItem('bwx:back', '1'); sessionStorage.setItem('bdx:signed', ${JSON.stringify(JSON.stringify({ identityKey: owner.key, nonce: c.nonce, signature: [...signature] }))}); location.href = '/send'`);
  ok(await front.says('The connected wallet isn’t the one that signed in. Sign in again'), 'it stops, and asks to sign in again');
  ok(await front.ev(`document.querySelector('#app').hidden && !sessionStorage.getItem('bdx:session') && document.querySelector('#signin').textContent === 'Sign in with bWalletX'`), 'nobody is signed in');
  ok((await front.ev(`localStorage.getItem('bwx:connected')`)).startsWith(stranger.key), 'and what is known of the connected wallet is unchanged');
});

await scene('on a computer, with a wallet in the browser', async () => {
  for (const [url, button, who, words] of [[`${SITE}/send`, '#signin', owner, 'holiday-plan.pdf'], [link.url, '#b-signin', friend, 'garden.jpg']]) {
    const t = await tab(url, { phone: false, wallet: who.root });
    await t.until(`document.readyState === 'complete' && !!document.querySelector('${button}')?.offsetParent`);
    await t.click(button);
    ok(await t.says(words), `${new URL(url).pathname.slice(0, 5)}: signs in, and ${words} is there`);
  }
});

await scene('the front page', async () => { for (const phone of [true, false]) {
  const t = await tab(`${SITE}/`, { phone });
  await t.until('document.readyState === "complete"');
  const links = await t.ev(`[...document.querySelectorAll('a[href^="https://app.bdrivex.com"]')].map((a) => [a.textContent, !!a.offsetParent])`);
  ok(JSON.stringify(links) === JSON.stringify([['Open the app', true]]), `one link to the app (${JSON.stringify(links)})`);
  ok(await t.ev('document.documentElement.scrollWidth <= innerWidth'), 'no sideways scroll');
  await t.shot(`front-${phone ? 'phone' : 'computer'}.png`);
} });

console.log(fails ? `\n${fails} failed` : `\nall passed; pictures in ${OUT}`);
process.exit(fails ? 1 : 0);
