// =====================================================================
// SERVICE WORKER: el "porter" que permet fer servir el mapa sense connexió
// ---------------------------------------------------------------------
// El navegador li passa totes les peticions de la pàgina i ell decideix si
// les respon amb el que té guardat al mòbil o les deixa anar a la xarxa.
//
// Aquest fitxer NO el carrega la pàgina directament: en fer "npm run build",
// vite.config.js hi posa la llista de fitxers de l'app i una versió, i el
// desa com a dist/sw.js.
//
// Magatzems (Cache Storage del navegador):
//   - mapa-app-<versió>: la pàgina, el codi i les icones. Es renova a cada
//     versió nova (quan el navegador veu que sw.js ha canviat).
//   - mapa-dades: traçats de rutes (dades/...) que ja has obert o baixat.
//   - mapa-lletres: les lletres de les etiquetes (OpenFreeMap).
//   - mapa-zones: les zones baixades (relleu, fons i trossos de senders.pmtiles).
//     L'omple foraLinia.js; aquí només s'hi llegeix (i s'esborra si cal).
// =====================================================================

const VERSIO = "2026-12-20T16:51:22.179Z";
const FITXERS_APP = ["assets/index-CC6ckaBy.js","assets/index-J6mFwwoO.css","assets/maplibre-gl-worker-Boc9pDRP.mjs"]; // camins relatius a la carpeta de l'app

const CAU_APP = `mapa-app-${VERSIO}`;
const CAU_DADES = 'mapa-dades';
const CAU_LLETRES = 'mapa-lletres';
const CAU_ZONES = 'mapa-zones';

// Carpeta de l'app: "/" a l'ordinador, "/mapa-excursionista/" a GitHub Pages.
const BASE = new URL('./', self.location).pathname;
const PAGINA = BASE; // la pàgina principal (index.html)
const INICIALS = ['', 'manifest.webmanifest', 'icones/icona-192.png', 'icones/icona-512.png', 'dades/rutes.json'];

// Fons d'OpenFreeMap. L'adreça de cada tessel·la porta la versió de les
// dades (canvia cada setmana): la guardem sense, perquè les zones baixades
// es continuïn trobant quan surti una versió nova.
const OFM = 'tiles.openfreemap.org';
function clauFons(url) {
  const m = /^\/planet\/[^/]+\/(\d+\/\d+\/\d+\.pbf)$/.exec(url.pathname);
  return m ? `https://${OFM}/planet/_/${m[1]}` : null;
}

// Per provar-ho des de l'ordinador: fa com si no hi hagués xarxa.
// (A la consola: navigator.serviceWorker.controller.postMessage('prova-sense-xarxa'))
let provaSenseXarxa = false;

// --- Instal·lació: guarda l'app ----------------------------------------------
self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cau = await caches.open(CAU_APP);
    await cau.addAll([...INICIALS, ...FITXERS_APP].map((f) => BASE + f));
    // rutes.json també va a "dades", que és d'on es llegeix.
    const index = await cau.match(`${BASE}dades/rutes.json`);
    if (index) await (await caches.open(CAU_DADES)).put(`${BASE}dades/rutes.json`, index);
    await self.skipWaiting(); // la versió nova entra en servei de seguida
  })());
});

