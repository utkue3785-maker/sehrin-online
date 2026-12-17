// Şehrin Efsanesi — online sunucu:  node server.js
// DATABASE_URL ortam değişkeni varsa (Neon / PostgreSQL) hesaplar ve oyun kayıtları kalıcı tutulur.
// Yoksa eski yöntem: bellekte (sunucu uyuyunca silinir).
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), os = require('os');

const PORT = process.env.PORT || 3000;
const ODA_KAPASITE = 20;                       // bir odadaki en fazla oyuncu
const PUBLIC = path.join(__dirname, 'public');
const HESAP_DOSYA = path.join(__dirname, 'hesaplar.json');

// ---------- Hesaplar (şifreler tuzlanıp özetlenerek saklanır) ----------
let hesaplar = Object.create(null);
try { Object.assign(hesaplar, JSON.parse(fs.readFileSync(HESAP_DOSYA, 'utf8'))); } catch (e) {}
const kaydet = () => { if (!process.env.FIREBASE_API_KEY) fs.writeFile(HESAP_DOSYA, JSON.stringify(hesaplar), () => {}); };
const ozet = (key, salt) => new Promise((ok, no) => crypto.scrypt(key, salt, 32, (e, b) => e ? no(e) : ok(b.toString('hex'))));
const AD_KURALI = /^[A-Za-z0-9ÇĞİÖŞÜçğıöşü_ ]{3,16}$/;

