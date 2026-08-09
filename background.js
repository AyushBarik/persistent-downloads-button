// Background service worker: installs the in-page drop catcher and delivers a
// downloaded file into a page when a row is dropped on it.

const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

// Recent downloads are read and base64'd ahead of time so delivery is
// instant. Bounded so a folder of large files can't balloon worker memory.
const MAX_ITEMS = 50;
const PREFETCH_FILE_LIMIT = 20 * 1024 * 1024;
const PREFETCH_TOTAL_BUDGET = 200 * 1024 * 1024;
const encodedCache = new Map(); // downloadId -> {name, mime, base64, bytes}
let cachedBytes = 0;

const MIME_BY_EXT = {
  pdf: 'application/pdf',
  zip: 'application/zip',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jfif: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  heic: 'image/heic',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  svg: 'image/svg+xml',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  aac: 'audio/aac',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  xml: 'application/xml',
  html: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  rtf: 'application/rtf',
  epub: 'application/epub+zip',
  gz: 'application/gzip',
  '7z': 'application/x-7z-compressed',
  rar: 'application/vnd.rar',
  tar: 'application/x-tar',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
};

// Preferred filename extension when we have to invent one after sniffing.
const EXT_BY_MIME = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/heic': 'heic',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
  'image/x-icon': 'ico',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'application/gzip': 'gz',
  'application/x-7z-compressed': '7z',
  'application/vnd.rar': 'rar',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
};

// Identify a file by its magic bytes. Extensions lie surprisingly often —
// images saved from the web come down as .jfif, .avif, or with no extension
// at all — and sites like Claude/ChatGPT reject application/octet-stream, so
// when the extension is unknown the contents are the better witness.
function sniffMime(bytes) {
  const ascii = (offset, str) => {
    for (let i = 0; i < str.length; i++) {
      if (bytes[offset + i] !== str.charCodeAt(i)) return false;
    }
    return true;
  };
  if (bytes.length < 12) return null;

  if (bytes[0] === 0x89 && ascii(1, 'PNG')) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return 'image/jpeg';
  if (ascii(0, 'GIF8')) return 'image/gif';
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp';
  if (ascii(0, 'RIFF') && ascii(8, 'WAVE')) return 'audio/wav';
  if (ascii(0, 'BM')) return 'image/bmp';
  if (ascii(0, 'II*\0') || ascii(0, 'MM\0*')) return 'image/tiff';
  if (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0)
    return 'image/x-icon';
  if (ascii(0, '%PDF')) return 'application/pdf';
  if (ascii(0, 'PK\x03\x04')) return 'application/zip';
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return 'application/gzip';
  if (ascii(0, '7z\xbc\xaf')) return 'application/x-7z-compressed';
  if (ascii(0, 'Rar!')) return 'application/vnd.rar';
  if (ascii(0, 'ID3') || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0))
    return 'audio/mpeg';
  if (ascii(0, 'OggS')) return 'audio/ogg';
  if (ascii(0, 'fLaC')) return 'audio/flac';
  // EBML container: WebM (or Matroska; video/webm is the safer web guess).
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3)
    return 'video/webm';
  // ISO base media container ("....ftypXXXX"): brand tells the family apart.
  if (ascii(4, 'ftyp')) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (brand.startsWith('qt')) return 'video/quicktime';
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand))
      return 'image/heic';
    if (brand === 'M4A ') return 'audio/mp4';
    return 'video/mp4';
  }
  return null;
}

// The dragged download lives in storage.session so it survives worker
// restarts mid-drag. A page only reports that a drop happened, never which
// file to deliver. The window is short: a drag lasts seconds, and a stale
// token would let an abandoned drag deliver its file into a later drop.
const DRAG_TTL_MS = 30_000;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;

  if (msg.type === 'fdbArmTab') {
    armTab(msg.tabId);
    warmCache().catch(() => {});
    return;
  }

  // Popup's upload button. The id comes from the extension's own popup, not
  // from a page, so it needs no drag to authorize it.
  if (msg.type === 'fdbUpload') {
    deliverFile(msg.downloadId, msg.tabId)
      .then(sendResponse)
      .catch((e) => {
        console.error('upload failed:', e);
        sendResponse({ ok: false, error: String(e) });
      });
    return true; // async response
  }

  if (msg.type === 'fdbDrop' && sender.tab) {
    (async () => {
      const { fdbPendingDrag: drag } =
        await chrome.storage.session.get('fdbPendingDrag');
      if (!drag || Date.now() - drag.at > DRAG_TTL_MS) {
        return { ok: false, error: 'no drag in progress' };
      }
      const outcome = await deliverFile(
        drag.downloadId,
        sender.tab.id,
        msg.x,
        msg.y,
        sender.frameId
      );
      // The drop consumes the drag whether or not delivery worked; a token
      // left behind would ride along on the next unrelated drop.
      await chrome.storage.session.remove('fdbPendingDrag');
      return outcome;
    })()
      .then(sendResponse)
      .catch((e) => {
        console.error('drag-drop delivery failed:', e);
        sendResponse({ ok: false, error: String(e) });
      });
    return true; // async response
  }
});

