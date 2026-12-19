/* Ev Defteri: telefonlara bildirim gönderen betik.
   GitHub Actions her ~10 dakikada bir çalıştırır (Blaze planı / kart gerekmez).
   Gizli bilgiler yalnızca ortam değişkenlerinden gelir (GitHub Secrets):
     FIREBASE_SA   : Firebase servis hesabı anahtarı (JSON metni)
     VAPID_PRIVATE : bildirim imza anahtarı (gizli)
*/
const admin = require('firebase-admin');
const webpush = require('web-push');

const VAPID_PUBLIC = 'BPJK_mA_iqc54zYj0366b6IMNUXHz4GAj8WeVmLSxjLHZhi-sTLWwSZK0VtxKCOJnI9S66zdLvYWd1Zab9IuB_U';
const PROJE = 'ev-defteri-7582b';
const SAAT_DILIMI = 'Europe/Istanbul';

if (!process.env.FIREBASE_SA || !process.env.VAPID_PRIVATE) { console.error('FIREBASE_SA ve VAPID_PRIVATE gizli değişkenleri eksik.'); process.exit(1); }
const sa = JSON.parse(process.env.FIREBASE_SA);
if (sa.project_id !== PROJE) { console.error('Servis hesabı başka bir projeye ait: ' + sa.project_id); process.exit(1); }
admin.initializeApp({credential: admin.credential.cert(sa), projectId: PROJE});
const db = admin.firestore();
webpush.setVapidDetails('https://ev-defteri-7582b.web.app', VAPID_PUBLIC, process.env.VAPID_PRIVATE);

