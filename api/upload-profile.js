// /api/upload-profile   (nur angemeldet, nach Zustimmung zur Vereinbarung)
//   GET  -> { profile: { text, picture, order, spotlight, wip }, images: [{ path, group }], collections: ["collection1", ...],
//            site: { dailyPick } (nur Admin) }
//           images = alle eigenen Bilder (Galerie, Zeitstrahl, B-Roll, eigenes Profilbild) fuer die Auswahl
//   POST { text, picture: null | { path } | { sha, receipt }, order: ["collection3", "collection1", ...],
//          spotlight: (weglassen = bleibt wie es ist) | null (entfernen) | { path, days: 3 | 7 | 14 } (neu anpinnen;
//                     path "wip" = das Werk mit Versionen),
//          wip: (weglassen = bleibt) | null (loeschen) | { title, text, versions: [{ src, date } | { sha, receipt, date }] },
//          site: { dailyPick: true | false } (nur Admin: Zufallsbild auf der Startseite an/aus),
//          partial: true (aus dem Hochladen-Menue: nur spotlight/wip aendern; Text, Profilbild, Reihenfolge bleiben) }
//        -> speichert profiles/<kuenstler>.json (+ neues Profilbild profiles/<kuenstler>-<id>.jpg,
//           Versionen profiles/<kuenstler>-v-<id>.jpg, settings.json)
//
// profiles/<kuenstler>.json liest die Kuenstlerseite:
//   text      = Profiltext oben auf der Seite
//   picture   = Profilbild ("/collection/2/collection1/main.jpg" oder "/profiles/2-1a2b3c4d.jpg")
//   order     = Reihenfolge "Empfohlen" der eigenen Kollektionen (Standard-Sortierung der Seite)
//   spotlight = angepinntes Werk oben auf der Seite: { path, days, until } (Kollektion, Zeitstrahl-Eintrag oder "wip").
//               Nach "until" verschwindet es von selbst und muss neu angepinnt werden.
//   wip       = Werk mit Versionen (Bild, an dem man gerade arbeitet): { title, text, versions: [{ src, date }] },
//               neueste Version zuerst. Eine neue Version verlaengert ein laufendes Spotlight darauf.
const {
  send, currentArtist, sameOrigin, overLimit, agreementOk, checkReceipt, cleanText, cleanLine, readRepoFile, repoPaths, commitFiles,
  isAdmin
} = require('./_upload');
const { readBody } = require('./_redis');

const IMG = '(?:jpe?g|png|webp)';

function ownImages(paths, artist) {
  const a = artist.replace(/[^0-9]/g, '');
  const rules = [
    [new RegExp(`^collection/${a}/(collection\\d+)/(?:main|\\d+)\\.${IMG}$`, 'i'), (m) => m[1]],
    [new RegExp(`^timeline/[^/]+_${a}\\.${IMG}$`, 'i'), () => 'timeline'],
    [new RegExp(`^timeline/[^/]+_${a}/b\\d+[_-][^/]+\\.${IMG}$`, 'i'), () => 'broll'],
    // Zeitstrahl-Eintrag als Ordner (mehrere Bilder): nur das Titelbild
    [new RegExp(`^timeline/[^/]+_${a}/main\\.${IMG}$`, 'i'), () => 'timeline'],
    [new RegExp(`^profiles/${a}-[0-9a-f]{8}\\.${IMG}$`, 'i'), () => 'profile']
  ];
  const out = [];
  for (const p of paths) {
    for (const [re, group] of rules) {
      const m = p.match(re);
      if (m) { out.push({ path: p, group: group(m) }); break; }
    }
  }
  const rank = (g) => (g === 'profile' ? 0 : g.startsWith('collection') ? 1 : g === 'timeline' ? 2 : 3);
  const num = (p) => parseInt((p.match(/collection(\d+)\/(?:main|(\d+))/) || [])[2] || '0', 10);
  return out.sort((x, y) => rank(x.group) - rank(y.group) || x.group.localeCompare(y.group, undefined, { numeric: true })
    || num(x.path) - num(y.path) || y.path.localeCompare(x.path));
}

const SPOTLIGHT_DAYS = [3, 7, 14];
const MAX_VERSIONS = 30;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const versionPath = (artist) => new RegExp(`^/profiles/${artist}-v-[0-9a-f]{8}\\.jpg$`);