// Arms every frame in a tab: the drop catcher, plus a shim that stops a page
// from swallowing our drop before the catcher sees it. All frames, because
// the drop can land inside an iframe.
function armTab(tabId) {
  const inject = (options) =>
    chrome.scripting
      .executeScript({
        target: { tabId, allFrames: true },
        // Without this, Chrome queues the injection until the page finishes
        // parsing, and a drop on a still-loading page is silently lost.
        injectImmediately: true,
        ...options,
      })
      .catch(() => {}); // page where scripts can't be injected

  inject({ func: installDropCatcher });
  inject({ func: installPropagationShim, world: 'MAIN' });
}

// Injected into the page's MAIN world. Capture-phase listeners run in
// registration order, so a page that registered before us — every page that
// finished loading before the popup was opened — can call
// stopImmediatePropagation on the drop and the catcher never runs. Ignore
// those calls for our own drags only; every other event behaves normally.
function installPropagationShim() {
  if (window.__fdbShimInstalled) return;
  window.__fdbShimInstalled = true;
  const TYPE = 'application/x-fdb-download-id';
  const isOurs = (e) => {
    try {
      return !!(
        e &&
        e.dataTransfer &&
        Array.from(e.dataTransfer.types || []).includes(TYPE)
      );
    } catch {
      return false;
    }
  };
  for (const name of ['stopImmediatePropagation', 'stopPropagation']) {
    const original = Event.prototype[name];
    try {
      Object.defineProperty(Event.prototype, name, {
        configurable: true,
        writable: true,
        value: function () {
          if (isOurs(this)) return;
          return original.apply(this, arguments);
        },
      });
    } catch {
      // Frozen prototype: leave the page exactly as it was.
    }
  }
}

// Injected into the page (isolated world). Reports a drop carrying the
// extension's drag type to the worker, which delivers whichever download the
// popup said was being dragged. The marker type only decides whether to
// intercept the drop; it never names a file, so a page setting it on its own
// drags gains nothing.
function installDropCatcher() {
  if (window.__fdbCatcherInstalled) return;
  window.__fdbCatcherInstalled = true;
  const TYPE = 'application/x-fdb-download-id';
  const isOurs = (e) =>
    e.isTrusted &&
    e.dataTransfer &&
    Array.from(e.dataTransfer.types || []).includes(TYPE);

  window.addEventListener(
    'dragover',
    (e) => {
      if (!isOurs(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    },
    true
  );

  window.addEventListener(
    'drop',
    (e) => {
      if (!isOurs(e)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      chrome.runtime.sendMessage({
        type: 'fdbDrop',
        x: e.clientX,
        y: e.clientY,
      });
    },
    true
  );
}

// x/y default to null (not undefined) because executeScript args must be
// JSON-serializable; pageReceiveFile centres the drop when they're null.
// frameId names the frame to deliver into; a drop knows its own frame, the
// popup's upload button doesn't and has one picked for it.
async function deliverFile(downloadId, tabId, x = null, y = null, frameId = null) {
  const [item] = await chrome.downloads.search({ id: downloadId });
  if (!item || !item.filename) return { ok: false, error: 'download not found' };

  // Cached bytes are only good while the file is still there — otherwise
  // deleting a file and uploading it would deliver the copy in memory.
  let encoded = encodedCache.get(downloadId);
  if (encoded && !(await stillOnDisk(item.filename))) {
    forgetCached(downloadId);
    encoded = null;
  }
  if (!encoded) {
    encoded = await encodeDownload(item);
    if (encoded.error) return { ok: false, error: encoded.error };
  }
  const { name, mime, base64 } = encoded;

  const target = frameId != null ? frameId : await pickFrame(tabId);
  const results = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [target] },
    world: 'MAIN',
    func: pageReceiveFile,
    args: [base64, name, mime, x, y],
  });
  return (results && results[0] && results[0].result) || { ok: false };
}

