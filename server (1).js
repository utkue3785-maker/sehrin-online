// Şehrin Efsanesi — online sunucu. Ek paket gerekmez:  node server.js
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), os = require('os');

const PORT = process.env.PORT || 3000;
const ODA_KAPASITE = 20;                       // bir odadaki en fazla oyuncu
const PUBLIC = path.join(__dirname, 'public');
const HESAP_DOSYA = path.join(__dirname, 'hesaplar.json');

// ---------- Hesaplar (şifreler tuzlanıp özetlenerek saklanır) ----------
let hesaplar = Object.create(null);
try { Object.assign(hesaplar, JSON.parse(fs.readFileSync(HESAP_DOSYA, 'utf8'))); } catch (e) {}
const kaydet = () => { if (!process.env.FIREBASE_API_KEY) fs.writeFile(HESAP_DOSYA, JSON.stringify(hesaplar), () => {}); };
const ozet = (key, salt) => crypto.scryptSync(key, salt, 32).toString('hex');
const AD_KURALI = /^[A-Za-z0-9ÇĞİÖŞÜçğıöşü_ ]{3,16}$/;

const denemeler = new Map();                   // ip -> {n, t}
function cokDeneme(ip) {
  const d = denemeler.get(ip);
  return d && Date.now() - d.t < 60000 && d.n >= 10;
}
function hataSay(ip) {
  let d = denemeler.get(ip);
  if (!d || Date.now() - d.t >= 60000) denemeler.set(ip, d = { n: 0, t: Date.now() });
  d.n++;
}

// ---------- Firebase Authentication (isteğe bağlı) ----------
// FIREBASE_API_KEY ortam değişkeni varsa hesaplar Firebase'de tutulur (kalıcı, ücretsiz).
// Yoksa eski yöntem: hesaplar.json (Render ücretsizde yeniden başlayınca silinir).
const FB_KEY = process.env.FIREBASE_API_KEY || '';
const FB_URL = process.env.FIREBASE_AUTH_URL || 'https://identitytoolkit.googleapis.com/v1';
async function fbIstek(yol, govde) {
  const r = await fetch(FB_URL + '/' + yol + '?key=' + encodeURIComponent(FB_KEY), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(govde), signal: AbortSignal.timeout(8000)
  });
  const j = await r.json().catch(() => ({}));
  return r.ok ? { ok: true, j } : { ok: false, kod: String((j.error && j.error.message) || 'HATA').split(' ')[0] };
}
async function girisFirebase(ad, key, ip) {
  if (cokDeneme(ip)) return { hata: 'Çok fazla deneme, 1 dakika bekle' };
  if (typeof ad !== 'string' || !AD_KURALI.test(ad) || ad.trim() !== ad) return { hata: 'Ad 3-16 karakter olmalı (harf, rakam, _ )' };
  if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) return { hata: 'Geçersiz şifre verisi' };
  const k = ad.toLocaleLowerCase('tr-TR');
  const email = crypto.createHash('sha256').update(k).digest('hex').slice(0, 32) + '@sehrin.game';
  const kimlik = { email, password: key, returnSecureToken: true };
  let r = await fbIstek('accounts:signInWithPassword', kimlik);
  if (r.ok) return { ad: r.j.displayName || ad, k };
  if (r.kod === 'TOO_MANY_ATTEMPTS_TRY_LATER') return { hata: 'Çok fazla deneme, biraz bekle' };
  if (r.kod === 'EMAIL_NOT_FOUND' || r.kod === 'INVALID_LOGIN_CREDENTIALS') {
    const y = await fbIstek('accounts:signUp', kimlik);   // ilk giriş: hesap açılır
    if (y.ok) {
      fbIstek('accounts:update', { idToken: y.j.idToken, displayName: ad, returnSecureToken: false }).catch(() => {});
      return { ad, k };
    }
    if (y.kod === 'EMAIL_EXISTS') { hataSay(ip); return { hata: 'Bu ad alınmış ya da şifre yanlış' }; }
    console.log('Firebase signUp hatası:', y.kod);
    return { hata: 'Giriş sunucusu şu an yanıt vermiyor, tekrar dene' };
  }
  console.log('Firebase signIn hatası:', r.kod);
  return { hata: 'Giriş sunucusu şu an yanıt vermiyor, tekrar dene' };
}

function girisYap(ad, key, ip) {
  if (cokDeneme(ip)) return { hata: 'Çok fazla deneme, 1 dakika bekle' };
  if (typeof ad !== 'string' || !AD_KURALI.test(ad) || ad.trim() !== ad) return { hata: 'Ad 3-16 karakter olmalı (harf, rakam, _ )' };
  if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) return { hata: 'Geçersiz şifre verisi' };
  const k = ad.toLocaleLowerCase('tr-TR');
  const h = hesaplar[k];
  if (!h) {                                    // ilk giriş: hesap açılır
    const salt = crypto.randomBytes(16).toString('hex');
    hesaplar[k] = { ad, salt, hash: ozet(key, salt) };
    kaydet();
    return { ad, k };
  }
  if (!crypto.timingSafeEqual(Buffer.from(ozet(key, h.salt), 'hex'), Buffer.from(h.hash, 'hex'))) {
    hataSay(ip);
    return { hata: 'Bu ad alınmış ya da şifre yanlış' };
  }
  return { ad: h.ad, k };
}

