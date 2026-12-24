import { createServer as createHttpServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isSafeKey } from './cache.js';
import { listOutput, readOutput } from './output.js';

const MANIFEST = {
  id: 'org.local.greek-subs-auto',
  version: '1.1.0',
  name: 'Ελληνικοί Υπότιτλοι (Greek Subs)',
  description:
    'Βρίσκει ελληνικούς υπότιτλους. Αν δεν υπάρχουν, μεταφράζει αυτόματα τους αγγλικούς μία φορά και τους κρατά στη μνήμη. ' +
    'Greek subs for Stremio: ready-made Greek subtitles when they exist, otherwise an automatic translation of the English one.',
  resources: ['subtitles'],
  types: ['movie', 'series'],
  idPrefixes: ['tt'],
  catalogs: [],
  behaviorHints: { configurable: false },
};

function json(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

// Το Content-Disposition δεν δέχεται μη-ASCII (το Node πετάει σφάλμα) και ένα
// εισαγωγικό μένει ανοιχτό αν το όνομα περιέχει απόστροφο. Γι' αυτό: ασφαλές ASCII
// όνομα για όποιον δεν καταλαβαίνει το δεύτερο, και το σωστό όνομα URL-encoded.
function contentDisposition(filename, disposition) {
  const ascii = String(filename)
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(String(filename)).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function sendSubtitle(res, text, { pending = false, name = 'subtitle' } = {}) {
  // Το filenames των Stremio players ταιριάζει σε .srt: δίνουμε και όνομα και
  // σωστό τύπο, αλλιώς κάποιοι players αρνούνται να το φορτώσουν.
  res.writeHead(200, {
    'content-type': 'application/x-subrip; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'content-disposition': contentDisposition(`${name}.srt`, 'inline'),
    'access-control-allow-origin': '*',
    // Έτοιμος υπότιτλος δεν αλλάζει ποτέ -> μένει στον player. Ο δείκτης προόδου
    // αλλάζει σε υπότιτλο, οπότε δεν επιτρέπεται να μείνει στην cache.
    'cache-control': pending ? 'no-store' : 'public, max-age=604800',
  });
  res.end(text);
}

// Όταν ο χρήστης έχει δηλώσει ρητά διεύθυνση (ADDON_BASE_URL), αυτή είναι η
// αλήθεια. Αλλιώς παίρνουμε το Host του αιτήματος: έτσι το addon δουλεύει σε όποια
// θύρα κι αν τρέξει, χωρίς να σερβίρει URLs που δείχνουν αλλού.
function originFor(req, config) {
  if (config.baseUrlExplicit) return config.baseUrl;
  const host = req.headers?.host;
  return host ? `http://${host}` : config.baseUrl;
}

function tailLog(file, lines = 30) {
  if (!file || !existsSync(file)) return [];
  try {
    const size = statSync(file).size;
    // Διαβάζουμε μόνο την ουρά: το αρχείο μεγαλώνει με κάθε μετάφραση και δεν
    // έχει νόημα να φορτώνουμε μεγαβάιτ σε κάθε άνοιγμα του /admin.
    const start = Math.max(0, size - 64 * 1024);
    // Κόβουμε σε επίπεδο bytes και μετά αποκωδικοποιούμε: το slice σε string με
    // offset bytes κόβει στη μέση ελληνικού χαρακτήρα.
    const text = readFileSync(file).subarray(start).toString('utf8');
    return text.split(/\r?\n/).filter(Boolean).slice(-lines);
  } catch {
    return [];
  }
}

function esc(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}

function kb(bytes) {
  const n = Math.round((bytes ?? 0) / 1024);
  return n >= 1024 ? `${(n / 1024).toFixed(1)} MB` : `${n} KB`;
}

// Η σελίδα είναι εντελώς αυτόνομη (ένα αρχείο, χωρίς εξωτερικά fonts/JS) επειδή
// τρέχει τοπικά στο 127.0.0.1 — ίσως και χωρίς internet. Σχεδιασμός: Stripe-inspired
// (ινδικό CTA, navy μελάνι, κάρτες με hairline περιγράμματα, pill κουμπιά, tabular
// αριθμούς) με αυτόματο dark mode μέσω prefers-color-scheme.
function page(config, orchestrator, jobs, cache, logFile, origin, outputFiles = []) {
  const status = orchestrator.status();
  const entries = cache.list().slice(0, 20);
  const pendingJobs = status.jobs.filter((j) => j.state === 'queued' || j.state === 'running');
  const failed = status.jobs.filter((j) => j.state === 'failed');
  const quota = status.translation;
  const manifestUrl = `${origin}/manifest.json`;

  const kindBadge = (kind) =>
    kind === 'ai-translation'
      ? '<span class="badge b-tr">μετάφραση</span>'
      : kind === 'provider'
        ? '<span class="badge b-ok">έτοιμος</span>'
        : '<span class="badge b-src">πηγή</span>';

  const rows = entries
    .map(
      (e) =>
        `<tr><td><code>${esc(e.key)}</code></td><td>${kindBadge(e.kind)}</td><td>${esc(
          e.releaseName ?? '—',
        )}</td><td class="num">${kb(e.bytes)}</td></tr>`,
    )
    .join('');

  // Ο φάκελος output/ υπάρχει για έναν λόγο: να ανεβάσει ο χρήστης τα αρχεία σε
  // όποιο site θέλει. Γι' αυτό η λίστα έχει κατέβασμα με ένα κλικ, με το σωστό όνομα.
  const outputRows = outputFiles
    .slice(0, 25)
    .map(
      (f) =>
        `<tr><td><a class="file" href="/output/${encodeURIComponent(f.name)}">⬇&nbsp; ${esc(f.name)}</a></td><td class="num">${kb(
          f.bytes,
        )}</td><td class="num">${esc(String(f.modified ?? '').slice(0, 16).replace('T', ' '))}</td></tr>`,
    )
    .join('');

  const logLines = tailLog(logFile, 25)
    .map((l) => esc(l))
    .join('\n');

  return `<!doctype html>
<html lang="el">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<!-- Η σελίδα ανανεώνεται μόνη της: οι μεταφράσεις τρέχουν στο παρασκήνιο. -->
<meta http-equiv="refresh" content="30">
<title>Ελληνικοί Υπότιτλοι (Greek Subs)</title>
<style>
  *{box-sizing:border-box}
  :root{
    --primary:#533afd;--primary-deep:#4434d4;
    --ink:#0d253d;--ink-2:#273951;--mute:#64748d;
    --canvas:#ffffff;--canvas-soft:#f6f9fc;--hairline:#e3e8ee;
    --shadow:0 1px 3px rgba(0,55,112,.08);
    --ok:#0e9f6e;--warn:#b45309;--err:#dc2626;
    --term-bg:#0d253d;--term-ink:#c7d4e8;
  }
  @media (prefers-color-scheme:dark){
    :root{
      --primary:#7a6bff;--primary-deep:#8f80ff;
      --ink:#e6eaf2;--ink-2:#c2cadb;--mute:#8b96ad;
      --canvas:#141a2a;--canvas-soft:#1a2136;--hairline:#26304a;
      --shadow:0 1px 3px rgba(0,0,0,.35);
      --term-bg:#0a0f1c;--term-ink:#aab8d0;
    }
  }
  body{margin:0;font:15px/1.55 system-ui,-apple-system,'Segoe UI',sans-serif;background:var(--canvas-soft);color:var(--ink);font-feature-settings:'tnum'}
  .wrap{max-width:960px;margin:0 auto;padding:40px 20px 56px}
  .eyebrow{font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:var(--mute);margin-bottom:10px}
  h1{font-size:34px;font-weight:300;letter-spacing:-.8px;line-height:1.15;margin:0 0 8px}
  h1 .sub{color:var(--mute);font-size:.55em;font-weight:300;letter-spacing:0}
  .lede{color:var(--ink-2);margin:0 0 28px;max-width:64ch}
  h2{font-size:18px;font-weight:500;letter-spacing:-.2px;margin:34px 0 10px}
  .card{background:var(--canvas);border:1px solid var(--hairline);border-radius:12px;box-shadow:var(--shadow);padding:20px 24px}
  .install{display:flex;gap:20px;align-items:center;justify-content:space-between;flex-wrap:wrap}
  .card-title{font-weight:600;margin-bottom:4px}
  .hint{color:var(--mute);font-size:13px;margin:0}
  .install-actions{display:flex;gap:10px;flex-wrap:wrap}
  .btn{display:inline-block;background:var(--primary);color:#fff;border:1px solid transparent;padding:9px 18px;border-radius:999px;font-size:14px;font-family:inherit;text-decoration:none;cursor:pointer;transition:background .15s}
  .btn:hover{background:var(--primary-deep)}
  .btn.ghost{background:transparent;color:var(--primary);border-color:var(--primary)}
  .btn.ghost:hover{background:rgba(83,58,253,.08)}
  .stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:20px 0}
  .stat{background:var(--canvas);border:1px solid var(--hairline);border-radius:12px;padding:14px 16px;box-shadow:var(--shadow)}
  .stat-label{font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:var(--mute)}
  .stat-value{font-size:28px;font-weight:300;letter-spacing:-.5px;margin-top:2px}
  .stat-value.warn{color:var(--warn)}.stat-value.err{color:var(--err)}
  .stat-sub{font-size:12px;color:var(--mute);margin-top:2px;word-break:break-all}
  .meta-row{display:flex;gap:8px 24px;flex-wrap:wrap;font-size:13px;color:var(--ink-2)}
  .meta-row b{font-weight:600;color:var(--ink)}
  .table-card{padding:4px 0;overflow-x:auto}
  table{border-collapse:collapse;width:100%}
  th{font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:var(--mute);text-align:left;font-weight:500;padding:12px 16px 8px;border-bottom:1px solid var(--hairline)}
  td{padding:9px 16px;border-bottom:1px solid var(--hairline);font-size:14px}
  tbody tr:last-child td{border-bottom:none}
  tbody tr:hover td{background:var(--canvas-soft)}
  th.num,td.num{text-align:right}
  code{background:var(--canvas-soft);border:1px solid var(--hairline);padding:.1rem .35rem;border-radius:4px;font-size:.85em}
  .badge{display:inline-block;font-size:11px;padding:2px 9px;border-radius:999px;white-space:nowrap}
  .b-tr{background:rgba(83,58,253,.13);color:var(--primary)}
  .b-ok{background:rgba(14,159,110,.13);color:var(--ok)}
  .b-src{background:rgba(100,116,141,.16);color:var(--mute)}
  a.file{color:var(--ink);text-decoration:none}
  a.file:hover{color:var(--primary)}
  .empty{color:var(--mute);text-align:center;padding:18px 16px}
  .terminal{background:var(--term-bg);color:var(--term-ink);border-radius:12px;padding:16px 18px;font:12px/1.6 ui-monospace,'Cascadia Mono',Consolas,monospace;white-space:pre-wrap;word-break:break-word;max-height:280px;overflow:auto}
  footer{margin-top:44px;font-size:12px;color:var(--mute);text-align:center}
  .muted{color:var(--mute);font-weight:300}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="eyebrow">Stremio addon · τοπικός διακομιστής</div>
    <h1>Ελληνικοί Υπότιτλοι <span class="sub">για Stremio (Greek Subs)</span></h1>
    <p class="lede">Πραγματικοί ελληνικοί από το SubDL — αλλιώς αυτόματη μετάφραση των αγγλικών. Όλα τρέχουν στον υπολογιστή σου, τίποτα δεν φεύγει στο διαδίκτυο.</p>
  </header>

  <section class="card install">
    <div>
      <div class="card-title">Εγκατάσταση στο Stremio</div>
      <p class="hint">Άνοιξε το στο Stremio, ή βάλε χειροκίνητα το URL στα Πρόσθετα:<br><code>${esc(manifestUrl)}</code></p>
    </div>
    <div class="install-actions">
      <a class="btn" href="stremio://${esc(origin.replace(/^https?:\/\//, ''))}/manifest.json">Άνοιγμα στο Stremio</a>
      <button class="btn ghost copy" data-copy="${esc(manifestUrl)}">Αντιγραφή URL</button>
    </div>
  </section>

  <section class="stats">
    <div class="stat"><div class="stat-label">Έτοιμοι ελληνικοί</div><div class="stat-value">${entries.filter((e) => e.kind === 'provider').length}</div></div>
    <div class="stat"><div class="stat-label">Μεταφράσεις</div><div class="stat-value">${entries.filter((e) => e.kind === 'ai-translation').length}</div></div>
    <div class="stat"><div class="stat-label">Σε εξέλιξη</div><div class="stat-value ${pendingJobs.length ? 'warn' : ''}">${pendingJobs.length}</div>${pendingJobs.length ? `<div class="stat-sub">${pendingJobs.map((j) => esc(j.key)).join(', ')}</div>` : ''}</div>
    <div class="stat"><div class="stat-label">Αποτυχίες</div><div class="stat-value ${failed.length ? 'err' : ''}">${failed.length}</div>${failed.length ? `<div class="stat-sub">${failed.map((j) => esc(j.message)).join(' · ')}</div>` : ''}</div>
    <div class="stat"><div class="stat-label">Cache</div><div class="stat-value">${cache.stats().count}</div><div class="stat-sub">αρχεία στη μνήμη</div></div>
  </section>

  <section class="card">
    <div class="meta-row">
      <span><b>Πηγές:</b> ${esc(status.translation.engines.join(', ') || 'καμία')}</span>
      <span><b>Μηχανές εκτός ορίου:</b> ${esc(quota.exhausted.join(', ') || 'καμία')}</span>
      <span><b>Έτοιμα για upload:</b> ${outputFiles.length} αρχεία στο <code>${esc(config.outputDir)}</code></span>
    </div>
  </section>

  <h2>Πρόσφατοι υπότιτλοι</h2>
  <div class="card table-card">
    <table>
      <thead><tr><th>Κλειδί</th><th>Είδος</th><th>Πηγή</th><th class="num">Μέγεθος</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="4" class="empty">τίποτα ακόμα — παίξε κάτι στο Stremio και άνοιξε το μενού υποτίτλων</td></tr>'}</tbody>
    </table>
  </div>

  <h2>Έτοιμοι για upload <span class="muted">output/</span></h2>
  <p class="hint">Όνομα ίδιο με το αρχείο του βίντεο + <code>-Greek</code>. Πάτησε ένα για κατέβασμα, μετά ανέβασέ το όπου θέλεις.</p>
  <div class="card table-card">
    <table>
      <thead><tr><th>Αρχείο</th><th class="num">Μέγεθος</th><th class="num">Πότε</th></tr></thead>
      <tbody>${outputRows || '<tr><td colspan="3" class="empty">τίποτα ακόμα — οι έτοιμοι υπότιτλοι εμφανίζονται εδώ</td></tr>'}</tbody>
    </table>
  </div>

  <h2>Τελευταίες γραμμές log</h2>
  <div class="terminal">${logLines || '—'}</div>

  <footer>Τρέχει τοπικά στο 127.0.0.1 — ο διακομιστής σβήνει μαζί με τον υπολογιστή σου, τίποτα δεν εκτίθεται στο δίκτυο.</footer>
</div>
<script>
  document.querySelectorAll('.copy').forEach((b) =>
    b.addEventListener('click', async () => {
      const t = b.dataset.copy;
      let ok = false;
      try { await navigator.clipboard.writeText(t); ok = true; } catch {}
      if (!ok) {
        const ta = document.createElement('textarea');
        ta.value = t; document.body.appendChild(ta); ta.select();
        ok = document.execCommand('copy'); ta.remove();
      }
      b.textContent = ok ? '✓ Αντιγράφηκε' : 'Αποτυχία αντιγραφής';
      setTimeout(() => { b.textContent = 'Αντιγραφή URL'; }, 1600);
    }),
  );
</script>
</body>
</html>`;
}

export function createAddonServer({ config, orchestrator, cache, jobs, logFile, log = () => {} }) {
  const server = createHttpServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, config.baseUrl);
    } catch {
      return json(res, 400, { error: 'κακό URL' });
    }

    // Όλα τα /s/ ids είναι «κλειδιά cache». Ό,τι δεν περνά τον έλεγχο δεν αγγίζει
    // τον δίσκο: αλλιώς ένα ../.. στο URL θα διάβαζε αρχεία έξω από τον φάκελο.
    // CORS μόνο εκεί που το χρειάζεται ο player (Stremio Web τρέχει σε browser).
    // Ο πίνακας ελέγχου και το /admin ΔΕΝ το παίρνουν: αλλιώς οποιαδήποτε ιστοσελίδα
    // θα μπορούσε να διαβάσει από το localhost ποιες ταινίες έχει δει ο χρήστης.
    if (url.pathname === '/manifest.json') {
      return json(res, 200, MANIFEST, { 'access-control-allow-origin': '*' });
    }
    if (url.pathname === '/health') return json(res, 200, { ok: true });

    if (url.pathname === '/admin') {
      return json(res, 200, {
        config: {
          baseUrl: config.baseUrl,
          targetLang: config.targetLang,
          providerOrder: config.providerOrder,
          subdlKeyPresent: Boolean(config.subdlApiKey),
          geminiKeyPresent: Boolean(config.geminiApiKey),
          lmstudio: config.lmstudioBaseUrl,
          outputDir: config.outputDir,
        },
        ...orchestrator.status(),
        recent: cache.list().slice(0, 20),
        output: listOutput(config.outputDir, { limit: 50 }),
        logTail: tailLog(logFile, 40),
      });
    }

    if (url.pathname === '/') {
      const html = page(
        config,
        orchestrator,
        jobs,
        cache,
        logFile,
        originFor(req, config),
        listOutput(config.outputDir, { limit: 50 }),
      );
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(html) });
      return res.end(html);
    }

    if (url.pathname.startsWith('/subtitles/')) {
      try {
        const rest = url.pathname.slice('/subtitles/'.length).replace(/\.json$/, '');
        const segments = rest.split('/');
        const type = decodeURIComponent(segments[0] ?? '');
        const id = decodeURIComponent(segments[1] ?? '');
        const extra = new URLSearchParams(segments.slice(2).join('/'));
        const filename = extra.get('filename') ?? undefined;

        const subtitles = (await orchestrator.list({ type, id, filename })).map((s) => ({
          ...s,
          url: `${originFor(req, config)}/s/${s.id}`,
        }));
        log(`[server] ${type}/${id} -> ${subtitles.length} υπότιτλοι${filename ? ` (${filename})` : ''}`);
        // Δεν επιτρέπεται cache στη λίστα: σήμερα μπορεί να είναι «σε εξέλιξη» και
        // αύριο έτοιμος υπότιτλος.
        return json(res, 200, { subtitles }, { 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
      } catch (err) {
        log(`[server] αποτυχία στη λίστα: ${err.message}`);
        // Το Stremio δείχνει «δεν βρέθηκαν υπότιτλοι» αντί για σφάλμα addon.
        return json(res, 200, { subtitles: [] }, { 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
      }
    }

    if (url.pathname.startsWith('/s/')) {
      const key = decodeURIComponent(url.pathname.slice('/s/'.length));
      if (!isSafeKey(key)) {
        log(`[server] απορρίφθηκε ύποπτο κλειδί: ${key.slice(0, 40)}`);
        return json(res, 404, { error: 'άγνωστο αρχείο' });
      }
      const text = await orchestrator.getSubtitle(key);
      if (text == null) return json(res, 404, { error: 'άγνωστο αρχείο' });
      const meta = cache.meta(key) ?? {};
      return sendSubtitle(res, text, {
        pending: orchestrator.isPending(key),
        // Το όνομα που θα σώσει ο player είναι ό,τι ακριβώς θα ανεβάσει ο χρήστης:
        // έτσι δεν χρειάζεται μετονομασία ούτε για τον ίδιο ούτε για όποιον το πάρει.
        name: meta.outputFile ? meta.outputFile.replace(/\.srt$/i, '') : meta.releaseName ? 'greek' : 'subtitle',
      });
    }

    // Κατέβασμα των έτοιμων αρχείων για upload. Το όνομα από το URL δεν χτίζει
    // ποτέ διαδρομή: ψάχνεται κυριολεκτικά στη λίστα του φακέλου output/ (βλ. output.js).
    if (url.pathname.startsWith('/output/')) {
      const name = decodeURIComponent(url.pathname.slice('/output/'.length));
      const file = readOutput(config.outputDir, name);
      if (!file) return json(res, 404, { error: 'άγνωστο αρχείο' });
      res.writeHead(200, {
        'content-type': 'application/x-subrip; charset=utf-8',
        'content-length': file.buffer.length,
        'content-disposition': contentDisposition(file.name, 'attachment'),
      });
      return res.end(file.buffer);
    }

    return json(res, 404, { error: 'άγνωστη διαδρομή' });
  });

  return server;
}