// Cheap existence check: one byte, so validating the cache costs nothing
// near a full read. A missing file makes fetch reject.
async function stillOnDisk(filename) {
  try {
    await fetch(toFileUrl(filename), { headers: { Range: 'bytes=0-0' } });
    return true;
  } catch {
    return false;
  }
}

// Read a download and get it upload-ready: identify the type and base64 it.
// Returns {error} instead of throwing so callers can report a reason.
async function encodeDownload(item, retry = true) {
  let name = item.filename.split(/[\\/]/).pop();
  const ext = name.split('.').pop().toLowerCase();

  let blob;
  try {
    blob = await fetchFileBlob(item.filename, retry);
  } catch {
    return { error: 'could not read file from disk' };
  }
  if (blob.size > MAX_UPLOAD_BYTES) return { error: 'too large' };
  const bytes = new Uint8Array(await blob.arrayBuffer());

  // Trust a known extension first; otherwise identify the file by content so
  // it isn't delivered as octet-stream (which upload sites reject). If the
  // name had no usable extension, give it the sniffed type's extension too —
  // many sites validate the filename as well as the MIME type.
  const extMime = MIME_BY_EXT[ext];
  const sniffed = extMime ? null : sniffMime(bytes);
  const mime = extMime || sniffed || 'application/octet-stream';
  if (sniffed && EXT_BY_MIME[sniffed]) name += '.' + EXT_BY_MIME[sniffed];

  return { name, mime, base64: bytesToBase64(bytes), bytes: blob.size };
}

// Warm the cache when the popup opens so a drop or an upload doesn't wait on
// a disk read. It lives in the worker, not the popup, because the popup is
// destroyed the moment a drag leaves it — a cache there would never survive
// to serve the drop it was meant to speed up.
async function warmCache() {
  const items = await chrome.downloads.search({
    orderBy: ['-startTime'],
    limit: MAX_ITEMS,
  });
  for (const item of items) {
    if (item.state !== 'complete' || item.exists === false || !item.filename) continue;
    if (encodedCache.has(item.id)) continue;
    const size = item.fileSize > 0 ? item.fileSize : item.totalBytes;
    if (size > PREFETCH_FILE_LIMIT) continue;
    if (cachedBytes + size > PREFETCH_TOTAL_BUDGET) break;
    // Prefetching is opportunistic, so it neither retries nor pushes on after
    // a failure: with file access off every read fails, and retrying each of
    // them logs hundreds of blocked-load errors. Delivery reads on demand and
    // retries there, where a briefly locked file is worth waiting for.
    const encoded = await encodeDownload(item, false);
    if (encoded.error) break;
    encodedCache.set(item.id, encoded);
    cachedBytes += encoded.bytes;
  }
}

function forgetCached(downloadId) {
  const entry = encodedCache.get(downloadId);
  if (!entry) return;
  cachedBytes -= entry.bytes;
  encodedCache.delete(downloadId);
}

// A file that changed or was erased must not be served from the cache.
chrome.downloads.onChanged.addListener((delta) => forgetCached(delta.id));
chrome.downloads.onErased.addListener((id) => forgetCached(id));

// Which frame should take the file when no drop named one? The top frame if
// it has an input, otherwise the largest subframe that does — some sites put
// the whole upload widget in an iframe. Delivering into every frame at once
// would attach the file twice on pages that have several.
async function pickFrame(tabId) {
  let probes;
  try {
    probes = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: 'MAIN',
      func: () => ({
        hasInput: !!document.querySelector('input[type="file"]:not([disabled])'),
        area: window.innerWidth * window.innerHeight,
      }),
    });
  } catch {
    return 0;
  }
  const top = probes.find((p) => p.frameId === 0);
  if (top && top.result && top.result.hasInput) return 0;
  const best = probes
    .filter((p) => p.frameId !== 0 && p.result && p.result.hasInput)
    .sort((a, b) => b.result.area - a.result.area)[0];
  // No input anywhere: the top frame still gets the synthetic-drop path.
  return best ? best.frameId : 0;
}

// A freshly completed download can briefly be locked (e.g. antivirus
// scanning it) before it's actually readable, so retry a few times with
// backoff before giving up.
async function fetchFileBlob(filename, retry = true) {
  const RETRY_DELAYS_MS = retry ? [150, 400, 800] : [];
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await fetch(toFileUrl(filename));
      return await r.blob();
    } catch (e) {
      if (attempt >= RETRY_DELAYS_MS.length) throw e;
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
    }
  }
}