const tl = n => (+n || 0).toLocaleString('tr-TR', {style: 'currency', currency: 'TRY'});
const kirp = (s, n = 60) => { s = String(s || '').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const esin = kim => c => c.esin !== false && (c.kisi || '') !== (kim || '');
const hatirlatmaAcik = c => c.hatirlatma !== false;
let gonderilen = 0;

/* Hanedeki cihazlara gönder. secici(cihaz) true dönenlere gider. Süresi dolan abonelikler silinir. */
async function gonder(cihazlar, mesaj, secici) {
  await Promise.all(cihazlar.filter(d => d.get('abonelik') && secici(d.data())).map(d => tekGonder(d, mesaj)));
}
async function tekGonder(d, mesaj, TTL = 6 * 3600) {
  try { await webpush.sendNotification(d.get('abonelik'), JSON.stringify(mesaj), {TTL, urgency: 'normal'}); gonderilen++; }
  catch (e) {
    if (e.statusCode === 404 || e.statusCode === 410) await d.ref.delete();
    else console.warn('gönderilemedi', e.statusCode || '', e.body || e.message);
  }
}

function yeniKayitMesaji(k) {
  const kim = k.ekleyen || 'Eşin';
  switch (k.tur) {
    case 'market':
      if (k.durum === 'alindi') return null;
      return {baslik: '🛒 Market listesi', govde: `${kim} ekledi: ${kirp(k.ad)}${k.miktar ? ' (' + k.miktar + ')' : ''}`, etiket: 'market', url: './#/market'};
    case 'harcama':
      return {baslik: '🧾 Yeni fiş', govde: `${kim}: ${kirp(k.magaza || 'Alışveriş')} · ${tl(k.toplam)}${k.taksit > 1 ? ' · ' + k.taksit + ' taksit' : ''}`, url: './#/harcamalar'};
    case 'ekstra':
      return {baslik: '💸 Yeni gider', govde: `${kim}: ${kirp(k.ad)} · ${tl(k.tutar)}${k.taksit > 1 ? ' · ' + k.taksit + ' taksit' : ''}`, url: './#/giderler'};
    case 'sabit':
      return {baslik: '📌 Sabit gider eklendi', govde: `${kim}: ${kirp(k.ad)} · aylık ${tl(k.tutar)}`, url: './#/giderler'};
    case 'gelir':
      return {baslik: '💰 Gelir eklendi', govde: `${kim}: ${kirp(k.ad || k.kisi || 'Gelir')} · ${tl(k.tutar)}`, url: './#/gelirler'};
    case 'yapilacak':
      return {baslik: '✅ Yapılacaklar', govde: `${kim} ekledi: ${kirp(k.ad)}`, etiket: 'yapilacak', url: './#/yapilacaklar'};
    default:
      return null;
  }
}

function istanbulTarih(gunEkle = 0) {
  const p = new Intl.DateTimeFormat('en-CA', {timeZone: SAAT_DILIMI, year: 'numeric', month: '2-digit', day: '2-digit'}).format(new Date());
  const d = new Date(p + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + gunEkle);
  const sonGun = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  return {gun: d.getUTCDate(), sonGun, str: d.toISOString().slice(0, 10)};
}
const istanbulSaat = () => +new Intl.DateTimeFormat('en-GB', {timeZone: SAAT_DILIMI, hour: '2-digit', hourCycle: 'h23'}).format(new Date());
const odemeGunu = (g, sonGun) => { const n = parseInt(String(g || '').replace(/\D/g, ''), 10); return n >= 1 && n <= 31 ? Math.min(n, sonGun) : 0; };

const NOT_SUSKUN = 2 * 60e3;     // son çizgiden bu kadar sonra "yazıp bıraktı" sayılır
const NOT_ARALIK = 30 * 60e3;    // aynı nota en çok yarım saatte bir bildirim
const EN_ESKI = 2 * 3600e3;      // GitHub gecikirse bile 2 saatten eski olaylar bildirilmez

async function haneIsle(hane, simdi) {
  const haneRef = db.collection('haneler').doc(hane);
  const cihazSnap = await haneRef.collection('cihazlar').get();
  const cihazlar = cihazSnap.docs;
  if (!cihazlar.some(d => d.get('abonelik'))) return; // bildirim açan cihaz yok

  const durumRef = db.collection('bildirimDurum').doc(hane);
  const durum = (await durumRef.get()).data() || {};
  const son = durum.son || simdi;               // ilk çalışmada geçmişi bildirme
  const sinir = Math.max(son, simdi - EN_ESKI);
  const yeniDurum = {son: simdi};

  // Ayarlar › Deneme gönder
  for (const d of cihazlar) {
    const c = d.data();
    if (c.abonelik && c.deneme && c.deneme !== c.denemeYapildi) {
      await d.ref.update({denemeYapildi: c.deneme});
      if (simdi - c.deneme < EN_ESKI) await tekGonder(d, {baslik: '🔔 Ev Defteri', govde: 'Bildirimler çalışıyor 👍', url: './#/ayarlar'}, 600);
    }
  }

  const kayitlar = (await haneRef.collection('kayitlar').get()).docs;
  for (const d of kayitlar) {
    const k = d.data();
    // 1) Eşin yeni eklediği kayıt
    if (k.zaman > sinir && k.zaman <= simdi) {
      const m = yeniKayitMesaji(k);
      if (m) await gonder(cihazlar, m, esin(k.ekleyen));
    }
    // Yapılacak tamamlandı
    if (k.tur === 'yapilacak' && k.yapildi && k.yapildiZaman > sinir && k.yapildiZaman <= simdi) {
      const kim = k.yapan || 'Eşin';
      await gonder(cihazlar, {baslik: '✅ İş tamamlandı', govde: `${kim}: ${kirp(k.ad)}`, etiket: 'yapilacak', url: './#/yapilacaklar'}, esin(kim));
    }
    // Yapılacak hatırlatması
    if (k.tur === 'yapilacak' && k.hatirlat && !k.hatirlatildi && !k.yapildi && k.hatirlat <= simdi) {
      await d.ref.update({hatirlatildi: true});
      if (simdi - k.hatirlat < 24 * 3600e3) await gonder(cihazlar, {baslik: '⏰ Hatırlatma', govde: kirp(k.ad, 120), url: './#/yapilacaklar'}, hatirlatmaAcik);
    }
    // Not: yazıp 2 dk bıraktıktan sonra, en çok yarım saatte bir
    if (k.tur === 'not' && k.cizim) {
      const t = k.guncel || k.zaman || 0, sb = k.bildirildi || 0, sahip = k.sahip || k.ekleyen || '';
      if (sahip && t > sb && simdi - t >= NOT_SUSKUN && simdi - sb >= NOT_ARALIK) {
        await d.ref.update({bildirildi: simdi});
        if (simdi - t < EN_ESKI) await gonder(cihazlar, {baslik: '📝 Yeni not', govde: `${sahip} notuna yeni bir şey yazdı`, etiket: 'not-' + sahip, url: './#/notlar?k=' + encodeURIComponent(sahip)}, esin(sahip));
      }
    }
  }

  // Sabit gider ödeme günü: her gün saat 09'dan sonraki ilk çalışmada bir kez
  const bugun = istanbulTarih(0);
  if (istanbulSaat() >= 9 && durum.odemeGun !== bugun.str) {
    yeniDurum.odemeGun = bugun.str;
    const yarin = istanbulTarih(1);
    const S = kayitlar.map(d => d.data()).filter(k => k.tur === 'sabit');
    const bg = S.filter(s => odemeGunu(s.gun, bugun.sonGun) === bugun.gun), yr = S.filter(s => odemeGunu(s.gun, yarin.sonGun) === yarin.gun);
    const satir = L => L.map(s => `${kirp(s.ad, 30)} ${tl(s.tutar)}`).join(', ');
    if (bg.length) await gonder(cihazlar, {baslik: '📅 Bugün ödeme günü', govde: satir(bg), etiket: 'odeme', url: './#/giderler'}, hatirlatmaAcik);
    if (yr.length) await gonder(cihazlar, {baslik: '📅 Yarın ödeme günü', govde: satir(yr), etiket: 'odeme-yarin', url: './#/giderler'}, hatirlatmaAcik);
  }

  await durumRef.set(yeniDurum, {merge: true});
}

(async () => {
  const simdi = Date.now();
  const refs = await db.collection('haneler').listDocuments();
  for (const r of refs) {
    try { await haneIsle(r.id, simdi); } catch (e) { console.error('hane hatası', e.message); }
  }
  console.log(`Bitti: ${refs.length} hane tarandı, ${gonderilen} bildirim gönderildi.`);
})().catch(e => { console.error(e); process.exit(1); });