// Werk mit Versionen aus der Profil-Datei (neueste zuerst)
function cleanWip(w, artist) {
  if (!w || typeof w !== 'object' || !Array.isArray(w.versions)) return null;
  const re = versionPath(artist);
  const versions = w.versions
    .filter((v) => v && typeof v.src === 'string' && re.test(v.src) && ISO_DAY.test(String(v.date || '')))
    .map((v) => ({ src: v.src, date: v.date }));
  if (!versions.length) return null;
  return { title: typeof w.title === 'string' ? w.title : '', text: typeof w.text === 'string' ? w.text : '', versions: sortVersions(versions) };
}
// neueste zuerst; gleicher Tag: Reihenfolge wie gegeben
function sortVersions(list) {
  return list.map((v, i) => ({ v, i })).sort((a, b) => b.v.date.localeCompare(a.v.date) || a.i - b.i).map((x) => x.v);
}

async function siteSettings() {
  try {
    const raw = await readRepoFile('settings.json');
    const s = raw ? JSON.parse(raw) : {};
    return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
  } catch (e) {
    return {};
  }
}

function cleanSpotlight(s) {
  if (!s || typeof s !== 'object' || typeof s.path !== 'string' || isNaN(Date.parse(s.until))) return null;
  return { path: s.path, days: SPOTLIGHT_DAYS.includes(Number(s.days)) ? Number(s.days) : null, until: new Date(Date.parse(s.until)).toISOString() };
}

async function currentProfile(artist) {
  const raw = await readRepoFile(`profiles/${artist}.json`);
  try {
    const p = raw ? JSON.parse(raw) : {};
    return {
      text: typeof p.text === 'string' ? p.text : '',
      picture: typeof p.picture === 'string' ? p.picture : '',
      order: Array.isArray(p.order) ? p.order : [],
      spotlight: cleanSpotlight(p.spotlight),
      wip: cleanWip(p.wip, artist)
    };
  } catch (e) {
    return { text: '', picture: '', order: [], spotlight: null, wip: null };
  }
}