// --- Activació: esborra les versions velles de l'app ----------------------------
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const nom of await caches.keys()) {
      if (nom.startsWith('mapa-app-') && nom !== CAU_APP) await caches.delete(nom);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('message', (e) => {
  if (e.data === 'prova-sense-xarxa') provaSenseXarxa = true;
  if (e.data === 'prova-amb-xarxa') provaSenseXarxa = false;
});

// --- Repartidor de peticions -------------------------------------------------
self.addEventListener('fetch', (e) => {
  const peticio = e.request;
  if (peticio.method !== 'GET') return;
  const url = new URL(peticio.url);

  if (url.origin === self.location.origin) {
    if (!url.pathname.startsWith(BASE)) return;
    const cami = url.pathname.slice(BASE.length);
    if (cami.endsWith('.pmtiles')) e.respondWith(trossPmtiles(peticio, url));
    // La pàgina SEMPRE surt de la còpia guardada, que va lligada al codi
    // guardat de la mateixa versió. Així s'obre igual a casa, amb dades
    // mòbils, sense cobertura o en una wifi amb pàgina d'accés.
    else if (peticio.mode === 'navigate') e.respondWith(pagina(peticio));
    else if (cami.startsWith('dades/')) e.respondWith(primerXarxa(peticio, CAU_DADES, 'json'));
    else e.respondWith(primerCau(peticio, CAU_APP));
    return;
  }
  if (url.hostname === 'tiles.mapterhorn.com') {
    e.respondWith(primerZones(peticio, peticio.url));
    return;
  }
  if (url.hostname === OFM) {
    if (url.pathname === '/planet') e.respondWith(primerXarxa(peticio, CAU_ZONES, 'json'));
    else if (url.pathname.startsWith('/planet/')) e.respondWith(primerZones(peticio, clauFons(url) ?? peticio.url));
    else if (url.pathname.startsWith('/fonts/')) e.respondWith(primerCau(peticio, CAU_LLETRES, true));
  }
  // La resta (Nominatim, etc.) va directa a la xarxa.
});

// Petició a la xarxa amb temps màxim: si no hi ha bona cobertura, no volem
// esperar un minut.
function xarxa(peticio, ms = 8000) {
  if (provaSenseXarxa) return Promise.reject(new TypeError('Prova sense xarxa'));
  const temps = AbortSignal.timeout(ms);
  const senyal = AbortSignal.any ? AbortSignal.any([peticio.signal, temps]) : temps;
  return fetch(peticio, { signal: senyal });
}

const RESPOSTA_ERROR = () => new Response('Sense connexió', { status: 503, statusText: 'Sense connexio' });

// Una resposta només es desa si és bona de debò: no és un error, no és una
// redirecció (les wifis amb pàgina d'accés redirigeixen) i és del tipus esperat.
function esBona(resposta, tipus) {
  if (!resposta.ok || resposta.redirected || resposta.status === 206) return false;
  return !tipus || (resposta.headers.get('Content-Type') ?? '').includes(tipus);
}

async function pagina(peticio) {
  const desada = await (await caches.open(CAU_APP)).match(PAGINA);
  if (desada) return desada;
  try {
    return await xarxa(peticio, 8000);
  } catch {
    return RESPOSTA_ERROR();
  }
}

// Primer la xarxa (per tenir la versió més nova); si falla, el guardat.
async function primerXarxa(peticio, nomCau, tipus) {
  const cau = await caches.open(nomCau);
  try {
    const resposta = await xarxa(peticio, 3000);
    if (esBona(resposta, tipus)) {
      cau.put(peticio, resposta.clone());
      return resposta;
    }
    if (resposta.status === 404) return resposta; // de veritat no existeix
  } catch {
    // sense xarxa: provem el guardat
  }
  return (await cau.match(peticio, { ignoreVary: true })) ?? RESPOSTA_ERROR();
}

// Primer el guardat (fitxers que no canvien mai); si no hi és, la xarxa.
async function primerCau(peticio, nomCau, desarNous = false) {
  const cau = await caches.open(nomCau);
  const desat = await cau.match(peticio, { ignoreVary: true });
  if (desat) return desat;
  try {
    const resposta = await xarxa(peticio);
    if (desarNous && esBona(resposta)) cau.put(peticio, resposta.clone());
    return resposta;
  } catch {
    return RESPOSTA_ERROR();
  }
}

// Relleu i fons: si és d'una zona baixada, del mòbil; si no, de la xarxa.
async function primerZones(peticio, clau) {
  const desat = await (await caches.open(CAU_ZONES)).match(clau, { ignoreVary: true });
  if (desat) return desat;
  try {
    return await xarxa(peticio);
  } catch {
    return RESPOSTA_ERROR();
  }
}

// --- Trossos de senders.pmtiles ------------------------------------------------
// El mapa no demana el fitxer sencer, sinó trossos ("bytes=1000-1999").
// Els guardem amb una clau que inclou el tros: .../senders.pmtiles?rang=1000-1999
// (foraLinia.js fa servir exactament la mateixa clau quan els baixa.)
function clauTros(url, inici, final) {
  return `${url.origin}${url.pathname}?rang=${inici}-${final}`;
}

async function trossPmtiles(peticio, url) {
  const m = /^bytes=(\d+)-(\d+)$/.exec(peticio.headers.get('range') ?? '');
  if (!m) return xarxa(peticio).catch(RESPOSTA_ERROR);
  const [, inici, final] = m;
  const cau = await caches.open(CAU_ZONES);
  const desat = await cau.match(clauTros(url, inici, final));

  // El primer tros és la capçalera, que diu on és cada tessel·la dins el
  // fitxer. Si has tornat a generar el .pmtiles, la capçalera nova no
  // coincideix amb la guardada i els trossos guardats ja no serveixen.
  if (inici === '0' && desat) {
    try {
      const nova = await xarxa(peticio, 2500);
      if (nova.status === 206 && !nova.redirected) {
        const [bytesNous, bytesVells] = await Promise.all([nova.clone().arrayBuffer(), desat.clone().arrayBuffer()]);
        if (!mateixaCapcalera(bytesNous, bytesVells)) {
          await esborrarTrossos(cau, url);
          avisarPagina({ tipus: 'dades-canviades', fitxer: url.pathname });
          return nova;
        }
      }
    } catch {
      // Sense xarxa: fem servir la capçalera guardada.
    }
  }

  if (desat) {
    const cos = await desat.arrayBuffer();
    return new Response(cos, {
      status: 206,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Range': `bytes ${inici}-${Number(inici) + cos.byteLength - 1}/*`,
        'Content-Length': String(cos.byteLength),
      },
    });
  }
  return xarxa(peticio).catch(RESPOSTA_ERROR);
}

// Els primers 127 bytes de la capçalera contenen totes les posicions.
function mateixaCapcalera(a, b) {
  const x = new Uint8Array(a, 0, Math.min(127, a.byteLength));
  const y = new Uint8Array(b, 0, Math.min(127, b.byteLength));
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

async function esborrarTrossos(cau, url) {
  const prefix = `${url.origin}${url.pathname}?rang=`;
  for (const peticio of await cau.keys()) {
    if (peticio.url.startsWith(prefix)) await cau.delete(peticio);
  }
}

async function avisarPagina(missatge) {
  for (const client of await self.clients.matchAll()) client.postMessage(missatge);
}