// ---------- Odalar ----------
const odalar = new Map();                      // numara -> Set(oyuncu)
let sonId = 0;
function odayaKoy(o) {
  // Önce yeri olan en kalabalık oda (herkes bir arada olsun), yoksa yeni oda
  let sec = 0;
  for (const [no, set] of odalar)
    if (set.size < ODA_KAPASITE && (!sec || set.size > odalar.get(sec).size)) sec = no;
  if (!sec) {
    sec = 1; while (odalar.has(sec)) sec++;
    odalar.set(sec, new Set());
    console.log('Yeni oda açıldı: Oda ' + sec);
  }
  const set = odalar.get(sec);
  const dolu = new Set([...set].map(p => p.slot));
  let slot = 0; while (dolu.has(slot)) slot++;
  o.oda = sec; o.slot = slot; set.add(o);
}
const yayin = (set, msg, haric) => { const s = JSON.stringify(msg); for (const p of set) if (p !== haric) p.gonder(s); };

function ayril(o) {
  const set = odalar.get(o.oda);
  if (!set || !set.delete(o)) return;
  yayin(set, { t: 'cikti', id: o.id });
  console.log(o.ad + ' ayrıldı (Oda ' + o.oda + ': ' + set.size + ')');
  if (!set.size) odalar.delete(o.oda);
}

// ---------- Mesajlar ----------
const sayi = (v, a, b) => (typeof v === 'number' && Number.isFinite(v)) ? Math.max(a, Math.min(b, v)) : 0;
function gorunum(g) {                          // diğerlerinin göreceği araç bilgisi
  g = g || {};
  return {
    car: sayi(g.car, 0, 500) | 0, col: sayi(g.col, 0, 0xffffff) | 0,
    wing: g.wing ? 1 : 0, stripe: g.stripe ? 1 : 0,
    rim: g.rim === undefined || g.rim === null ? null : sayi(g.rim, 0, 0xffffff) | 0,
    neon: sayi(g.neon, 0, 0xffffff) | 0,
    plt: String(g.plt || '').slice(0, 9), pls: sayi(g.pls, 0, 2) | 0
  };
}
function mesaj(c, metin) {
  let m; try { m = JSON.parse(metin); } catch (e) { return; }
  if (!m || typeof m !== 'object') return;
  if (!c.oyuncu) {
    if (m.t !== 'giris' || c.girisde) return;
    c.girisde = true;
    Promise.resolve(FB_KEY ? girisFirebase(m.ad, m.key, c.ip) : girisYap(m.ad, m.key, c.ip))
      .catch(e => { console.log('Giriş hatası:', e && e.message); return { hata: 'Giriş sunucusu şu an yanıt vermiyor, tekrar dene' }; })
      .then(r => { c.girisde = false; if (!c.kapandi) girisTamam(c, m, r); });
    return;
  }
  hareket(c, m);
}
function girisTamam(c, m, r) {
  {
    if (r.hata) { c.gonder(JSON.stringify({ t: 'hata', msg: r.hata })); return c.kapat(); }
    // aynı hesap zaten oyundaysa eski bağlantıyı kapat
    for (const set of odalar.values()) for (const p of [...set]) if (p.k === r.k) {
      p.gonder(JSON.stringify({ t: 'hata', msg: 'Bu hesapla başka yerden girildi' }));
      ayril(p); p.kapat();
    }
    const o = c.oyuncu = { id: ++sonId, ad: r.ad, k: r.k, g: gorunum(m.g), d: null, gonder: c.gonder, kapat: c.kapat };
    odayaKoy(o);
    const set = odalar.get(o.oda);
    c.gonder(JSON.stringify({
      t: 'hosgeldin', id: o.id, ad: o.ad, oda: o.oda, slot: o.slot, kap: ODA_KAPASITE, saat: Date.now(),
      oyuncular: [...set].filter(p => p !== o).map(p => ({ id: p.id, ad: p.ad, g: p.g, d: p.d }))
    }));
    yayin(set, { t: 'girdi', id: o.id, ad: o.ad, g: o.g }, o);
    console.log(o.ad + ' katıldı (Oda ' + o.oda + ': ' + set.size + '/' + ODA_KAPASITE + ')');
  }
}
function hareket(c, m) {
  const o = c.oyuncu;
  if (m.t === 'd' && Array.isArray(m.d) && m.d.length === 8) {
    // x, y, z, dönüşX, dönüşY, dönüşZ, hız, yaya mı
    o.d = m.d.map(v => Math.round(sayi(v, -1e7, 1e7) * 1000) / 1000);
  } else if (m.t === 'g') {
    o.g = gorunum(m.g);
    const set = odalar.get(o.oda);
    if (set) yayin(set, { t: 'g', id: o.id, g: o.g }, o);
  } else if (m.t === 's') {
    // sohbet: odadaki herkese (gönderen dahil) yayınlanır
    const metin = String(m.m == null ? '' : m.m).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120);
    if (!metin) return;
    const simdi = Date.now();
    if (simdi - (o.sonSohbet || 0) < 800) { o.gonder(JSON.stringify({ t: 'uyari', msg: 'Çok hızlı yazıyorsun' })); return; }
    o.sonSohbet = simdi;
    const set = odalar.get(o.oda);
    if (set) yayin(set, { t: 's', id: o.id, ad: o.ad, m: metin });
  }
}