// ---------- Kalıcı depo: Neon / PostgreSQL (DATABASE_URL) ----------
function dbAdresi() {
  const m = String(process.env.DATABASE_URL || '').match(/postgres(?:ql)?:\/\/[^\s'"]+/);
  if (!m) return '';
  try {
    const u = new URL(m[0]);
    u.searchParams.delete('channel_binding'); u.searchParams.delete('sslmode');
    return u.toString();
  } catch (e) { console.log('DATABASE_URL okunamadı'); return ''; }
}
let db = null;
{
  const adr = dbAdresi();
  if (adr) {
    try {
      const { Pool } = require('pg');
      const yerel = /@(localhost|127\.0\.0\.1)[:/]/.test(adr);
      db = new Pool({ connectionString: adr, ssl: yerel ? false : true, max: 4,
                      idleTimeoutMillis: 60000, connectionTimeoutMillis: 20000 });
      db.on('error', e => console.log('Veritabanı bağlantısı koptu (yeniden bağlanılacak):', e.message));
      console.log('Kalıcı kayıt: PostgreSQL (DATABASE_URL)');
    } catch (e) { db = null; console.log('pg paketi yüklenemedi, hesaplar bellekte tutulacak:', e.message); }
  } else console.log('DATABASE_URL yok: hesaplar ve kayıtlar bellekte (sunucu uyuyunca silinir)');
}
let tablolar = null;
function hazir() {
  if (!tablolar) tablolar = db.query(
    `CREATE TABLE IF NOT EXISTS se_hesap (k text PRIMARY KEY, ad text NOT NULL, salt text NOT NULL,
       hash text NOT NULL, olustu timestamptz NOT NULL DEFAULT now());
     CREATE TABLE IF NOT EXISTS se_kayit (k text PRIMARY KEY REFERENCES se_hesap(k) ON DELETE CASCADE,
       veri text NOT NULL, surum integer NOT NULL, guncel timestamptz NOT NULL DEFAULT now());
     ALTER TABLE se_hesap ADD COLUMN IF NOT EXISTS son_giris timestamptz;
     CREATE TABLE IF NOT EXISTS se_ozet (gun date PRIMARY KEY, aktif integer NOT NULL DEFAULT 0, tepe integer NOT NULL DEFAULT 0);
     CREATE TABLE IF NOT EXISTS se_yasak (k text PRIMARY KEY, ad text NOT NULL, sebep text, tarih timestamptz NOT NULL DEFAULT now());`
  ).then(() => db.query('SELECT k, ad, sebep, tarih FROM se_yasak'))
   .then(r => { yasakli.clear(); for (const x of r.rows) yasakli.set(x.k, { ad: x.ad, sebep: x.sebep, tarih: new Date(x.tarih).getTime() }); })
   .catch(e => { tablolar = null; throw e; });
  return tablolar;
}
async function hesapBul(k) {
  if (!db) return hesaplar[k] || null;
  await hazir();
  const r = await db.query('SELECT ad, salt, hash FROM se_hesap WHERE k = $1', [k]);
  return r.rows[0] || null;
}
async function hesapAc(k, ad, salt, hash) {
  if (!db) { if (hesaplar[k]) return false; hesaplar[k] = { ad, salt, hash }; kaydet(); return true; }
  await hazir();
  const r = await db.query('INSERT INTO se_hesap (k, ad, salt, hash) VALUES ($1, $2, $3, $4) ON CONFLICT (k) DO NOTHING RETURNING k',
                           [k, ad, salt, hash]);
  return r.rowCount === 1;
}
const bellekKayit = new Map();                 // DATABASE_URL yoksa: k -> {veri, surum, guncel}
async function kayitAl(k) {
  if (!db) return bellekKayit.get(k) || null;
  await hazir();
  const r = await db.query('SELECT veri, surum, guncel FROM se_kayit WHERE k = $1', [k]);
  const x = r.rows[0];
  return x ? { veri: x.veri, surum: Number(x.surum), guncel: new Date(x.guncel).getTime() } : null;
}
// taban: oyunun bildiği son kayıt sürümü. Başka cihaz arada daha yeni kayıt yazdıysa
// (ve oyuncu "telefondakini kullan" demediyse) üstüne yazılmaz, çakışma döner.
async function kayitYaz(k, veri, taban, zorla) {
  if (!db) {
    const e = bellekKayit.get(k);
    if (e && !zorla && e.surum !== taban) return { cakisma: e };
    const y = { veri, surum: (e ? e.surum : 0) + 1, guncel: Date.now() };
    bellekKayit.set(k, y);
    return { surum: y.surum };
  }
  await hazir();
  const r = await db.query(
    `INSERT INTO se_kayit (k, veri, surum) VALUES ($1, $2, 1)
     ON CONFLICT (k) DO UPDATE SET veri = EXCLUDED.veri, surum = se_kayit.surum + 1, guncel = now()
       WHERE $3::boolean OR se_kayit.surum = $4::integer
     RETURNING surum`, [k, veri, !!zorla, taban | 0]);
  if (r.rowCount) return { surum: Number(r.rows[0].surum) };
  return { cakisma: await kayitAl(k) };
}

// ---------- İstatistik (yönetim paneli için) ----------
const BASLANGIC = Date.now();
const trGun = (t) => new Date(t || Date.now()).toLocaleDateString('en-CA', { timeZone: 'Europe/Istanbul' });  // 2026-12-17
const aktif = new Map();                        // k -> {ad, t: son görülme, yer: 'online' | 'oyun'}
const bugunSayilan = new Set();                 // "gün|k": bugün sayılmış hesaplar (tekrar yazmamak için)
const bellekOzet = new Map();                   // DATABASE_URL yoksa: gün -> {aktif, tepe}
const bellekGiris = new Map();                  // DATABASE_URL yoksa: k -> {ad, olustu}
let tepe = { gun: '', n: 0 };
const yasakli = new Map();                      // k -> {ad, sebep, tarih}
const ozetAl = gun => { if (!bellekOzet.has(gun)) bellekOzet.set(gun, { aktif: 0, tepe: 0 }); return bellekOzet.get(gun); };
function etkinlik(k, ad, yer) {                 // oyuncu görüldü: son görülme + günlük aktif sayısı
  if (!k) return;
  const a = aktif.get(k);
  if (a) { a.t = Date.now(); a.ad = ad || a.ad; if (yer === 'online' || a.yer !== 'online') a.yer = yer; }
  else aktif.set(k, { ad, t: Date.now(), yer });
  if (aktif.size > 5000) for (const [kk, v] of aktif) if (Date.now() - v.t > 86400000) aktif.delete(kk);
  const gun = trGun(), anahtar = gun + '|' + k;
  if (bugunSayilan.has(anahtar)) return;
  if (bugunSayilan.size > 20000) bugunSayilan.clear();
  bugunSayilan.add(anahtar);
  if (!db) { ozetAl(gun).aktif++; return; }
  // Hesabın bugünkü ilk girişiyse günün aktif sayısını bir artır (yeniden başlatmada iki kez sayılmaz)
  hazir().then(() => db.query(
    `UPDATE se_hesap SET son_giris = now() WHERE k = $1
       AND (son_giris IS NULL OR (son_giris AT TIME ZONE 'Europe/Istanbul')::date < $2::date) RETURNING k`, [k, gun]))
    .then(r => r.rowCount ? db.query(`INSERT INTO se_ozet (gun, aktif) VALUES ($1::date, 1)
       ON CONFLICT (gun) DO UPDATE SET aktif = se_ozet.aktif + 1`, [gun]) : null)
    .catch(e => console.log('İstatistik yazılamadı:', e.message));
}
const onlineSayi = () => { let n = 0; for (const s of odalar.values()) n += s.size; return n; };
function tepeIsle() {                           // günün en kalabalık anı
  const gun = trGun(), n = onlineSayi();
  if (tepe.gun !== gun) tepe = { gun, n: 0 };
  if (n <= tepe.n) return;
  tepe.n = n;
  if (!db) { const o = ozetAl(gun); o.tepe = Math.max(o.tepe, n); return; }
  hazir().then(() => db.query(`INSERT INTO se_ozet (gun, tepe) VALUES ($1::date, $2)
     ON CONFLICT (gun) DO UPDATE SET tepe = GREATEST(se_ozet.tepe, EXCLUDED.tepe)`, [gun, n]))
    .catch(e => console.log('İstatistik yazılamadı:', e.message));
}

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

// Veritabanına geçmeden önce Firebase'de açılmış hesaplar: ad oradaysa yalnız doğru şifreyle taşınır
async function fbEskiHesap(ad, key) {
  const k = ad.toLocaleLowerCase('tr-TR');
  const kimlik = { email: crypto.createHash('sha256').update(k).digest('hex').slice(0, 32) + '@sehrin.game', password: key, returnSecureToken: true };
  try {
    const r = await fbIstek('accounts:signInWithPassword', kimlik);
    if (r.ok) return { durum: 'dogru', ad: r.j.displayName || ad };
    if (r.kod === 'INVALID_PASSWORD' || r.kod === 'USER_DISABLED') return { durum: 'yanlis' };
    if (r.kod === 'TOO_MANY_ATTEMPTS_TRY_LATER') return { durum: 'bilinmiyor' };
    if (r.kod === 'EMAIL_NOT_FOUND' || r.kod === 'INVALID_LOGIN_CREDENTIALS') {
      const y = await fbIstek('accounts:signUp', kimlik);     // hesap yoksa açılır (Firebase'de de dursun)
      if (y.ok) { fbIstek('accounts:update', { idToken: y.j.idToken, displayName: ad, returnSecureToken: false }).catch(() => {}); return { durum: 'yok' }; }
      if (y.kod === 'EMAIL_EXISTS') return { durum: 'yanlis' };
      if (y.kod === 'TOO_MANY_ATTEMPTS_TRY_LATER') return { durum: 'bilinmiyor' };
    }
    if (/^(API|API_KEY_INVALID|CONFIGURATION_NOT_FOUND|OPERATION_NOT_ALLOWED|PROJECT_NOT_FOUND|PERMISSION_DENIED)$/.test(r.kod)) {
      console.log('Firebase ayarı geçersiz, kontrol atlandı:', r.kod);   // ayar bozuksa yeni hesaplar engellenmesin
      return { durum: 'yok' };
    }
    console.log('Firebase şu an yanıt vermiyor:', r.kod);
    return { durum: 'bilinmiyor' };
  } catch (e) { console.log('Firebase ulaşılamadı:', e && e.message); return { durum: 'bilinmiyor' }; }
}

const dogrulanmis = new Map();                 // k -> key (bu açılışta şifresi doğrulanmış hesaplar)
async function girisYap(ad, key, ip) {
  if (cokDeneme(ip)) return { hata: 'Çok fazla deneme, 1 dakika bekle' };
  if (typeof ad !== 'string' || !AD_KURALI.test(ad) || ad.trim() !== ad) return { hata: 'Ad 3-16 karakter olmalı (harf, rakam, _ )' };
  if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) return { hata: 'Geçersiz şifre verisi' };
  const k = ad.toLocaleLowerCase('tr-TR');
  let h = await hesapBul(k);
  if (!h) {                                    // ilk giriş: hesap açılır, ad artık bu oyuncunundur
    if (db && FB_KEY) {
      const f = await fbEskiHesap(ad, key);
      if (f.durum === 'yanlis') { hataSay(ip); return { hata: 'Bu ad alınmış ya da şifre yanlış' }; }
      if (f.durum === 'bilinmiyor') return { hata: 'Giriş sunucusu şu an yanıt vermiyor, tekrar dene' };
      if (f.ad) ad = f.ad;
    }
    const salt = crypto.randomBytes(16).toString('hex');
    if (await hesapAc(k, ad, salt, await ozet(key, salt))) { dogrulanmis.set(k, key); return { ad, k, yeni: true }; }
    h = await hesapBul(k);                     // aynı anda başkası aldıysa
    if (!h) return { hata: 'Giriş sunucusu şu an yanıt vermiyor, tekrar dene' };
  }
  if (dogrulanmis.get(k) === key) return { ad: h.ad, k };
  if (!crypto.timingSafeEqual(Buffer.from(await ozet(key, h.salt), 'hex'), Buffer.from(h.hash, 'hex'))) {
    hataSay(ip);
    return { hata: 'Bu ad alınmış ya da şifre yanlış' };
  }
  dogrulanmis.set(k, key);
  return { ad: h.ad, k };
}
// Veritabanı varsa hesaplar orada; yoksa Firebase (ayarlıysa); o da yoksa bellekte
async function girisFn(ad, key, ip) {
  const r = (!db && FB_KEY) ? await girisFirebase(ad, key, ip) : await girisYap(ad, key, ip);
  if (!r.hata && yasakli.has(r.k)) return { hata: 'Bu hesap kurallara uymadığı için kapatıldı' };
  return r;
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
    Promise.resolve().then(() => girisFn(m.ad, m.key, c.ip))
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
    const o = c.oyuncu = { id: ++sonId, ad: r.ad, k: r.k, g: gorunum(m.g), d: null, gonder: c.gonder, kapat: c.kapat, giris: Date.now() };
    odayaKoy(o);
    etkinlik(o.k, o.ad, 'online'); tepeIsle();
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
    const a = aktif.get(o.k); if (a) a.t = Date.now();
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

// ---------- Bulut kayıt API'si (oyun buraya POST eder) ----------
//   /api/giris   {ad, key}                     -> {ok, ad, kayit:{veri, surum, guncel} | null}
//   /api/kaydet  {ad, key, veri, surum, zorla} -> {ok, surum}  |  409 {hata:'cakisma', kayit}
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS',
               'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' };
const KAYIT_SINIR = 250000;                    // bir oyun kaydı en fazla ~250 KB
const sonKayit = new Map();                    // k -> son kayıt zamanı
function cevap(res, kod, nesne) {
  res.writeHead(kod, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, CORS));
  res.end(JSON.stringify(nesne));
}
function govdeOku(req, sinir) {
  return new Promise(ok => {
    const parcalar = []; let n = 0, bitti = false;
    req.on('data', p => { if (bitti) return; n += p.length; if (n > sinir) { bitti = true; ok(null); req.resume(); } else parcalar.push(p); });
    req.on('end', () => { if (!bitti) { bitti = true; ok(Buffer.concat(parcalar).toString('utf8')); } });
    req.on('error', () => { if (!bitti) { bitti = true; ok(null); } });
  });
}
async function api(req, res, yol, ip) {
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  if (req.method !== 'POST') return cevap(res, 405, { hata: 'POST kullan' });
  if (yol !== '/api/giris' && yol !== '/api/kaydet') return cevap(res, 404, { hata: 'Bulunamadı' });
  const metin = await govdeOku(req, KAYIT_SINIR * 2 + 4096);
  if (metin === null) return cevap(res, 413, { hata: 'Kayıt çok büyük' });
  let m; try { m = JSON.parse(metin); } catch (e) { return cevap(res, 400, { hata: 'Bozuk istek' }); }
  if (!m || typeof m !== 'object') return cevap(res, 400, { hata: 'Bozuk istek' });
  const g = await girisFn(m.ad, m.key, ip);
  if (g.hata) return cevap(res, /yanıt vermiyor|Çok fazla|bekle/.test(g.hata) ? 503 : 403, { hata: g.hata });
  etkinlik(g.k, g.ad, 'oyun');
  if (g.yeni && !db) bellekGiris.set(g.k, { ad: g.ad, olustu: Date.now() });
  if (yol === '/api/giris') {
    console.log(g.ad + (g.yeni ? ' hesap açtı' : ' giriş yaptı'));
    return cevap(res, 200, { ok: true, ad: g.ad, kayit: await kayitAl(g.k) });
  }
  const veri = typeof m.veri === 'string' ? m.veri : '';
  let gecerli = veri.length > 1 && veri.length <= KAYIT_SINIR;
  if (gecerli) try { const o = JSON.parse(veri); gecerli = !!o && typeof o === 'object' && !Array.isArray(o); } catch (e) { gecerli = false; }
  if (!gecerli) return cevap(res, 400, { hata: 'Geçersiz kayıt' });
  const simdi = Date.now();
  if (simdi - (sonKayit.get(g.k) || 0) < 2000) return cevap(res, 429, { hata: 'Çok sık kayıt' });
  sonKayit.set(g.k, simdi);
  const r = await kayitYaz(g.k, veri, Number(m.surum) || 0, m.zorla === true);
  if (r.cakisma) return cevap(res, 409, { hata: 'cakisma', kayit: r.cakisma });
  return cevap(res, 200, { ok: true, surum: r.surum });
}

