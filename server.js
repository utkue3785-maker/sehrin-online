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
     CREATE TABLE IF NOT EXISTS se_yasak (k text PRIMARY KEY, ad text NOT NULL, sebep text, tarih timestamptz NOT NULL DEFAULT now());
     ALTER TABLE se_hesap ADD COLUMN IF NOT EXISTS sure bigint NOT NULL DEFAULT 0;
     CREATE TABLE IF NOT EXISTS se_sohbet (id bigserial PRIMARY KEY, tarih timestamptz NOT NULL DEFAULT now(),
       oda integer NOT NULL, k text NOT NULL, ad text NOT NULL, metin text NOT NULL);
     CREATE INDEX IF NOT EXISTS se_sohbet_k ON se_sohbet (k, id);
     CREATE INDEX IF NOT EXISTS se_sohbet_tarih ON se_sohbet (tarih);
     CREATE TABLE IF NOT EXISTS se_ayar (k text PRIMARY KEY, v text NOT NULL);`
  ).then(() => db.query('SELECT k, v FROM se_ayar')).then(r => { for (const x of r.rows) ayar[x.k] = x.v; })
   .then(() => db.query('SELECT k, ad, sebep, tarih FROM se_yasak'))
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

// ---------- Ayarlar: zorunlu güncelleme ve KURUCU ünvanı ----------
const ayar = { min_surum: String(process.env.MIN_SURUM || ''), kurucu: String(process.env.KURUCU || '').toLocaleLowerCase('tr-TR') };
const SURUM_RE = /^\d{1,3}(\.\d{1,3}){0,3}$/;
function surumKiyas(a, b) {
  const x = String(a).split('.').map(n => parseInt(n, 10) || 0), y = String(b).split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d < 0 ? -1 : 1; }
  return 0;
}
const surumAl = v => { const t = String(v || '').trim().split(' ')[0]; return SURUM_RE.test(t) ? t : ''; };
// En düşük sürüm ayarlıysa: sürüm göndermeyen (6.6 ve öncesi) ya da daha eski oyunlar giremez
function surumEski(v) { const min = ayar.min_surum; if (!min) return false; const s = surumAl(v); return !s || surumKiyas(s, min) < 0; }
const GUNCELLE_MSG = "Oyunun yeni sürümü çıktı! Oynamaya devam etmek için Google Play'den güncelle.";
const rozet = k => (ayar.kurucu && k === ayar.kurucu) ? 'kurucu' : undefined;
async function ayarYaz(k, v) {
  ayar[k] = v;
  if (!db) return;
  await hazir();
  if (v) await db.query('INSERT INTO se_ayar (k, v) VALUES ($1, $2) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v', [k, v]);
  else await db.query('DELETE FROM se_ayar WHERE k = $1', [k]);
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
function etkinlik(k, ad, yer, v) {              // oyuncu görüldü: son görülme + günlük aktif sayısı
  if (!k) return;
  const a = aktif.get(k);
  if (a) { sureEkle(a); a.ad = ad || a.ad; if (yer === 'online' || a.yer !== 'online') a.yer = yer; if (v !== undefined) a.v = surumAl(v); }
  else aktif.set(k, { ad, t: Date.now(), yer, bek: 0, v: surumAl(v) });
  if (aktif.size > 5000) for (const [kk, v] of aktif) if (Date.now() - v.t > 86400000 && !v.bek) aktif.delete(kk);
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
// Tahmini oynama süresi: oyuncu oyundayken en geç 90 sn'de bir görülür (online hareket ya da bulut kaydı).
// İki görülme arası 4 dakikadan kısaysa o süre oynanmış sayılır; dakikada bir veritabanına eklenir.
const SURE_ARALIK = 240000;
const bellekSure = new Map();                   // DATABASE_URL yoksa: k -> saniye
function sureEkle(a) { const t = Date.now(), f = t - a.t; if (f > 0 && f <= SURE_ARALIK) a.bek = (a.bek || 0) + f; a.t = t; }
const bekleyenSure = k => { const a = aktif.get(k); return a ? Math.floor((a.bek || 0) / 1000) : 0; };
let sureYaziyor = false;
async function sureYaz() {
  if (sureYaziyor) return;
  const l = [];
  for (const [k, a] of aktif) if (a.bek >= 1000) { const sn = Math.floor(a.bek / 1000); a.bek -= sn * 1000; l.push({ k, s: sn }); }
  if (!l.length) return;
  if (!db) { for (const x of l) bellekSure.set(x.k, (bellekSure.get(x.k) || 0) + x.s); return; }
  sureYaziyor = true;
  try {
    await hazir();
    await db.query(`UPDATE se_hesap h SET sure = h.sure + v.s FROM json_to_recordset($1::json) AS v(k text, s bigint) WHERE h.k = v.k`, [JSON.stringify(l)]);
  } catch (e) {
    for (const x of l) { const a = aktif.get(x.k); if (a) a.bek += x.s * 1000; }
    console.log('Oynama süresi yazılamadı:', e.message);
  } finally { sureYaziyor = false; }
}
setInterval(sureYaz, 60000);

// ---------- Sohbet kaydı (kötüye kullanımı denetlemek için 7 gün saklanır) ----------
const SOHBET_GUN = 7;
const sohbetKuyruk = [], bellekSohbet = [];
let sohbetNo = 0, sohbetYaziyor = false;
function sohbetKaydet(o, metin) {
  const x = { id: ++sohbetNo, tarih: Date.now(), oda: o.oda | 0, k: o.k, ad: o.ad, metin };
  if (!db) { bellekSohbet.push(x); if (bellekSohbet.length > 1000) bellekSohbet.shift(); return; }
  sohbetKuyruk.push(x); if (sohbetKuyruk.length > 3000) sohbetKuyruk.splice(0, sohbetKuyruk.length - 3000);
}
async function sohbetYaz() {
  if (!db || sohbetYaziyor || !sohbetKuyruk.length) return;
  sohbetYaziyor = true;
  const l = sohbetKuyruk.splice(0, 500);
  try {
    await hazir();
    await db.query(`INSERT INTO se_sohbet (tarih, oda, k, ad, metin)
       SELECT to_timestamp(v.t / 1000.0), v.oda, v.k, v.ad, v.metin
         FROM json_to_recordset($1::json) AS v(t bigint, oda integer, k text, ad text, metin text)`,
      [JSON.stringify(l.map(x => ({ t: x.tarih, oda: x.oda, k: x.k, ad: x.ad, metin: x.metin })))]);
  } catch (e) {
    sohbetKuyruk.unshift(...l); if (sohbetKuyruk.length > 3000) sohbetKuyruk.length = 3000;
    console.log('Sohbet yazılamadı:', e.message);
  } finally { sohbetYaziyor = false; }
}
function sohbetTemizle() {
  if (db) hazir().then(() => db.query(`DELETE FROM se_sohbet WHERE tarih < now() - interval '${SOHBET_GUN} days'`)).catch(() => {});
  const sinir = Date.now() - SOHBET_GUN * 86400000;
  while (bellekSohbet.length && bellekSohbet[0].tarih < sinir) bellekSohbet.shift();
}
setInterval(sohbetYaz, 5000);
setInterval(sohbetTemizle, 3600000);
setTimeout(sohbetTemizle, 60000);
// Render yeniden başlatırken bekleyenleri kaydet
process.on('SIGTERM', () => {
  Promise.race([Promise.all([sohbetYaz(), sureYaz()]), new Promise(ok => setTimeout(ok, 4000))]).finally(() => process.exit(0));
});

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
    if (surumEski(m.v)) { c.gonder(JSON.stringify({ t: 'hata', msg: GUNCELLE_MSG, guncelle: 1 })); return c.kapat(); }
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
    const o = c.oyuncu = { id: ++sonId, ad: r.ad, k: r.k, g: gorunum(m.g), d: null, gonder: c.gonder, kapat: c.kapat, giris: Date.now(), v: surumAl(m.v) };
    odayaKoy(o);
    etkinlik(o.k, o.ad, 'online', m.v); tepeIsle();
    const set = odalar.get(o.oda);
    c.gonder(JSON.stringify({
      t: 'hosgeldin', id: o.id, ad: o.ad, oda: o.oda, slot: o.slot, kap: ODA_KAPASITE, saat: Date.now(), rz: rozet(o.k),
      oyuncular: [...set].filter(p => p !== o).map(p => ({ id: p.id, ad: p.ad, g: p.g, d: p.d, rz: rozet(p.k) }))
    }));
    yayin(set, { t: 'girdi', id: o.id, ad: o.ad, g: o.g, rz: rozet(o.k) }, o);
    console.log(o.ad + ' katıldı (Oda ' + o.oda + ': ' + set.size + '/' + ODA_KAPASITE + ')');
  }
}
function hareket(c, m) {
  const o = c.oyuncu;
  if (m.t === 'd' && Array.isArray(m.d) && m.d.length === 8) {
    // x, y, z, dönüşX, dönüşY, dönüşZ, hız, yaya mı
    o.d = m.d.map(v => Math.round(sayi(v, -1e7, 1e7) * 1000) / 1000);
    const a = aktif.get(o.k); if (a) sureEkle(a);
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
    if (set) yayin(set, { t: 's', id: o.id, ad: o.ad, m: metin, rz: rozet(o.k) });
    sohbetKaydet(o, metin);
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
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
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
async function api(req, res, yol, ip, sorgu) {
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  if (req.method === 'GET' && yol === '/api/surum') return cevap(res, 200, { min: ayar.min_surum || null, paket: 'com.uekdesigner.sehrinefsanesi' });
  if (req.method === 'GET' && yol === '/api/liderlik') {
    if (cokDeneme(ip)) return cevap(res, 429, { hata: 'Çok sık istek, biraz bekle' });
    return cevap(res, 200, await liderlik(sorgu.get('tur'), sorgu.get('ad')));
  }
  if (req.method !== 'POST') return cevap(res, 405, { hata: 'POST kullan' });
  if (yol !== '/api/giris' && yol !== '/api/kaydet') return cevap(res, 404, { hata: 'Bulunamadı' });
  const metin = await govdeOku(req, KAYIT_SINIR * 2 + 4096);
  if (metin === null) return cevap(res, 413, { hata: 'Kayıt çok büyük' });
  let m; try { m = JSON.parse(metin); } catch (e) { return cevap(res, 400, { hata: 'Bozuk istek' }); }
  if (!m || typeof m !== 'object') return cevap(res, 400, { hata: 'Bozuk istek' });
  // eski sürüm: 6.6 bu cevabı "giriş reddedildi" olarak görür ve mesajı gösterir; 6.7+ güncelleme ekranını açar
  if (surumEski(m.v)) return cevap(res, m.v ? 426 : 403, { hata: GUNCELLE_MSG, guncelle: 1 });
  const g = await girisFn(m.ad, m.key, ip);
  if (g.hata) return cevap(res, /yanıt vermiyor|Çok fazla|bekle/.test(g.hata) ? 503 : 403, { hata: g.hata });
  etkinlik(g.k, g.ad, 'oyun', m.v);
  if (g.yeni && !db) bellekGiris.set(g.k, { ad: g.ad, olustu: Date.now() });
  if (yol === '/api/giris') {
    console.log(g.ad + (g.yeni ? ' hesap açtı' : ' giriş yaptı'));
    return cevap(res, 200, { ok: true, ad: g.ad, rz: rozet(g.k), kayit: await kayitAl(g.k) });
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

// ---------- Liderlik tablosu (bulut kayıtlarından, 60 sn önbellekli) ----------
const LIDER_BELLEK = { para: 'money', kazanc: 'earn', yol: 'dist', hiz: 'max' };
const liderOnbellek = new Map();
const sayiMi = "~ '^[0-9]+([.][0-9]+)?$'";
async function liderlik(tur, ad) {
  tur = Object.prototype.hasOwnProperty.call(LIDER_BELLEK, tur) ? tur : 'para';
  const k = AD_KURALI.test(String(ad || '').trim()) ? String(ad).trim().toLocaleLowerCase('tr-TR') : '';
  let c = liderOnbellek.get(tur);
  if (!c || Date.now() - c.t > 60000) {
    let l;
    if (db) {
      await hazir();
      const r = await db.query(`SELECT h.k, h.ad, x.v FROM se_kayit k JOIN se_hesap h ON h.k = k.k
         CROSS JOIN LATERAL (SELECT CASE WHEN (k.veri::jsonb->>'${LIDER_BELLEK[tur]}') ${sayiMi}
           THEN (k.veri::jsonb->>'${LIDER_BELLEK[tur]}')::numeric ELSE 0 END AS v) AS x
         WHERE x.v > 0 ORDER BY x.v DESC, h.k LIMIT 120`);
      l = r.rows.map(x => ({ k: x.k, ad: x.ad, v: sayiAl(x.v) }));
    } else {
      l = [];
      for (const [kk, v] of bellekKayit) { try { const o = JSON.parse(v.veri); const d = sayiAl(o[LIDER_BELLEK[tur]]); if (d > 0 && hesaplar[kk]) l.push({ k: kk, ad: hesaplar[kk].ad, v: d }); } catch (e) {} }
      l.sort((a, b) => b.v - a.v || a.k.localeCompare(b.k));
    }
    l = l.filter(x => !yasakli.has(x.k));
    c = { t: Date.now(), l }; liderOnbellek.set(tur, c);
  }
  const liste = c.l.slice(0, 50).map((x, i) => ({ s: i + 1, ad: x.ad, v: Math.round(x.v * 10) / 10, rz: rozet(x.k), ben: !!k && x.k === k || undefined }));
  let ben = null;
  if (k) {
    const i = c.l.findIndex(x => x.k === k);
    if (i >= 0) ben = { s: i + 1, v: Math.round(c.l[i].v * 10) / 10 };
    else if (db && !yasakli.has(k)) {
      const r = await db.query(`SELECT x.v FROM se_kayit k CROSS JOIN LATERAL (SELECT CASE WHEN (k.veri::jsonb->>'${LIDER_BELLEK[tur]}') ${sayiMi}
         THEN (k.veri::jsonb->>'${LIDER_BELLEK[tur]}')::numeric ELSE 0 END AS v) AS x WHERE k.k = $1`, [k]);
      if (r.rows[0] && sayiAl(r.rows[0].v) > 0) {
        const v = sayiAl(r.rows[0].v);
        const n = await db.query(`SELECT count(*) AS n FROM se_kayit k WHERE (k.veri::jsonb->>'${LIDER_BELLEK[tur]}') ${sayiMi}
           AND (k.veri::jsonb->>'${LIDER_BELLEK[tur]}')::numeric > $1`, [v]);
        ben = { s: sayiAl(n.rows[0].n) + 1, v: Math.round(v * 10) / 10 };
      }
    }
  }
  return { tur, liste, ben, guncel: c.t };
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
    yasaklar: [...yasakli.values()].sort((a, b) => b.tarih - a.tarih),
    ayar: { min_surum: ayar.min_surum || '', kurucu: ayar.kurucu || '', kurucu_ad: ayar.kurucu_ad || ayar.kurucu || '' },
    surumler: (() => { const s = {}; for (const a of aktif.values()) if (simdi - a.t < 86400000) { const v = a.v || 'eski (6.6 ve öncesi)'; s[v] = (s[v] || 0) + 1; } return s; })()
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
  if (yol === '/api/yonetim/ayar') {
    if (m.min_surum !== undefined) {
      const v = String(m.min_surum || '').trim();
      if (v && !SURUM_RE.test(v)) return yanit(400, { hata: 'Sürüm 6.7 gibi yazılmalı' });
      await ayarYaz('min_surum', v);
      let n = 0;
      if (v) for (const p of oyuncuBul(p => surumEski(p.v))) { p.gonder(JSON.stringify({ t: 'hata', msg: GUNCELLE_MSG, guncelle: 1 })); ayril(p); p.kapat(); n++; }
      console.log('Yönetim: en düşük sürüm ' + (v || 'kapalı') + (n ? ' (' + n + ' eski oyuncu çıkarıldı)' : ''));
    }
    if (m.kurucu !== undefined) {
      const ad = String(m.kurucu || '').trim();
      if (ad && !AD_KURALI.test(ad)) return yanit(400, { hata: 'Geçersiz oyuncu adı' });
      await ayarYaz('kurucu', ad.toLocaleLowerCase('tr-TR')); await ayarYaz('kurucu_ad', ad);
      liderOnbellek.clear();
      console.log('Yönetim: KURUCU ' + (ad || 'kaldırıldı'));
    }
    return yanit(200, { ok: true, ayar: { min_surum: ayar.min_surum || '', kurucu: ayar.kurucu || '', kurucu_ad: ayar.kurucu_ad || ayar.kurucu || '' } });
  }
  if (yol === '/api/yonetim/oyuncular') return yanit(200, await oyuncuListe(m));
  if (yol === '/api/yonetim/oyuncu') { const r = await oyuncuDetay(m); return yanit(r.hata ? 404 : 200, r); }
  if (yol === '/api/yonetim/sohbet') return yanit(200, await sohbetListe(m));
  if (yol === '/api/yonetim/sil') {                 // hesap silme isteği (gizlilik sayfasındaki 30 gün sözü için)
    const k = String(m.ad || '').trim().toLocaleLowerCase('tr-TR');
    if (!AD_KURALI.test(k)) return yanit(400, { hata: 'Geçersiz oyuncu adı' });
    for (const p of oyuncuBul(p => p.k === k)) disariAt(p, 'Hesabın silindi');
    let n = 0;
    if (db) {
      await hazir(); await sohbetYaz();
      await db.query('DELETE FROM se_sohbet WHERE k = $1', [k]);
      await db.query('DELETE FROM se_yasak WHERE k = $1', [k]);
      n = (await db.query('DELETE FROM se_hesap WHERE k = $1 RETURNING k', [k])).rowCount;   // bulut kaydı da birlikte silinir
    } else {
      if (hesaplar[k]) { delete hesaplar[k]; kaydet(); n = 1; }
      bellekKayit.delete(k); bellekGiris.delete(k); bellekSure.delete(k);
      for (let i = bellekSohbet.length - 1; i >= 0; i--) if (bellekSohbet[i].k === k) bellekSohbet.splice(i, 1);
    }
    for (let i = sohbetKuyruk.length - 1; i >= 0; i--) if (sohbetKuyruk[i].k === k) sohbetKuyruk.splice(i, 1);
    aktif.delete(k); dogrulanmis.delete(k); yasakli.delete(k); sonKayit.delete(k);
    console.log('Yönetim: ' + k + ' hesabı silindi');
    return yanit(n ? 200 : 404, n ? { ok: true } : { hata: 'Bu adla kayıtlı oyuncu yok' });
  }
  return yanit(404, { hata: 'Bulunamadı' });
}
const KAYIT_ALANLARI = `
  CASE WHEN (j->>'money') ~ '^-?[0-9]+([.][0-9]+)?$' THEN (j->>'money')::numeric ELSE 0 END AS para,
  CASE WHEN jsonb_typeof(j->'owned') = 'array' THEN jsonb_array_length(j->'owned') ELSE 0 END AS arac,
  CASE WHEN jsonb_typeof(j->'ev') = 'object' THEN (SELECT count(*) FROM jsonb_object_keys(j->'ev')) ELSE 0 END AS ev,
  CASE WHEN (j->>'earn') ~ '^-?[0-9]+([.][0-9]+)?$' THEN (j->>'earn')::numeric ELSE 0 END AS kazanc`;
const SIRALAR = { son: 'GREATEST(h.son_giris, k.guncel) DESC NULLS LAST', para: 'x.para DESC', kazanc: 'x.kazanc DESC', sure: 'h.sure DESC',
                  arac: 'x.arac DESC', yeni: 'h.olustu DESC', ad: 'h.k ASC' };
const zaman = v => v ? new Date(v).getTime() : 0;
const sonGorulme = (k, ...t) => Math.max(0, (aktif.get(k) || {}).t || 0, ...t.map(zaman));
function onlineHarita() { const m = new Map(); for (const [no, set] of odalar) for (const p of set) m.set(p.k, no); return m; }
function kayitOzet(veri) {
  let o = null; try { o = veri ? JSON.parse(veri) : null; } catch (e) {}
  o = o && typeof o === 'object' ? o : {};
  return { para: sayiAl(o.money), arac: Array.isArray(o.owned) ? o.owned.length : 0,
           ev: o.ev && typeof o.ev === 'object' ? Object.keys(o.ev).length : 0, kazanc: sayiAl(o.earn) };
}
async function oyuncuListe(m) {
  const ara = String(m.ara || '').trim().toLocaleLowerCase('tr-TR').slice(0, 16);
  const sira = Object.prototype.hasOwnProperty.call(SIRALAR, m.sirala) ? m.sirala : 'son';
  const ADET = 50, sayfa = Math.max(0, Math.min(10000, Number(m.sayfa) | 0));
  const online = onlineHarita();
  let satirlar, toplam;
  if (db) {
    await hazir();
    const [r, c] = await Promise.all([
      db.query(`SELECT h.k, h.ad, h.olustu, h.son_giris, h.sure, k.guncel, x.para, x.arac, x.ev, x.kazanc
         FROM se_hesap h LEFT JOIN se_kayit k ON k.k = h.k
         CROSS JOIN LATERAL (SELECT ${KAYIT_ALANLARI} FROM (SELECT k.veri::jsonb AS j) AS s) AS x
         WHERE position($1::text in h.k) > 0 ORDER BY ${SIRALAR[sira]}, h.k LIMIT ${ADET} OFFSET $2`, [ara, sayfa * ADET]),
      db.query('SELECT count(*) AS n FROM se_hesap WHERE position($1::text in k) > 0', [ara])
    ]);
    toplam = sayiAl(c.rows[0] && c.rows[0].n);
    satirlar = r.rows.map(x => ({ k: x.k, ad: x.ad, olustu: zaman(x.olustu), son: sonGorulme(x.k, x.son_giris, x.guncel), sure: sayiAl(x.sure) + bekleyenSure(x.k),
      guncel: zaman(x.guncel), para: sayiAl(x.para), arac: sayiAl(x.arac), ev: sayiAl(x.ev), kazanc: sayiAl(x.kazanc) }));
  } else {
    const l = Object.keys(hesaplar).filter(k => k.includes(ara)).map(k => {
      const v = bellekKayit.get(k), g = bellekGiris.get(k) || {}, a = aktif.get(k);
      return Object.assign({ k, ad: hesaplar[k].ad, olustu: g.olustu || 0, son: a ? a.t : 0, sure: (bellekSure.get(k) || 0) + bekleyenSure(k),
        guncel: v ? v.guncel : 0 }, kayitOzet(v && v.veri));
    });
    const al = { son: 'son', para: 'para', kazanc: 'kazanc', sure: 'sure', arac: 'arac', yeni: 'olustu' }[sira];
    l.sort((a, b) => al ? (b[al] - a[al]) || a.k.localeCompare(b.k) : a.k.localeCompare(b.k, 'tr'));
    toplam = l.length; satirlar = l.slice(sayfa * ADET, sayfa * ADET + ADET);
  }
  for (const x of satirlar) { x.oda = online.get(x.k) || 0; x.yasak = yasakli.has(x.k); delete x.k; }
  return { toplam, sayfa, adet: ADET, sirala: sira, oyuncular: satirlar };
}
async function oyuncuDetay(m) {
  const k = String(m.ad || '').trim().toLocaleLowerCase('tr-TR');
  if (!AD_KURALI.test(k)) return { hata: 'Geçersiz oyuncu adı' };
  let h;
  if (db) {
    await hazir(); await sohbetYaz();
    const [r, s] = await Promise.all([
      db.query(`SELECT h.ad, h.olustu, h.son_giris, h.sure, k.veri, k.surum, k.guncel FROM se_hesap h
         LEFT JOIN se_kayit k ON k.k = h.k WHERE h.k = $1`, [k]),
      db.query('SELECT tarih, oda, metin FROM se_sohbet WHERE k = $1 ORDER BY id DESC LIMIT 60', [k])
    ]);
    if (!r.rows[0]) return { hata: 'Bu adla kayıtlı oyuncu yok' };
    const x = r.rows[0];
    h = { ad: x.ad, olustu: zaman(x.olustu), son: sonGorulme(k, x.son_giris, x.guncel), sure: sayiAl(x.sure) + bekleyenSure(k), veri: x.veri,
          surum: sayiAl(x.surum), guncel: zaman(x.guncel), sohbet: s.rows.map(y => ({ tarih: zaman(y.tarih), oda: y.oda, metin: y.metin })) };
  } else {
    if (!hesaplar[k]) return { hata: 'Bu adla kayıtlı oyuncu yok' };
    const v = bellekKayit.get(k), a = aktif.get(k);
    h = { ad: hesaplar[k].ad, olustu: (bellekGiris.get(k) || {}).olustu || 0, son: a ? a.t : 0, sure: (bellekSure.get(k) || 0) + bekleyenSure(k),
          veri: v ? v.veri : null, surum: v ? v.surum : 0, guncel: v ? v.guncel : 0,
          sohbet: bellekSohbet.filter(y => y.k === k).slice(-60).reverse().map(y => ({ tarih: y.tarih, oda: y.oda, metin: y.metin })) };
  }
  let kayit = null; try { kayit = h.veri ? JSON.parse(h.veri) : null; } catch (e) {}
  if (kayit && Array.isArray(kayit.iapT)) kayit.iapT = kayit.iapT.length;     // satın alma kodları yerine sayısı
  delete h.veri; h.kayit = kayit;
  const p = oyuncuBul(o => o.k === k)[0], a = aktif.get(k);
  h.online = p ? { id: p.id, oda: p.oda, arac: p.g.car, hiz: p.d ? Math.round(Math.abs(p.d[6]) * 3.6) : 0, yaya: !!(p.d && p.d[7]),
                   sure: Math.round((Date.now() - (p.giris || Date.now())) / 1000) } : null;
  h.gorulme = a ? { once: Math.round((Date.now() - a.t) / 1000), yer: a.yer } : null;
  h.yasak = yasakli.get(k) || null;
  h.kurucu = !!ayar.kurucu && ayar.kurucu === k;
  h.oyunSurum = a && a.v ? a.v : '';
  return h;
}
async function sohbetListe(m) {
  const oda = Math.max(0, Math.min(100000, Number(m.oda) | 0));
  const sade = t => String(t).toLocaleLowerCase('tr-TR').replace(/ı/g, 'i');   // Türkçe büyük/küçük harf farkını yok say
  const ara = sade(String(m.ara || '').trim().slice(0, 40));
  let l;
  if (db) {
    await hazir(); await sohbetYaz();
    const r = await db.query(`SELECT id, tarih, oda, ad, metin FROM se_sohbet
       WHERE ($1::integer = 0 OR oda = $1::integer) AND ($2::text = '' OR position($2::text in translate(lower(ad || ' ' || metin), 'ıİI', 'iii')) > 0)
       ORDER BY id DESC LIMIT 200`, [oda, ara]);
    l = r.rows.map(x => ({ id: sayiAl(x.id), tarih: zaman(x.tarih), oda: x.oda, ad: x.ad, metin: x.metin }));
  } else {
    l = bellekSohbet.filter(x => (!oda || x.oda === oda) && (!ara || sade(x.ad + ' ' + x.metin).includes(ara)))
      .slice(-200).reverse().map(x => ({ id: x.id, tarih: x.tarih, oda: x.oda, ad: x.ad, metin: x.metin }));
  }
  const odaSay = [...odalar].sort((a, b) => a[0] - b[0]).map(([no, set]) => ({ oda: no, n: set.size }));
  return { mesajlar: l, odalar: odaSay, gun: SOHBET_GUN };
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
    return api(req, res, yol, ip, new URLSearchParams(req.url.split('?')[1] || '')).catch(e => {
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