module.exports = async function handler(req, res) {
  const artist = currentArtist(req);
  if (!artist) return send(res, 401, { error: 'Bitte anmelden' });
  try {
    if (!(await agreementOk(artist))) return send(res, 403, { error: 'Bitte zuerst die Vereinbarung annehmen', code: 'agreement' });
  } catch (e) {
    return send(res, 500, { error: 'Datenbankfehler' });
  }

  try {
    const [paths, profile] = await Promise.all([repoPaths(), currentProfile(artist)]);
    const images = ownImages(paths, artist);
    const collections = Array.from(new Set(images.map((i) => i.group).filter((g) => /^collection\d+$/.test(g))))
      .sort((x, y) => parseInt(x.slice(10), 10) - parseInt(y.slice(10), 10));

    const admin = isAdmin(artist);
    const site = admin ? await siteSettings() : null;
    if (req.method === 'GET') {
      const out = { profile, images, collections };
      if (admin) out.site = { dailyPick: site.dailyPick !== false };
      return send(res, 200, out);
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'GET oder POST' });
    if (!sameOrigin(req)) return send(res, 403, { error: 'Nur von der eigenen Seite' });
    if (await overLimit(`upl:entry:${artist}`, 20, 3600)) return send(res, 429, { error: 'Zu viele Änderungen in einer Stunde' });

    const body = readBody(req);
    const partial = body.partial === true; // nur Spotlight / Werk in Arbeit (Hochladen-Menue)
    const text = partial ? profile.text : cleanText(body.text, 2000);
    const files = [];

    // Profilbild: eines der eigenen Bilder, ein neu hochgeladenes oder keines (partial: bleibt)
    let picture = partial ? profile.picture : '';
    const pic = partial ? null : body.picture;
    if (pic && typeof pic.path === 'string') {
      const path = pic.path.replace(/^\/+/, '');
      if (!images.some((i) => i.path === path)) return send(res, 400, { error: 'Dieses Bild gehört nicht zu deinen Uploads' });
      picture = `/${path}`;
    } else if (pic && pic.sha) {
      if (!checkReceipt(pic.sha, artist, pic.receipt)) return send(res, 400, { error: 'Profilbild fehlt - bitte nochmal auswählen' });
      const path = `profiles/${artist}-${pic.sha.slice(0, 8)}.jpg`; // neuer Name = kein altes Bild aus dem Zwischenspeicher
      files.push({ path, sha: pic.sha });
      picture = `/${path}`;
    }
    // altes, eigens hochgeladenes Profilbild aufraeumen, wenn es nicht mehr gebraucht wird
    const old = (profile.picture || '').replace(/^\/+/, '');
    if (/^profiles\/\d+-[0-9a-f]{8}\.jpg$/i.test(old) && `/${old}` !== picture && paths.includes(old)) files.push({ path: old, remove: true });

    // Reihenfolge "Empfohlen": nur eigene Kollektionen, jede einmal, fehlende hinten anhaengen
    const orderIn = partial ? profile.order : body.order;
    const wanted = Array.isArray(orderIn) ? orderIn.filter((c) => typeof c === 'string' && collections.includes(c)) : [];
    const order = Array.from(new Set(wanted.concat(collections)));

    // Spotlight: weglassen = bleibt (die Laufzeit laeuft weiter), null = weg, { path, days } = neu anpinnen
    // Werk mit Versionen: weglassen = bleibt, null = weg (mit Bildern), sonst die ganze Liste neu
    let wip = profile.wip;
    let newVersion = false;
    if (body.wip === null || body.wip === false) {
      wip = null;
    } else if (body.wip && typeof body.wip === 'object') {
      const list = Array.isArray(body.wip.versions) ? body.wip.versions : [];
      if (list.length > MAX_VERSIONS) return send(res, 400, { error: `Höchstens ${MAX_VERSIONS} Versionen` });
      const known = new Set(((profile.wip && profile.wip.versions) || []).map((v) => v.src));
      const versions = [];
      for (const v of list) {
        const date = String((v && v.date) || '');
        if (!ISO_DAY.test(date) || isNaN(Date.parse(date))) return send(res, 400, { error: 'Version: Datum fehlt oder ist ungültig' });
        if (v.src) {
          if (!known.has(v.src)) return send(res, 400, { error: 'Diese Version gibt es nicht (mehr)' });
          versions.push({ src: v.src, date });
        } else {
          if (!checkReceipt(v.sha, artist, v.receipt)) return send(res, 400, { error: 'Version fehlt - bitte nochmal auswählen' });
          const path = `profiles/${artist}-v-${String(v.sha).slice(0, 8)}.jpg`;
          files.push({ path, sha: v.sha });
          versions.push({ src: `/${path}`, date });
          newVersion = true;
        }
      }
      wip = versions.length
        ? { title: cleanLine(body.wip.title, 80), text: cleanText(body.wip.text, 1200), versions: sortVersions(versions) }
        : null;
    }
    // Bilder von Versionen, die es nicht mehr gibt, loeschen
    const keep = new Set(((wip && wip.versions) || []).map((v) => v.src));
    ((profile.wip && profile.wip.versions) || []).forEach((v) => {
      const path = v.src.replace(/^\/+/, '');
      if (!keep.has(v.src) && paths.includes(path)) files.push({ path, remove: true });
    });

    let spotlight = profile.spotlight;
    if (body.spotlight === null || body.spotlight === false) {
      spotlight = null;
    } else if (body.spotlight && typeof body.spotlight === 'object') {
      const path = String(body.spotlight.path || '').replace(/^\/+/, '');
      const days = Number(body.spotlight.days);
      if (path === 'wip') {
        if (!wip) return send(res, 400, { error: 'Fürs Spotlight braucht das Werk mindestens eine Version' });
      } else {
        const own = images.find((i) => i.path === path);
        if (!own || !(own.group === 'timeline' || /^collection\d+$/.test(own.group))) {
          return send(res, 400, { error: 'Fürs Spotlight bitte eine deiner Kollektionen oder einen Zeitstrahl-Eintrag wählen' });
        }
      }
      if (!SPOTLIGHT_DAYS.includes(days)) return send(res, 400, { error: 'Spotlight: 3, 7 oder 14 Tage' });
      spotlight = { path: path === 'wip' ? 'wip' : `/${path}`, days, until: new Date(Date.now() + days * 86400000).toISOString() };
    } else if (newVersion && spotlight && spotlight.path === 'wip' && spotlight.days && Date.parse(spotlight.until) > Date.now()) {
      // neue Version = wieder aktuell: das laufende Spotlight beginnt von vorn
      spotlight = { ...spotlight, until: new Date(Date.now() + spotlight.days * 86400000).toISOString() };
    }
    if (spotlight && spotlight.path === 'wip' && !wip) spotlight = null;          // Werk geloescht
    if (spotlight && Date.parse(spotlight.until) <= Date.now()) spotlight = null; // abgelaufen: aufraeumen

    // Admin: Zufallsbild auf der Startseite an/aus (settings.json, liest die Startseite)
    if (admin && body.site && typeof body.site.dailyPick === 'boolean' && body.site.dailyPick !== (site.dailyPick !== false)) {
      files.push({ path: 'settings.json', content: `${JSON.stringify({ ...site, dailyPick: body.site.dailyPick }, null, 2)}\n` });
    }

    const json = { text, picture, order };
    if (spotlight) json.spotlight = spotlight;
    if (wip) json.wip = wip;
    files.push({ path: `profiles/${artist}.json`, content: `${JSON.stringify(json, null, 2)}\n` });
    const commit = await commitFiles(files, `Profil: Kuenstler ${artist}`);
    return send(res, 200, { ok: true, profile: json, commit });
  } catch (e) {
    console.error('upload-profile', e.message);
    return send(res, 502, { error: 'GitHub hat nicht geantwortet' });
  }
};