// Base64-encode in chunks (FileReader is unavailable in workers).
function bytesToBase64(bytes) {
  const parts = [];
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK)));
  }
  return btoa(parts.join(''));
}

function toFileUrl(path) {
  const normalized = path.replace(/\\/g, '/');
  const prefix = normalized.startsWith('/') ? 'file://' : 'file:///';
  return prefix + normalized.split('/').map(encodeURIComponent).join('/');
}

// Injected into the target page (MAIN world). Rebuilds the File and hands it
// to a file input if one exists, otherwise dispatches a drop event at the
// drop position.
async function pageReceiveFile(base64, name, mime, dropX, dropY) {
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const file = new File([bytes], name, { type: mime });

    const dt = new DataTransfer();
    dt.items.add(file);

    // A file input is the only delivery the page can't lie about: the drop
    // event reports `defaultPrevented` even on sites that block default
    // drops without accepting the file, so it is tried last.
    //
    // Pick by `accept`, not by DOM order or visibility. ChatGPT hides its
    // real input (`offsetParent` null) behind two 1x1 `accept="image/*"`
    // decoys, so choosing the first visible one sends every non-image into
    // an images-only input and the upload comes back rejected.
    const fits = (el) => {
      const accept = (el.getAttribute('accept') || '').trim();
      if (!accept) return true;
      const ext = '.' + name.split('.').pop().toLowerCase();
      return accept
        .split(',')
        .map((r) => r.trim().toLowerCase())
        .some(
          (r) =>
            r === '*/*' ||
            r === ext ||
            r === ext.slice(1) ||
            r === mime ||
            (r.endsWith('/*') && mime.startsWith(r.slice(0, -1)))
        );
    };
    const findInputs = () => {
      const found = [];
      (function walk(root) {
        for (const el of root.querySelectorAll('*')) {
          if (el.tagName === 'INPUT' && el.type === 'file') found.push(el);
          if (el.shadowRoot) walk(el.shadowRoot);
        }
      })(document);
      return found.filter((el) => !el.disabled && fits(el));
    };

    // Chrome refuses the assignment outright when the file does not match the
    // input's `accept`, which is the one honest failure signal here. It has to
    // be read before the events fire: a page that reads the input clears it,
    // and checking afterwards reports a delivered file as failed — which then
    // sends it a second time and trips the site's duplicate-upload guard.
    const deliverTo = (input) => {
      input.files = dt.files;
      if (input.files.length === 0) return false;
      input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      return true;
    };

    let inputs = findInputs();
    let input = inputs.find((el) => el.offsetParent) || inputs[0];
    if (input && deliverTo(input)) return { ok: true, method: 'input' };

    // Gemini builds its input only when the attach menu opens, so with the
    // composer idle there is no input in the document at all. Open it and
    // look again. Only reached when the page exposes no usable input.
    if (!input) {
      const opener = Array.from(
        document.querySelectorAll('button,[role="button"]')
      ).find((b) =>
        /attach|upload|add file|add photo|insert file/i.test(
          (b.getAttribute('aria-label') || '') + ' ' + (b.title || '')
        )
      );
      if (opener) {
        opener.click();
        // The menu renders a frame or two later; poll rather than guess.
        for (let i = 0; i < 20 && !input; i++) {
          await new Promise((r) => setTimeout(r, 50));
          inputs = findInputs();
          input = inputs.find((el) => el.offsetParent) || inputs[0];
        }
        if (input && deliverTo(input)) return { ok: true, method: 'input-menu' };
      }
    }

    // No input anywhere: fall back to the page's drop handler. Only the drop
    // itself — dragenter/dragover raise a "drop file here" overlay that, with
    // no real drag behind it, nothing takes back down.
    const x = dropX != null ? dropX : Math.floor(window.innerWidth / 2);
    const y = dropY != null ? dropY : Math.floor(window.innerHeight / 2);
    const target =
      document.elementFromPoint(x, y) ||
      (document.activeElement && document.activeElement !== document.body
        ? document.activeElement
        : document.body);

    const drop = new DragEvent('drop', {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: x,
      clientY: y,
      dataTransfer: dt,
    });
    target.dispatchEvent(drop);
    if (drop.defaultPrevented) return { ok: true, method: 'drop' };

    return { ok: false, error: 'no file input found and drop not handled' };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
}
