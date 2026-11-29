// Deneme botları: odayı doldurup 2. odanın açıldığını görmek için.
//   node botlar.js 19            -> bilgisayardaki sunucuya 19 bot
//   node botlar.js 5 wss://adin.onrender.com
// Node 22 veya üstü gerekir (hazır WebSocket).
const crypto = require('crypto');
if (typeof WebSocket === 'undefined') { console.log('Node 22 veya üstü gerekli.'); process.exit(1); }
// Oyundaki başlangıç yolunun eğrisi (botlar yolda kalsın diye)
const hs = (a, b) => { const x = Math.sin(a * 127.1 + b * 311.7) * 43758.5453; return x - Math.floor(x); };
const yolZ = t => {
  const u = ((t / 160) % 1 + 1) % 1, k = Math.max(0, Math.min(1, (Math.min(u, 1 - u) - 0.2) / 0.18)), e = k * k * (3 - 2 * k);
  const A = hs(0, 2) * 22, f = 0.007 + hs(0, 3) * 0.007, f4 = hs(0, 4) * 6.28;
  return (hs(0, 1) - 0.5) * 24 + e * (A * Math.sin(t * f + f4) + A * 0.4 * Math.sin(t * f * 2.7 + f4 * 2));
};
const adet = Math.max(1, Math.min(60, +process.argv[2] || 5));
const adres = (process.argv[3] || 'ws://localhost:3000').replace(/\/+$/, '') + '/ws';
const key = crypto.createHash('sha256').update('bot-sifresi').digest('hex');
for (let i = 1; i <= adet; i++) setTimeout(() => {
  const ws = new WebSocket(adres);
  let t = Math.random() * 20, zaman = null;
  ws.onopen = () => ws.send(JSON.stringify({ t: 'giris', ad: 'Bot ' + i, key, g: { car: i % 8, col: (Math.random() * 0xffffff) | 0, plt: 'BOT ' + i } }));
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.t === 'hata') return console.log('Bot ' + i + ': ' + m.msg);
    if (m.t !== 'hosgeldin') return;
    console.log('Bot ' + i + ' -> Oda ' + m.oda);
    zaman = setInterval(() => {                 // başlangıç yolunda ileri geri sür
      t += 0.1;
      const x = Math.sin(t * 0.25 + i) * 60 + 20, hiz = Math.cos(t * 0.25 + i) * 15;
      const z = yolZ(x) + (hiz > 0 ? 3.5 : -3.5);
      ws.send(JSON.stringify({ t: 'd', d: [x, -999, z, 0, hiz > 0 ? Math.PI / 2 : -Math.PI / 2, 0, Math.abs(hiz), 0] }));
    }, 100);
  };
  ws.onclose = () => clearInterval(zaman);
  ws.onerror = () => console.log('Bot ' + i + ': sunucuya bağlanamadı');
}, i * 120);
