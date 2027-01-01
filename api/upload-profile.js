// /api/upload-profile   (nur angemeldet, nach Zustimmung zur Vereinbarung)
//   GET  -> { profile: { text, picture, pictureOff, order, profileOrder, spotlight, works }, images: [{ path, group }], collections: [...],
//            site: { dailyPick } (nur Admin) }
//           images = alle eigenen Bilder (Galerie, Zeitstrahl, B-Roll, eigenes Profilbild) fuer die Auswahl
//   POST { text, picture: null | { path } | { sha, receipt }, order: ["collection3", "collection1", ...],
//          spotlight: (weglassen = bleibt wie es ist) | null (entfernen) | { path, days: 3 | 7 | 14 } (neu anpinnen;
//                     path "work:<id>" = ein Werk in Arbeit),
//          works: (weglassen = bleibt) | [{ id, title, text, collection, versions: [{ src, date, label } | { sha, receipt, date, label }],
//                   broll: (weglassen = bleibt) | [{ src, title } | { sha, receipt, title }], brollTitle, brollText,
//                   cycle: true (abgeschlossener Zyklus), date (Zyklus: Datum im Zeitstrahl), transition: "fade" | "morph" }]
//                 (ganze Liste; collection = "collection2": steht zusaetzlich am Ende dieser eigenen Kollektion),
//          convert: { path: "timeline/28112026_titel_1.jpg", stages: ["b4_Bild 4.jpg", ..., "main"], labels: ["", ...], transition }
//                 (Zeitstrahl-Eintrag -> Zyklus: stages = Bilder des Eintrags in Reihenfolge alt -> neu, "main" = Hauptbild;
//                  die anderen bleiben B-Roll. Die Bilder werden nicht neu hochgeladen, der Eintrag verschwindet.)
//          pictureOff: true | false (Profilbild ausblenden, ohne die Auswahl zu verlieren),
//          profileOrder: ["picture", "text"] | ["text", "picture"] (was oben steht),
//          site: { dailyPick: true | false } (nur Admin: Zufallsbild auf der Startseite an/aus),
//          partial: true (aus dem Hochladen-Menue: nur spotlight/works aendern; Text, Profilbild, Reihenfolge bleiben) }
//        -> speichert profiles/<kuenstler>.json (+ neues Profilbild profiles/<kuenstler>-<id>.jpg,
//           Versionen profiles/<kuenstler>-v-<id>.jpg, B-Roll profiles/<kuenstler>-b-<id>.jpg, settings.json)
//           Ein frueheres einzelnes "wip" wird als Werk mit der id "wip" weitergefuehrt.
//
// profiles/<kuenstler>.json liest die Kuenstlerseite:
//   text      = Profiltext oben auf der Seite
//   picture   = Profilbild ("/collection/2/collection1/main.jpg" oder "/profiles/2-1a2b3c4d.jpg")
//   order     = Reihenfolge "Empfohlen" der eigenen Kollektionen (Standard-Sortierung der Seite)
//   spotlight = angepinntes Werk oben auf der Seite: { path, days, until } (Kollektion, Zeitstrahl-Eintrag oder "work:<id>").
//               Nach "until" verschwindet es von selbst und muss neu angepinnt werden.
//   works     = Werke in Arbeit und Zyklen: [{ id, title, text, collection?, versions: [{ src, date, label? }], broll?: [{ src, title }],
//               brollTitle?, brollText?, cycle?, date?, transition? }], je neueste Version zuerst. B-Roll = Skizzen usw. zum Werk.
//               Werk in Arbeit: jede Version mit Datum, sortiert nach Datum; im Zeitstrahl am Datum der neuesten Version.
//               Zyklus (cycle: true, abgeschlossen): Staende in eigener Reihenfolge (letzter zuerst), Datum/Name je Stand
//               optional; im Zeitstrahl am Datum "date". transition: "morph" (sonst Ueberblenden) fuer den Play-Knopf.
//               Eine neue Version verlaengert ein laufendes Spotlight auf dieses Werk.
//   pictureOff = true: Profilbild ausgeblendet
//   profileOrder = ["picture", "text"] (Standard) | ["text", "picture"]: was oben steht. Am Handy laeuft mit dem Bild oben die
//               Kreis-Animation (Profilbild -> Punkt); steht der Text oben, gibt es sie nicht.
const {
  send, currentArtist, sameOrigin, overLimit, agreementOk, checkReceipt, cleanText, cleanLine, readRepoFile, repoPaths, commitFiles,
  isAdmin, repoTree
  , cleanMedium, cleanSupport, cleanSize, readTimelineMeta, metaFile
} = require('./_upload');
const { readBody } = require('./_redis');