// ---------- Yönetim paneli: /yonetim  (şifre Render'daki YONETIM_SIFRE ortam değişkeninden) ----------
const YONETIM_SIFRE = String(process.env.YONETIM_SIFRE || '');
const ozetB = v => crypto.createHash('sha256').update(String(v)).digest();
const yoneticiMi = sifre => YONETIM_SIFRE.length >= 8 && typeof sifre === 'string' && crypto.timingSafeEqual(ozetB(sifre), ozetB(YONETIM_SIFRE));
const sayiAl = v => Number(v) || 0;
function oyuncuBul(f) { const l = []; for (const set of odalar.values()) for (const p of set) if (f(p)) l.push(p); return l; }
function disariAt(p, msg) { p.gonder(JSON.stringify({ t: 'hata', msg })); ayril(p); p.kapat(); }
async function durumTopla() {
  const simdi = Date.now(), gun = trGun();
  const son = dk => { let n = 0; for (const a of aktif.values()) if (simdi - a.t < dk * 60000) n++; return n; };
  const d = {
    saat: simdi, gun,
    sunucu: { calisma: Math.round((simdi - BASLANGIC) / 1000), bellek: Math.round(process.memoryUsage().rss / 1048576), veritabani: !!db, node: process.version },
    online: onlineSayi(), son5: son(5), son60: son(60), tepeBugun: tepe.gun === gun ? tepe.n : 0,
    odalar: [...odalar].sort((a, b) => a[0] - b[0]).map(([no, set]) => ({
      oda: no, oyuncular: [...set].map(o => ({ id: o.id, ad: o.ad, sure: Math.round((simdi - (o.giris || simdi)) / 1000),
        arac: o.g.car, hiz: o.d ? Math.round(Math.abs(o.d[6]) * 3.6) : 0, yaya: !!(o.d && o.d[7]) })) })),
    sonGorulen: [...aktif.values()].filter(a => simdi - a.t < 3600000).sort((a, b) => b.t - a.t).slice(0, 40)
      .map(a => ({ ad: a.ad, once: Math.round((simdi - a.t) / 1000), yer: a.yer })),
    yasaklar: [...yasakli.values()].sort((a, b) => b.tarih - a.tarih)
  };
  if (!db) {
    const zengin = [];
    for (const [k, v] of bellekKayit) { try { const o = JSON.parse(v.veri); zengin.push({ ad: (hesaplar[k] || bellekGiris.get(k) || { ad: k }).ad, para: sayiAl(o.money), arac: Array.isArray(o.owned) ? o.owned.length : 0, guncel: v.guncel }); } catch (e) {} }
    const gunler = [];
    for (let i = 13; i >= 0; i--) {
      const g = trGun(simdi - i * 86400000), o = bellekOzet.get(g) || { aktif: 0, tepe: 0 };
      gunler.push({ gun: g, aktif: o.aktif, tepe: o.tepe, yeni: [...bellekGiris.values()].filter(x => trGun(x.olustu) === g).length });
    }
    const yeniler = [...bellekGiris.values()].sort((a, b) => b.olustu - a.olustu).slice(0, 10);
    return Object.assign(d, {
      hesap: Object.keys(hesaplar).length, kayit: bellekKayit.size,
      bugunYeni: gunler[13].yeni, haftaYeni: gunler.slice(7).reduce((t, g) => t + g.yeni, 0), haftaAktif: d.son60,
      bugunAktif: gunler[13].aktif, gunler, zengin: zengin.sort((a, b) => b.para - a.para).slice(0, 10),
      yeniHesaplar: yeniler, sonKayitlar: [...bellekKayit].sort((a, b) => b[1].guncel - a[1].guncel).slice(0, 10).map(([k, v]) => ({ ad: (bellekGiris.get(k) || { ad: k }).ad, guncel: v.guncel }))
    });
  }
  await hazir();
  const q = (t, p) => db.query(t, p).then(r => r.rows);
  const [say, gunler, zengin, yeniler, sonKayitlar] = await Promise.all([
    q(`SELECT (SELECT count(*) FROM se_hesap) AS hesap, (SELECT count(*) FROM se_kayit) AS kayit,
              (SELECT count(*) FROM se_hesap WHERE (olustu AT TIME ZONE 'Europe/Istanbul')::date = $1::date) AS bugun_yeni,
              (SELECT count(*) FROM se_hesap WHERE olustu > now() - interval '7 days') AS hafta_yeni,
              (SELECT count(*) FROM se_hesap WHERE son_giris > now() - interval '7 days') AS hafta_aktif`, [gun]),
    q(`SELECT g::date::text AS gun, COALESCE(o.aktif, 0) AS aktif, COALESCE(o.tepe, 0) AS tepe,
              (SELECT count(*) FROM se_hesap h WHERE (h.olustu AT TIME ZONE 'Europe/Istanbul')::date = g::date) AS yeni
         FROM generate_series($1::date - 13, $1::date, interval '1 day') AS g
         LEFT JOIN se_ozet o ON o.gun = g::date ORDER BY g`, [gun]),
    q(`SELECT h.ad, k.guncel, x.para, x.arac FROM se_kayit k JOIN se_hesap h ON h.k = k.k,
         LATERAL (SELECT CASE WHEN (k.veri::jsonb->>'money') ~ '^-?[0-9]+([.][0-9]+)?$' THEN (k.veri::jsonb->>'money')::numeric ELSE 0 END AS para,
                         CASE WHEN jsonb_typeof(k.veri::jsonb->'owned') = 'array' THEN jsonb_array_length(k.veri::jsonb->'owned') ELSE 0 END AS arac) AS x
         ORDER BY x.para DESC LIMIT 10`),
    q(`SELECT ad, olustu FROM se_hesap ORDER BY olustu DESC LIMIT 10`),
    q(`SELECT h.ad, k.guncel FROM se_kayit k JOIN se_hesap h ON h.k = k.k ORDER BY k.guncel DESC LIMIT 10`)
  ]);
  const t = v => new Date(v).getTime();
  const gl = gunler.map(g => ({ gun: g.gun, aktif: sayiAl(g.aktif), tepe: sayiAl(g.tepe), yeni: sayiAl(g.yeni) }));
  return Object.assign(d, {
    hesap: sayiAl(say[0].hesap), kayit: sayiAl(say[0].kayit), bugunYeni: sayiAl(say[0].bugun_yeni),
    haftaYeni: sayiAl(say[0].hafta_yeni), haftaAktif: sayiAl(say[0].hafta_aktif), bugunAktif: gl.length ? gl[gl.length - 1].aktif : 0,
    gunler: gl, zengin: zengin.map(z => ({ ad: z.ad, para: sayiAl(z.para), arac: sayiAl(z.arac), guncel: t(z.guncel) })),
    yeniHesaplar: yeniler.map(y => ({ ad: y.ad, olustu: t(y.olustu) })), sonKayitlar: sonKayitlar.map(y => ({ ad: y.ad, guncel: t(y.guncel) }))
  });
}
async function yonetimApi(req, res, yol, ip) {
  const yanit = (kod, o) => { res.writeHead(kod, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
  if (req.method !== 'POST') return yanit(405, { hata: 'POST kullan' });
  if (!YONETIM_SIFRE) return yanit(503, { hata: "Render'da YONETIM_SIFRE ortam değişkeni ayarlanmamış" });
  if (YONETIM_SIFRE.length < 8) return yanit(503, { hata: 'YONETIM_SIFRE en az 8 karakter olmalı' });
  if (cokDeneme(ip)) return yanit(429, { hata: 'Çok fazla yanlış deneme, 1 dakika bekle' });
  const metin = await govdeOku(req, 8192);
  let m; try { m = JSON.parse(metin || '{}'); } catch (e) { return yanit(400, { hata: 'Bozuk istek' }); }
  if (!yoneticiMi(m && m.sifre)) { hataSay(ip); return yanit(403, { hata: 'Şifre yanlış' }); }
  if (yol === '/api/yonetim/durum') return yanit(200, await durumTopla());
  if (yol === '/api/yonetim/at') {
    const l = oyuncuBul(p => p.id === Number(m.id));
    for (const p of l) disariAt(p, 'Yönetici tarafından odadan çıkarıldın');
    if (l.length) console.log('Yönetim: ' + l[0].ad + ' odadan çıkarıldı');
    return yanit(200, { ok: true, n: l.length });
  }
  if (yol === '/api/yonetim/duyuru') {
    const d = String(m.metin || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120);
    if (!d) return yanit(400, { hata: 'Duyuru boş' });
    let n = 0; for (const set of odalar.values()) { yayin(set, { t: 'uyari', msg: 'Duyuru: ' + d }); n += set.size; }
    console.log('Yönetim duyurusu (' + n + ' kişi): ' + d);
    return yanit(200, { ok: true, n });
  }
  if (yol === '/api/yonetim/yasakla' || yol === '/api/yonetim/yasak-kaldir') {
    const ad = String(m.ad || '').trim();
    if (!AD_KURALI.test(ad)) return yanit(400, { hata: 'Geçersiz oyuncu adı' });
    const k = ad.toLocaleLowerCase('tr-TR');
    if (yol === '/api/yonetim/yasak-kaldir') {
      if (db) { await hazir(); await db.query('DELETE FROM se_yasak WHERE k = $1', [k]); }
      yasakli.delete(k); console.log('Yönetim: ' + ad + ' yasağı kaldırıldı');
      return yanit(200, { ok: true });
    }
    const sebep = String(m.sebep || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200);
    let gosterilen = ad;
    if (db) {
      await hazir();
      const h = await db.query('SELECT ad FROM se_hesap WHERE k = $1', [k]); if (h.rows[0]) gosterilen = h.rows[0].ad;
      await db.query(`INSERT INTO se_yasak (k, ad, sebep) VALUES ($1, $2, $3)
         ON CONFLICT (k) DO UPDATE SET sebep = EXCLUDED.sebep, tarih = now()`, [k, gosterilen, sebep]);
    }
    yasakli.set(k, { ad: gosterilen, sebep, tarih: Date.now() });
    for (const p of oyuncuBul(p => p.k === k)) disariAt(p, 'Bu hesap kurallara uymadığı için kapatıldı');
    console.log('Yönetim: ' + gosterilen + ' yasaklandı');
    return yanit(200, { ok: true });
  }
  return yanit(404, { hata: 'Bulunamadı' });
}
const YONETIM_HTML = path.join(__dirname, 'yonetim.html');

const server = http.createServer((req, res) => {
  let yol;
  try { yol = decodeURIComponent(req.url.split('?')[0]); } catch (e) { res.writeHead(400); return res.end(); }
  if (yol === '/yonetim' || yol === '/yonetim/') {
    return fs.readFile(YONETIM_HTML, (err, veri) => {
      if (err) { res.writeHead(404); return res.end('yonetim.html bulunamadi'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow',
                           'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
      res.end(veri);
    });
  }
  if (yol.startsWith('/api/yonetim/')) {
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',').pop().trim();
    return yonetimApi(req, res, yol, ip).catch(e => {
      console.log('Yönetim hatası:', e && e.message);
      if (!res.headersSent) { res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ hata: 'Sunucu şu an yanıt vermiyor: ' + (e && e.message) })); }
    });
  }
  if (yol.startsWith('/api/')) {
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',').pop().trim();
    return api(req, res, yol, ip).catch(e => {
      console.log('API hatası:', e && e.message);
      if (!res.headersSent) cevap(res, 503, { hata: 'Sunucu şu an yanıt vermiyor, biraz sonra tekrar dene' });
    });
  }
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
  if (db) hazir().then(() => console.log('Veritabanı hazır')).catch(e => console.log('Veritabanına bağlanılamadı:', e.message));
  console.log('  Bu bilgisayarda:  http://localhost:' + PORT);
  for (const liste of Object.values(os.networkInterfaces()))
    for (const a of liste || []) if (a.family === 'IPv4' && !a.internal) console.log('  Aynı Wi-Fi\'deki telefonda:  http://' + a.address + ':' + PORT);
});
