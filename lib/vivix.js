'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const media = require('./ffmpeg');
const { boundedBody } = require('./juice');
const BASE = 'https://api.vivix.ai';
const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;
const LIMITS = { image: 10 * 1024 * 1024, audio: 10 * 1024 * 1024, video: 20 * 1024 * 1024 };
const MIME = {
  image: { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.heic': 'image/heic' },
  audio: { '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.webm': 'audio/webm' },
  video: { '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm' }
};
const MESSAGES = {
  key: ['Der Vivix-API-Schlüssel fehlt. Ein Admin trägt ihn unter Einstellungen → Dienste ein (VIVIX_API_KEY).', 'The Vivix API key is missing. An admin sets it under Settings → Services (VIVIX_API_KEY).', 'Falta la clave de la API de Vivix. Un administrador la define en Ajustes → Servicios (VIVIX_API_KEY).'],
  invalidKey: ['Vivix: Ungültiger API-Schlüssel.', 'Vivix: invalid API key.', 'Vivix: clave de API no válida.'],
  funds: ['Vivix: Guthaben oder Kontingent reicht nicht aus.', 'Vivix: insufficient balance or quota.', 'Vivix: saldo o cuota insuficiente.'],
  moderation: ['Vivix: Inhalt von der Moderation abgelehnt.', 'Vivix: content rejected by moderation.', 'Vivix: contenido rechazado por la moderación.'],
  busy: ['Vivix ist ausgelastet oder das Rate-Limit ist erreicht. Bitte später erneut starten.', 'Vivix is busy or rate limited. Retry the run later.', 'Vivix está ocupado o se ha alcanzado el límite de solicitudes. Inténtalo más tarde.'],
  media: ['Vivix: Dateityp passt nicht zum Inhalt oder wird nicht unterstützt (20008).', 'Vivix: file type does not match its content or is unsupported (20008).', 'Vivix: el tipo de archivo no coincide con su contenido o no es compatible (20008).'],
  blocked: ['Vivix: Zugriff gesperrt. Bitte den Support kontaktieren.', 'Vivix: access blocked. Contact support.', 'Vivix: acceso bloqueado. Contacta con soporte.'],
  model: ['Vivix: Modell nicht verfügbar, veraltet oder für diesen Modus ungeeignet.', 'Vivix: model unavailable, deprecated or incompatible with this mode.', 'Vivix: modelo no disponible, obsoleto o incompatible con este modo.'],
  parameter: ['Vivix: Ungültige Parameter oder nicht erreichbare Referenz.', 'Vivix: invalid parameters or inaccessible reference.', 'Vivix: parámetros no válidos o referencia inaccesible.'],
  notFound: ['Vivix: Job nicht gefunden.', 'Vivix: job not found.', 'Vivix: tarea no encontrada.'],
  failed: ['Vivix-Generierung fehlgeschlagen', 'Vivix generation failed', 'La generación de Vivix ha fallado'],
  timeout: ['Vivix: Zeitlimit erreicht.', 'Vivix: generation timeout.', 'Vivix: tiempo de generación agotado.'],
  combination: ['Vivix: Start-/Endbild darf nicht mit Bild-, Audio- oder Videoreferenzen kombiniert werden.', 'Vivix: first/last frames cannot be combined with image, audio or video references.', 'Vivix: los fotogramas inicial/final no se pueden combinar con referencias de imagen, audio o vídeo.'],
  image: ['Vivix A1 braucht ein Bild an Startbild oder Bilder.', 'Vivix A1 needs an image on First frame or Images.', 'Vivix A1 necesita una imagen en Fotograma inicial o Imágenes.'],
  audio: ['Vivix A1 braucht Ton am Audio-Eingang.', 'Vivix A1 needs audio on the Audio input.', 'Vivix A1 necesita sonido en la entrada Audio.'],
  resolution: ['Vivix A1 unterstützt nur 720p oder 480p. Bitte die Auflösung ändern.', 'Vivix A1 supports only 720p or 480p. Change the resolution.', 'Vivix A1 solo admite 720p o 480p. Cambia la resolución.'],
  ratio: ['Vivix A1 unterstützt hier nur 16:9 oder 9:16.', 'Vivix A1 supports only 16:9 or 9:16 here.', 'Vivix A1 solo admite aquí 16:9 o 9:16.'],
  prompt: ['Vivix: Bitte einen Prompt schreiben oder verbinden.', 'Vivix: write or connect a prompt.', 'Vivix: escribe o conecta un prompt.'],
  limits: ['Vivix: Zu viele Referenzen oder ungültige Parameter.', 'Vivix: too many references or invalid parameters.', 'Vivix: demasiadas referencias o parámetros no válidos.'],
  duration: ['Vivix: Jede Audio-/Videoreferenz braucht eine messbare Dauer bis 15 s, insgesamt je Medientyp höchstens 20 s.', 'Vivix: each audio/video reference needs a measurable duration of at most 15 s, at most 20 s total per media type.', 'Vivix: cada referencia de audio/vídeo debe tener una duración medible de hasta 15 s y un máximo de 20 s por tipo.'],
  fileSize: ['Vivix: Datei leer oder zu gross. Bild/Audio höchstens 10 MB, Video höchstens 20 MB.', 'Vivix: file empty or too large. Image/audio at most 10 MB, video at most 20 MB.', 'Vivix: archivo vacío o demasiado grande. Imagen/audio hasta 10 MB, vídeo hasta 20 MB.'],
  ownership: ['Vivix: Das Asset gehört zu einem anderen Workflow.', 'Vivix: asset belongs to another workflow.', 'Vivix: el archivo pertenece a otro flujo.'],
  assetType: ['Vivix: Der Medientyp passt nicht zum Eingang.', 'Vivix: media type does not match the input.', 'Vivix: el tipo de medio no coincide con la entrada.'],
  ffprobe: ['Vivix: ffprobe wird zum Prüfen der Referenzdauern benötigt.', 'Vivix: ffprobe is required to check reference durations.', 'Vivix: se necesita ffprobe para comprobar la duración de las referencias.'],
  ffmpeg: ['Vivix A1: ffmpeg und ffprobe werden zum Speichern als MP4 benötigt.', 'Vivix A1: ffmpeg and ffprobe are required to save MP4.', 'Vivix A1: se necesitan ffmpeg y ffprobe para guardar MP4.'],
  frameHint: ['Vivix A1: Startbild ideal 1280×672 oder 672×1280. Verwendet das erste Bild und die erste Audiodatei; weitere Eingänge werden ausgelassen.', 'Vivix A1: ideal first frame 1280×672 or 672×1280. Uses the first image and first audio file; other inputs are omitted.', 'Vivix A1: imagen inicial ideal de 1280×672 o 672×1280. Usa la primera imagen y el primer audio; se omiten las demás entradas.']
};
function message(key, lang) { return MESSAGES[key][lang === 'de' ? 0 : lang === 'es' ? 2 : 1]; }
function apiError(code, detail, lang) {
  const key = ({ 10001: 'key', 10003: 'invalidKey', 10004: 'funds', 10005: 'funds', 10008: 'busy', 10012: 'blocked', 10010: 'model', 20011: 'model', 20019: 'model', 20023: 'model', 20004: 'parameter', 20016: 'parameter', 30004: 'parameter', 20005: 'notFound', 20008: 'media', 30001: 'moderation', 30009: 'moderation', 30006: 'busy', 30008: 'busy', 50003: 'busy' })[code];
  return Object.assign(new Error(key ? `${message(key, lang)} (${code})` : `Vivix: ${code} ${detail || ''}`.trim()), { code });
}
function allowedUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') ||
      !['vivix.ai', 'vivi-x.ai'].some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))) {
    throw new Error('Vivix: download host is not allowed');
  }
  return url.href;
}
function createClient({ env = process.env, fetchImpl = (...args) => global.fetch(...args), sleep = (ms, signal) => delay(ms, undefined, { signal }), pollMs = 5000, timeoutMs = 30 * 60 * 1000, runProcess = media.runProcess, binaries = media.binaries } = {}) {
  const hasKey = () => Boolean(String(env.VIVIX_API_KEY || '').trim());
  const requestSignal = (signal) => signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000);
  async function request(route, { body, signal, lang } = {}) {
    if (!hasKey()) throw Object.assign(new Error(message('key', lang)), { code: 'VIVIX_KEY_MISSING' });
    const multipart = body instanceof FormData;
    const res = await fetchImpl(`${BASE}${route}`, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: requestSignal(signal),
      headers: { Authorization: `Bearer ${String(env.VIVIX_API_KEY).trim()}`, ...(body !== undefined && !multipart ? { 'Content-Type': 'application/json' } : {}) },
      ...(body === undefined ? {} : { body: multipart ? body : JSON.stringify(body) })
    });
    if (res.redirected) { await res.body?.cancel(); throw new Error('Vivix: API redirect refused'); }
    let envelope;
    try { envelope = JSON.parse((await boundedBody(res, 2 * 1024 * 1024)).toString('utf8')); }
    catch (err) { signal?.throwIfAborted(); throw new Error(`Vivix: invalid API response (${res.status}): ${err.message}`); }
    if (!res.ok || envelope.code !== 0) throw apiError(envelope.code ?? res.status, envelope.message, lang);
    if (envelope.data?.error_code) throw apiError(envelope.data.error_code, envelope.data.message, lang);
    return envelope.data;
  }
  async function upload(kind, file, options = {}) {
    const mime = MIME[kind]?.[path.extname(file).toLowerCase()];
    if (!mime) throw apiError(20008, '', options.lang);
    const size = (await fs.stat(file)).size;
    if (!size || size > LIMITS[kind]) throw new Error(message('fileSize', options.lang));
    options.signal?.throwIfAborted();
    const form = new FormData();
    form.append('file', new Blob([await fs.readFile(file)], { type: mime }), path.basename(file));
    const data = await request(`/v1/files/${kind === 'image' ? 'images' : kind === 'audio' ? 'audios' : 'videos'}`, { ...options, body: form });
    if (!data?.url) throw new Error('Vivix: upload response has no URL');
    return allowedUrl(data.url);
  }
  async function generate(body, { signal, lang, onJob = async () => {} } = {}) {
    // One clock covers submission and all polling requests, including a stalled request or injected sleep.
    const deadline = AbortSignal.timeout(timeoutMs);
    const overall = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const avatar = body.model === 'vivix-a1';
    const route = avatar ? '/v1/videos/generations' : '/v1/videos/jobs';
    try {
      const data = await request(route, { body, signal: overall, lang });
      const accepted = avatar ? data : (data?.results?.[0] || data?.jobs?.[0]);
      const id = avatar ? accepted?.video_id : accepted?.job_id;
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(id)) throw new Error('Vivix: response has no valid job ID');
      await onJob({ ...accepted, id });
      while (true) {
        overall.throwIfAborted();
        const result = await request(`${route}/${encodeURIComponent(id)}`, { signal: overall, lang });
        const job = avatar ? (Array.isArray(result?.items) ? result.items.find((item) => item.video_id === id) : result) : result;
        if (job && (avatar ? job.video_id : job.job_id) && (avatar ? job.video_id : job.job_id) !== id) throw new Error('Vivix: job ID mismatch');
        if (job?.status === 'succeeded') {
          if (!(avatar ? job.playback_url : job.video_url)) throw new Error('Vivix: completed job has no video URL');
          const complete = { ...job, id };
          await onJob(complete);
          return complete;
        }
        if (job && !['queued', 'processing', ...(avatar ? ['ready'] : [])].includes(job.status)) {
          const code = job.error?.code || job.status;
          throw Object.assign(new Error(`${message('failed', lang)}: ${code}${job.watch_error ? ` (${job.watch_error})` : ''}`), { code });
        }
        await sleep(pollMs, overall);
      }
    } catch (err) {
      signal?.throwIfAborted();
      if (deadline.aborted) throw Object.assign(new Error(message('timeout', lang)), { code: 'VIVIX_TIMEOUT' });
      throw err;
    }
  }
  async function download(url, file, { signal, budget = { bytes: 0 }, max = MAX_DOWNLOAD_BYTES } = {}) {
    const res = await fetchImpl(allowedUrl(url), { redirect: 'error', signal: requestSignal(signal) });
    if (!res.ok || res.redirected) { await res.body?.cancel(); throw new Error(`Vivix: download failed or redirected (${res.status})`); }
    if (res.url) allowedUrl(res.url);
    if (Number(res.headers.get('content-length')) > Math.min(max, MAX_DOWNLOAD_BYTES - budget.bytes)) {
      await res.body?.cancel(); throw new Error('Vivix: download exceeds size limit');
    }
    let bytes = 0;
    try {
      const handle = await fs.open(file, 'w');
      try {
        for await (const chunk of res.body || []) {
          signal?.throwIfAborted();
          bytes += chunk.length;
          budget.bytes += chunk.length;
          if (bytes > max || budget.bytes > MAX_DOWNLOAD_BYTES) throw new Error('Vivix: download exceeds size limit');
          await handle.writeFile(chunk);
        }
        if (!bytes) throw new Error('Vivix: empty download');
      } finally { await handle.close(); }
    } catch (err) { await fs.rm(file, { force: true }); throw err; }
    return file;
  }
  async function remux(url, file, { signal, lang } = {}) {
    const { ffmpeg: command, ffprobe } = binaries();
    if (!command || !ffprobe) throw new Error(message('ffmpeg', lang));
    // Fetch and rewrite the complete HLS graph locally. ffmpeg never follows unchecked segment/key URLs or redirects.
    const budget = { bytes: 0 };
    const cache = new Map();
    let count = 0;
    async function local(value, playlist = false, depth = 0) {
      const remote = allowedUrl(value);
      if (depth > 5 || count >= 10000) throw new Error('Vivix: HLS graph exceeds limits');
      if (cache.has(remote)) return cache.get(remote);
      // Keep recognised segment extensions: recent ffmpeg versions reject .bin media segments.
      const suffix = path.extname(new URL(remote).pathname).toLowerCase();
      const ext = ['.ts', '.m4s', '.mp4', '.aac', '.mp3', '.ac3', '.ec3', '.vtt', '.key'].includes(suffix) ? suffix : '.ts';
      const name = `hls-${count++}${playlist ? '.m3u8' : ext}`;
      cache.set(remote, name);
      const target = path.join(path.dirname(file), name);
      await download(remote, target, { signal, budget, ...(playlist ? { max: 2 * 1024 * 1024 } : {}) });
      if (playlist) {
        const source = await fs.readFile(target, 'utf8');
        if (!source.startsWith('#EXTM3U') || /\{\$|#EXT-X-(?:DEFINE|CONTENT-STEERING)/.test(source)) throw new Error('Vivix: unsupported HLS playlist');
        const lines = [];
        let variant = false;
        for (const line of source.split(/\r?\n/)) {
          let rewritten = line;
          if (line.trim() && !line.startsWith('#')) {
            const next = new URL(line.trim(), remote).href;
            rewritten = await local(next, variant || /\.m3u8(?:[?#]|$)/i.test(next), depth + 1);
            variant = false;
          } else {
            // URI attributes cover encryption keys, init maps and alternate audio/video playlists.
            const re = /\bURI="([^"]*)"/g;
            let end = 0;
            rewritten = '';
            for (const match of line.matchAll(re)) {
              const name = await local(new URL(match[1], remote).href, /^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF):/.test(line), depth + 1);
              rewritten += line.slice(end, match.index) + `URI="${name}"`;
              end = match.index + match[0].length;
            }
            rewritten += line.slice(end);
            if ((line.match(/\bURI=/g) || []).length !== (line.match(/\bURI="[^"]*"/g) || []).length) throw new Error('Vivix: unsupported HLS URI');
            if (/#EXT-X-STREAM-INF:/.test(line)) variant = true;
          }
          lines.push(rewritten);
        }
        await fs.writeFile(target, lines.join('\n'));
      }
      return name;
    }
    const playlist = path.join(path.dirname(file), await local(url, true));
    const { stdout } = await runProcess(ffprobe, ['-v', 'error', '-protocol_whitelist', 'file,crypto', '-allowed_extensions', 'ALL', '-show_streams', '-of', 'json', playlist], { signal, timeoutMs: 30000 });
    const aac = JSON.parse(stdout).streams?.some((stream) => stream.codec_type === 'audio' && stream.codec_name === 'aac');
    const args = ['-y', '-v', 'error', '-protocol_whitelist', 'file,crypto', '-allowed_extensions', 'ALL', '-i', playlist, '-c', 'copy', ...(aac ? ['-bsf:a', 'aac_adtstoasc'] : []), '-fs', String(MAX_DOWNLOAD_BYTES), '-movflags', '+faststart', file];
    await runProcess(command, args, { signal, timeoutMs });
    const size = (await fs.stat(file)).size;
    if (!size || size >= MAX_DOWNLOAD_BYTES - 1024 * 1024) throw new Error('Vivix: remux output empty or exceeds size limit');
    return file;
  }
  return { hasKey, upload, generate, download, remux };
}
module.exports = { createClient, allowedUrl, message, apiError, MIME, LIMITS, MAX_DOWNLOAD_BYTES };