const IMG = '(?:jpe?g|png|webp)';

// Reihenfolge Profilbild/Profiltext: immer beide, jedes einmal; sonst der Standard (Bild oben)
function cleanProfileOrder(o) {
  return Array.isArray(o) && o.length === 2 && o.includes('picture') && o.includes('text') ? [o[0], o[1]] : ['picture', 'text'];
}

function ownImages(paths, artist) {
  const a = artist.replace(/[^0-9]/g, '');
  const rules = [
    [new RegExp(`^collection/${a}/(collection\\d+)/(?:main|\\d+)\\.${IMG}$`, 'i'), (m) => m[1]],
    [new RegExp(`^timeline/[^/]+_${a}\\.${IMG}$`, 'i'), () => 'timeline'],
    [new RegExp(`^timeline/[^/]+_${a}/b\\d+[_-][^/]+\\.${IMG}$`, 'i'), () => 'broll'],
    [new RegExp(`^collection/${a}/collection\\d+/broll/b\\d+[_-][^/]+\\.${IMG}$`, 'i'), () => 'broll'],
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
const MAX_WORKS = 60; // Werke in Arbeit + Zyklen zusammen
const WORK_ID = /^[a-z0-9]{1,12}$/;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const versionPath = (artist) => new RegExp(`^/profiles/${artist}-v-[0-9a-f]{8}\\.jpg$`);
const brollPath = (artist) => new RegExp(`^/profiles/${artist}-b-[0-9a-f]{8}\\.jpg$`);
const MAX_BROLL = 12;

// Ein Werk in Arbeit aus der Profil-Datei (neueste Version zuerst)
function cleanWork(w, artist, id) {
  if (!w || typeof w !== 'object' || !Array.isArray(w.versions)) return null;
  const re = versionPath(artist);
  const cycle = w.cycle === true;
  const versions = w.versions
    .filter((v) => v && typeof v.src === 'string' && re.test(v.src) && (ISO_DAY.test(String(v.date || '')) || (cycle && !v.date)))
    .map((v) => {
      const out = { src: v.src, date: v.date || '' };
      if (typeof v.label === 'string' && v.label) out.label = v.label;
      return out;
    });
  if (!versions.length) return null;
  const out = {
    id, title: typeof w.title === 'string' ? w.title : '', text: typeof w.text === 'string' ? w.text : '',
    versions: cycle ? versions : sortVersions(versions) // Zyklus: eigene Reihenfolge
  };
  if (cycle) {
    out.cycle = true;
    out.date = ISO_DAY.test(String(w.date || '')) ? w.date : (versions.find((v) => v.date) || {}).date || '';
  }
  if (typeof w.medium === 'string' && w.medium) out.medium = w.medium;
  if (typeof w.support === 'string' && w.support) out.support = w.support;
  if (typeof w.size === 'string' && w.size) out.size = w.size;
  if (w.transition === 'morph') out.transition = 'morph';
  if (/^collection\d+$/.test(String(w.collection || ''))) out.collection = String(w.collection);
  const br = brollPath(artist);
  const broll = (Array.isArray(w.broll) ? w.broll : [])
    .filter((b) => b && typeof b.src === 'string' && br.test(b.src))
    .map((b) => ({ src: b.src, title: typeof b.title === 'string' ? b.title : '' }));
  if (broll.length) {
    out.broll = broll;
    if (typeof w.brollTitle === 'string' && w.brollTitle) out.brollTitle = w.brollTitle;
    if (typeof w.brollText === 'string' && w.brollText) out.brollText = w.brollText;
  }
  return out;
}
// Alle Werke; ein frueheres einzelnes "wip" wird zum Werk mit der id "wip"
function cleanWorks(p, artist) {
  const list = Array.isArray(p.works) ? p.works : (p.wip ? [{ ...p.wip, id: 'wip' }] : []);
  const seen = new Set();
  return list.map((w) => {
    const id = w && WORK_ID.test(String(w.id || '')) && !seen.has(String(w.id)) ? String(w.id) : null;
    if (!id) return null;
    seen.add(id);
    return cleanWork(w, artist, id);
  }).filter(Boolean);
}
const newWorkId = (taken) => {
  for (;;) {
    const id = require('crypto').randomBytes(4).toString('hex').slice(0, 6);
    if (!taken.has(id)) return id;
  }
};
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
  const path = s.path === 'wip' ? 'work:wip' : s.path; // frueher: ein einzelnes Werk
  return { path, days: SPOTLIGHT_DAYS.includes(Number(s.days)) ? Number(s.days) : null, until: new Date(Date.parse(s.until)).toISOString() };
}

async function currentProfile(artist) {
  const raw = await readRepoFile(`profiles/${artist}.json`);
  try {
    const p = raw ? JSON.parse(raw) : {};
    return {
      text: typeof p.text === 'string' ? p.text : '',
      picture: typeof p.picture === 'string' ? p.picture : '',
      pictureOff: p.pictureOff === true,
      order: Array.isArray(p.order) ? p.order : [],
      profileOrder: cleanProfileOrder(p.profileOrder),
      spotlight: cleanSpotlight(p.spotlight),
      works: cleanWorks(p, artist)
    };
  } catch (e) {
    return { text: '', picture: '', pictureOff: false, order: [], profileOrder: ['picture', 'text'], spotlight: null, works: [] };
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
    // Werke in Arbeit: weglassen = bleibt, sonst die ganze Liste neu (fehlende Werke und Versionen werden geloescht)
    let works = profile.works;
    let convertedId = null; // Zeitstrahl-Eintrag -> Zyklus
    const renewed = new Set(); // Werke mit neuer Version
    if (Array.isArray(body.works)) {
      if (body.works.length > MAX_WORKS) return send(res, 400, { error: `Höchstens ${MAX_WORKS} Werke in Arbeit` });
      const known = new Set(profile.works.flatMap((w) => w.versions.map((v) => v.src)));
      const knownBroll = new Set(profile.works.flatMap((w) => (w.broll || []).map((b) => b.src)));
      const taken = new Set();
      works = [];
      for (const w of body.works) {
        const list = w && Array.isArray(w.versions) ? w.versions : [];
        if (list.length > MAX_VERSIONS) return send(res, 400, { error: `Höchstens ${MAX_VERSIONS} Versionen pro Werk` });
        const id = WORK_ID.test(String((w && w.id) || '')) && !taken.has(String(w.id)) ? String(w.id) : newWorkId(taken);
        taken.add(id);
        const versions = [];
        const cycle = Boolean(w && w.cycle === true);
        for (const v of list) {
          const date = String((v && v.date) || '');
          // Zyklus: Datum je Stand optional; Werk in Arbeit: Pflicht
          if (!(cycle && !date) && (!ISO_DAY.test(date) || isNaN(Date.parse(date)))) {
            return send(res, 400, { error: 'Version: Datum fehlt oder ist ungültig' });
          }
          const label = cleanLine(v && v.label, 40);
          const one = (src) => (label ? { src, date, label } : { src, date });
          if (v.src) {
            if (!known.has(v.src)) return send(res, 400, { error: 'Diese Version gibt es nicht (mehr)' });
            versions.push(one(v.src));
          } else {
            if (!checkReceipt(v.sha, artist, v.receipt)) return send(res, 400, { error: 'Version fehlt - bitte nochmal auswählen' });
            const path = `profiles/${artist}-v-${String(v.sha).slice(0, 8)}.jpg`;
            if (!files.some((f) => f.path === path)) files.push({ path, sha: v.sha });
            versions.push(one(`/${path}`));
            if (!cycle) renewed.add(id);
          }
        }
        // B-Roll: weglassen = bleibt wie beim Werk mit dieser id, sonst die ganze Liste (neue Bilder mit sha)
        let broll = [];
        let brollTitle = '';
        let brollText = '';
        if (Array.isArray(w.broll)) {
          if (w.broll.length > MAX_BROLL) return send(res, 400, { error: `Höchstens ${MAX_BROLL} B-Roll-Bilder pro Werk` });
          for (const b of w.broll) {
            const title = cleanLine(b && b.title, 60);
            if (b && b.src) {
              if (!knownBroll.has(b.src)) return send(res, 400, { error: 'Dieses B-Roll-Bild gibt es nicht (mehr)' });
              broll.push({ src: b.src, title });
            } else {
              if (!b || !checkReceipt(b.sha, artist, b.receipt)) return send(res, 400, { error: 'Ein B-Roll-Bild fehlt - bitte nochmal auswählen' });
              const path = `profiles/${artist}-b-${String(b.sha).slice(0, 8)}.jpg`;
              if (!files.some((f) => f.path === path)) files.push({ path, sha: b.sha });
              broll.push({ src: `/${path}`, title });
            }
          }
          brollTitle = cleanLine(w.brollTitle, 80);
          brollText = cleanText(w.brollText, 3000);
        } else {
          const prev = profile.works.find((x) => x.id === id);
          if (prev && prev.broll) ({ broll } = prev);
          if (prev) { brollTitle = prev.brollTitle || ''; brollText = prev.brollText || ''; }
        }
        if (versions.length) {
          const work = { id, title: cleanLine(w.title, 80), text: cleanText(w.text, 1200), versions: cycle ? versions : sortVersions(versions) };
          if (cycle) {
            const day = String(w.date || '');
            work.cycle = true;
            work.date = ISO_DAY.test(day) && !isNaN(Date.parse(day)) ? day
              : ((versions.find((v) => v.date) || {}).date || new Date().toISOString().slice(0, 10));
          }
          const wm = cleanMedium(w.medium);
          const ws = cleanSize(w.size);
          if (String(w.size || '').trim() && !ws) return send(res, 400, { error: 'Grösse bitte als Breite × Höhe in cm angeben' });
          const wp = cleanSupport(w.support);
          if (wm) work.medium = wm;
          if (wp) work.support = wp;
          if (ws) work.size = ws;
          if (w.transition === 'morph') work.transition = 'morph';
          if (collections.includes(String(w.collection || ''))) work.collection = String(w.collection); // nur eigene Kollektionen
          if (broll.length) {
            work.broll = broll;
            if (brollTitle) work.brollTitle = brollTitle;
            if (brollText) work.brollText = brollText;
          }
          works.push(work);
        }
      }
    }
    // Zeitstrahl-Eintrag -> Zyklus: die Bilder des Eintrags werden zu Staenden (gleiche Dateien, nichts neu hochladen),
    // die nicht gewaehlten bleiben B-Roll; Titel aus dem Dateinamen, Beschreibung/Ueberschrift aus info.txt; Eintrag wird geloescht
    if (body.convert && typeof body.convert === 'object') {
      const main = String(body.convert.path || '').replace(/^\/+/, '');
      const own = images.find((i) => i.path === main);
      const m = main.match(/^timeline\/(\d{2})(\d{2})(\d{4})_(.+)_(\d+)\.(jpe?g|png|webp)$/i);
      if (!own || own.group !== 'timeline' || !m || m[5] !== String(artist)) {
        return send(res, 400, { error: 'Diesen Zeitstrahl-Eintrag gibt es nicht (mehr) oder er ist nicht deiner' });
      }
      if (works.length >= MAX_WORKS) return send(res, 400, { error: `Höchstens ${MAX_WORKS} Werke und Zyklen` });
      const dir = main.replace(/\.[^.]+$/, '/');
      const tree = await repoTree();
      const shaOf = new Map(tree.map((e) => [e.path, e.sha]));
      const inDir = tree.filter((e) => e.path.startsWith(dir) && !e.path.slice(dir.length).includes('/'));
      const brollFiles = inDir.filter((e) => /^b\d+_.*\.(jpe?g|png|webp)$/i.test(e.path.slice(dir.length)))
        .sort((x, y) => parseInt(x.path.slice(dir.length + 1), 10) - parseInt(y.path.slice(dir.length + 1), 10));
      const names = brollFiles.map((e) => e.path.slice(dir.length));
      const stages = Array.isArray(body.convert.stages) ? body.convert.stages.map(String) : [];
      if (stages.length < 2 || new Set(stages).size !== stages.length
        || stages.some((x) => x !== 'main' && !names.includes(x)) || !shaOf.has(main)) {
        return send(res, 400, { error: 'Bitte mindestens zwei Stände wählen' });
      }
      const day = `${m[3]}-${m[2]}-${m[1]}`;
      const nice = (name) => name.replace(/^b\d+_/, '').replace(/\.[^.]+$/, '').trim();
      const labels = Array.isArray(body.convert.labels) ? body.convert.labels : [];
      const versions = stages.map((x, i) => {
        const sha = x === 'main' ? shaOf.get(main) : shaOf.get(dir + x);
        const path = `profiles/${artist}-v-${sha.slice(0, 8)}.jpg`;
        if (!files.some((f) => f.path === path)) files.push({ path, sha });
        const label = cleanLine(labels[i], 40);
        const v = { src: `/${path}`, date: x === 'main' ? day : '' };
        if (label) v.label = label;
        return v;
      }).reverse(); // gespeichert: letzter Stand zuerst
      const rest = names.filter((x) => !stages.includes(x)).map((x) => {
        const sha = shaOf.get(dir + x);
        const path = `profiles/${artist}-b-${sha.slice(0, 8)}.jpg`;
        if (!files.some((f) => f.path === path)) files.push({ path, sha });
        return { src: `/${path}`, title: cleanLine(nice(x), 60) };
      });
      const info = shaOf.has(`${dir}info.txt`) ? (await readRepoFile(`${dir}info.txt`)) || '' : '';
      const heading = (info.match(/^title:\s*(.*)$/m) || [])[1] || '';
      const desc = ((info.match(/^desc(?:ription)?:\s*([\s\S]*)$/m) || [])[1] || '').trim();
      const id = newWorkId(new Set(works.map((w) => w.id)));
      const work = {
        id, title: cleanLine(m[4].replace(/^\d+_/, ''), 80), text: cleanText(desc, 1200), versions, cycle: true, date: day
      };
      if (body.convert.transition === 'morph') work.transition = 'morph';
      if (rest.length) {
        work.broll = rest;
        if (heading && heading.trim().toLowerCase() !== work.title.toLowerCase()) work.brollTitle = cleanLine(heading, 80);
      }
      // Medium und Groesse wandern vom Eintrag (timeline/meta.json) zum Zyklus
      const mj = await readTimelineMeta();
      const mkey = main.replace(/^timeline\//, '');
      if (mj[mkey]) {
        if (mj[mkey].medium) work.medium = mj[mkey].medium;
        if (mj[mkey].support) work.support = mj[mkey].support;
        if (mj[mkey].size) work.size = mj[mkey].size;
        delete mj[mkey];
        files.push(metaFile(mj));
      }
      works = works.concat(work);
      // den Eintrag loeschen (Hauptbild + Ordner)
      files.push({ path: main, remove: true });
      inDir.forEach((e) => files.push({ path: e.path, remove: true }));
      convertedId = id;
    }

    // Bilder von Versionen und B-Roll, die es nicht mehr gibt, loeschen
    const keep = new Set(works.flatMap((w) => w.versions.map((v) => v.src).concat((w.broll || []).map((b) => b.src))));
    profile.works.flatMap((w) => w.versions.concat(w.broll || [])).forEach((v) => {
      const path = v.src.replace(/^\/+/, '');
      if (!keep.has(v.src) && paths.includes(path)) files.push({ path, remove: true });
    });
    const workById = (id) => works.find((w) => w.id === id);

    let spotlight = profile.spotlight;
    if (body.spotlight === null || body.spotlight === false) {
      spotlight = null;
    } else if (body.spotlight && typeof body.spotlight === 'object') {
      const path = String(body.spotlight.path || '').replace(/^\/+/, '');
      const days = Number(body.spotlight.days);
      const workId = path === 'wip' ? 'wip' : (path.match(/^work:([a-z0-9]{1,12})$/) || [])[1];
      if (workId) {
        if (!workById(workId)) return send(res, 400, { error: 'Dieses Werk gibt es nicht (mehr)' });
      } else {
        const own = images.find((i) => i.path === path);
        if (!own || !(own.group === 'timeline' || /^collection\d+$/.test(own.group))) {
          return send(res, 400, { error: 'Fürs Spotlight bitte eine deiner Kollektionen oder einen Zeitstrahl-Eintrag wählen' });
        }
      }
      if (!SPOTLIGHT_DAYS.includes(days)) return send(res, 400, { error: 'Spotlight: 3, 7 oder 14 Tage' });
      spotlight = { path: workId ? `work:${workId}` : `/${path}`, days, until: new Date(Date.now() + days * 86400000).toISOString() };
    } else if (spotlight && renewed.has(spotlight.path.slice(5)) && spotlight.path.startsWith('work:') && spotlight.days
      && Date.parse(spotlight.until) > Date.now()) {
      // neue Version = wieder aktuell: das laufende Spotlight beginnt von vorn
      spotlight = { ...spotlight, until: new Date(Date.now() + spotlight.days * 86400000).toISOString() };
    }
    if (spotlight && spotlight.path.startsWith('work:') && !workById(spotlight.path.slice(5))) spotlight = null; // Werk geloescht
    if (spotlight && Date.parse(spotlight.until) <= Date.now()) spotlight = null; // abgelaufen: aufraeumen

    // Admin: Zufallsbild auf der Startseite an/aus (settings.json, liest die Startseite)
    if (admin && body.site && typeof body.site.dailyPick === 'boolean' && body.site.dailyPick !== (site.dailyPick !== false)) {
      files.push({ path: 'settings.json', content: `${JSON.stringify({ ...site, dailyPick: body.site.dailyPick }, null, 2)}\n` });
    }

    // Profilbild ein/aus (die Auswahl bleibt erhalten)
    const pictureOff = !partial && typeof body.pictureOff === 'boolean' ? body.pictureOff : profile.pictureOff;

    const profileOrder = !partial && body.profileOrder !== undefined ? cleanProfileOrder(body.profileOrder) : profile.profileOrder;

    const json = { text, picture, order };
    if (pictureOff) json.pictureOff = true;
    if (profileOrder[0] === 'text') json.profileOrder = profileOrder; // Standard (Bild oben) wird nicht gespeichert
    if (spotlight) json.spotlight = spotlight;
    if (works.length) json.works = works;
    files.push({ path: `profiles/${artist}.json`, content: `${JSON.stringify(json, null, 2)}\n` });
    const commit = await commitFiles(files, convertedId ? `Zyklus aus Zeitstrahl-Eintrag: ${(works.find((w) => w.id === convertedId) || {}).title}, Kuenstler ${artist}` : `Profil: Kuenstler ${artist}`);
    return send(res, 200, { ok: true, profile: json, commit, converted: convertedId });
  } catch (e) {
    console.error('upload-profile', e.message);
    return send(res, 502, { error: 'GitHub hat nicht geantwortet' });
  }
};