// Saniyede ~12 kez herkesin konumunu oda arkadaşlarına gönder
setInterval(() => {
  for (const set of odalar.values()) {
    if (set.size < 2) continue;
    const p = [];
    for (const o of set) if (o.d) p.push([o.id, ...o.d]);
    yayin(set, { t: 'w', p });
  }
}, 80);

// ---------- Web sayfası ----------
const TURLER = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  let yol;
  try { yol = decodeURIComponent(req.url.split('?')[0]); } catch (e) { res.writeHead(400); return res.end(); }
  if (yol === '/durum') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    return res.end(JSON.stringify({ odalar: [...odalar].map(([no, s]) => ({ oda: no, oyuncu: s.size })) }));
  }
  if (yol === '/') yol = '/index.html';
  const dosya = path.join(PUBLIC, path.normalize(yol));
  if (!dosya.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(dosya, (err, veri) => {
    if (err) { res.writeHead(404); return res.end('Bulunamadi'); }
    res.writeHead(200, { 'Content-Type': TURLER[path.extname(dosya)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(veri);
  });
});

// ---------- WebSocket (RFC 6455, küçük metin mesajları) ----------
function cerceve(op, veri) {
  const n = veri.length;
  let h;
  if (n < 126) h = Buffer.from([0x80 | op, n]);
  else if (n < 65536) { h = Buffer.alloc(4); h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(n, 2); }
  else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([h, veri]);
}
server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || req.url.split('?')[0] !== '/ws') return sock.destroy();
  const kabul = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + kabul + '\r\n\r\n');
  sock.setNoDelay(true);

  // Render gibi servislerde gerçek istemci adresi bu başlıkta gelir
  const ip = String(req.headers['x-forwarded-for'] || sock.remoteAddress).split(',').pop().trim();
  const c = {
    ip, oyuncu: null,
    gonder: s => { if (!sock.destroyed && sock.writableLength < 262144) sock.write(cerceve(1, Buffer.from(s))); },
    kapat: () => { if (!sock.destroyed) sock.end(cerceve(8, Buffer.alloc(0))); setTimeout(() => sock.destroy(), 500); }
  };
  let tampon = Buffer.alloc(0), son = Date.now(), sayac = 0, pencere = Date.now();
  const canli = setInterval(() => {
    if (Date.now() - son > 90000 || (!c.oyuncu && Date.now() - son > 10000)) return sock.destroy();
    if (!sock.destroyed) sock.write(cerceve(9, Buffer.alloc(0)));
  }, 15000);

  sock.on('data', parca => {
    tampon = Buffer.concat([tampon, parca]);
    while (tampon.length >= 2) {
      const fin = tampon[0] & 0x80, op = tampon[0] & 0x0f, maske = tampon[1] & 0x80;
      let n = tampon[1] & 0x7f, i = 2;
      if (n === 126) { if (tampon.length < 4) return; n = tampon.readUInt16BE(2); i = 4; }
      else if (n === 127) return sock.destroy();
      if (!fin || !maske || n > 4096) return sock.destroy();
      if (tampon.length < i + 4 + n) return;
      const m = tampon.subarray(i, i + 4), v = Buffer.from(tampon.subarray(i + 4, i + 4 + n));
      for (let j = 0; j < v.length; j++) v[j] ^= m[j & 3];
      tampon = tampon.subarray(i + 4 + n);
      son = Date.now();
      if (son - pencere > 1000) { pencere = son; sayac = 0; }
      if (++sayac > 60) return sock.destroy();            // aşırı mesaj: bağlantıyı kes
      if (op === 8) return c.kapat();
      if (op === 9) sock.write(cerceve(10, v));
      else if (op === 1) mesaj(c, v.toString('utf8'));
    }
  });
  sock.on('error', () => {});
  sock.on('close', () => { c.kapandi = true; clearInterval(canli); if (c.oyuncu) ayril(c.oyuncu); });
});

server.listen(PORT, () => {
  console.log('Şehrin Efsanesi sunucusu çalışıyor.');
  console.log('  Bu bilgisayarda:  http://localhost:' + PORT);
  for (const liste of Object.values(os.networkInterfaces()))
    for (const a of liste || []) if (a.family === 'IPv4' && !a.internal) console.log('  Aynı Wi-Fi\'deki telefonda:  http://' + a.address + ':' + PORT);
});
