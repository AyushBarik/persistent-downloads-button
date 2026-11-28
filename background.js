// Background service worker: installs the in-page drop catcher and delivers a
// downloaded file into a page when a row is dropped on it.

const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

// Bytes per streamed message. A multiple of 3, so every chunk base64-encodes
// with no padding and they can be decoded one at a time.
const STREAM_CHUNK_BYTES = 3 * 1024 * 1024;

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
  heif: 'image/heif',
  opus: 'audio/ogg',
  '3gp': 'video/3gpp',
  tgz: 'application/gzip',
  docm: 'application/vnd.ms-word.document.macroenabled.12',
  xlsm: 'application/vnd.ms-excel.sheet.macroenabled.12',
  pptm: 'application/vnd.ms-powerpoint.presentation.macroenabled.12',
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
  // "BM" alone also opens plenty of text; a real header's reserved bytes are 0.
  if (ascii(0, 'BM') && !bytes[6] && !bytes[7] && !bytes[8] && !bytes[9])
    return 'image/bmp';
  if (ascii(0, 'II*\0') || ascii(0, 'MM\0*')) return 'image/tiff';
  if (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0)
    return 'image/x-icon';
  if (ascii(0, '%PDF')) return 'application/pdf';
  if (ascii(0, 'PK\x03\x04')) return 'application/zip';
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return 'application/gzip';
  if (ascii(0, '7z\xbc\xaf')) return 'application/x-7z-compressed';
  if (ascii(0, 'Rar!')) return 'application/vnd.rar';
  // FF FE is a UTF-16 byte-order mark, not an MPEG frame.
  if (
    ascii(0, 'ID3') ||
    (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 && bytes[1] !== 0xfe)
  )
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

// What the user is told when a delivery fails, in the popup or on the page.
const USER_MESSAGES = {
  'too large': 'File too large (200 MB max)',
  'could not read file from disk': 'Could not read file from disk',
  'download not found': 'That download is no longer in history',
  'cannot access page': "Can't upload on this page",
  'not accepted': "This page didn't accept the file",
};

const withMessage = (outcome) =>
  outcome.ok ? outcome : { ...outcome, message: USER_MESSAGES[outcome.error] };

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;

  // Only the extension's own pages may arm a tab or name a file to upload;
  // the injected catcher shares this channel and gets fdbDrop alone.
  const fromExtensionPage = sender.origin === self.location.origin;

  if (msg.type === 'fdbArmTab') {
    if (!fromExtensionPage) return;
    armTab(msg.tabId);
    eraseDragLeftovers().catch(() => {});
    return;
  }

  // Popup's upload button. The id comes from the extension's own popup, not
  // from a page, so it needs no drag to authorize it.
  if (msg.type === 'fdbUpload') {
    if (!fromExtensionPage) return;
    deliverFile(msg.downloadId, msg.tabId)
      .then((outcome) => sendResponse(withMessage(outcome)))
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
      return withMessage(outcome);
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

  // Updating or reloading the extension leaves this listener registered on
  // every page that was already open, in a world whose extension context is
  // gone. Chrome still runs it, and it still runs first — ahead of the
  // replacement injected into the new world — so a dead copy would swallow the
  // drop and then die on sendMessage, losing the file silently. Go inert
  // instead and let the live copy take the event.
  const alive = () => {
    try {
      return !!(chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  };

  // Chrome decides whether a drop may happen from whatever dropEffect survives
  // to the end of dispatch. Sites that reject drags carrying no Files entry —
  // ours carries only the marker — assign 'none' from their own handler, which
  // lands after the capture pass and cancels the drop with no event to show for
  // it. So claim the drag twice: first, so a page that stops propagation still
  // sees it accepted, and last, where nothing can overrule it.
  const accept = (e) => {
    if (!isOurs(e) || !alive()) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };
  window.addEventListener('dragover', accept, true);
  window.addEventListener('dragover', accept, false);

  window.addEventListener(
    'drop',
    (e) => {
      if (!isOurs(e) || !alive()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      chrome.runtime
        .sendMessage({ type: 'fdbDrop', x: e.clientX, y: e.clientY })
        .then((outcome) => {
          if (outcome && !outcome.ok && outcome.message) toast(outcome.message);
        })
        .catch(() => {});
    },
    true
  );

  // A failed drag has no popup left to report into, so say it on the page.
  const toast = (text) => {
    const host = document.createElement('div');
    host.setAttribute('data-fdb-toast', text);
    host.style.cssText =
      'all:initial;position:fixed;z-index:2147483647;left:50%;bottom:24px;transform:translateX(-50%);pointer-events:none';
    const box = document.createElement('div');
    box.textContent = text;
    box.style.cssText =
      'font:13px/1.4 system-ui,sans-serif;color:#fff;background:#202124;padding:10px 14px;border-radius:8px;box-shadow:0 2px 10px rgba(0,0,0,.3);max-width:80vw';
    host.attachShadow({ mode: 'closed' }).appendChild(box);
    document.documentElement.appendChild(host);
    setTimeout(() => host.remove(), 4000);
  };
}

// x/y default to null (not undefined) because executeScript args must be
// JSON-serializable; pageReceiveFile centres the drop when they're null.
// frameId names the frame to deliver into; a drop knows its own frame, the
// popup's upload button doesn't and has one picked for it.
async function deliverFile(downloadId, tabId, x = null, y = null, frameId = null) {
  const [item] = await chrome.downloads.search({ id: downloadId });
  if (!item || !item.filename) return { ok: false, error: 'download not found' };

  const size = item.fileSize > 0 ? item.fileSize : item.totalBytes;
  if (size > MAX_UPLOAD_BYTES) return { ok: false, error: 'too large' };

  const file = await readDownload(item);
  if (file.error) return { ok: false, error: file.error };

  const frame = frameId != null ? frameId : await pickFrame(tabId);
  const receive = async (key, base64) => {
    const results = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frame] },
      world: 'MAIN',
      func: pageReceiveFile,
      args: [key, base64, file.name, file.mime, x, y],
    });
    return (results && results[0] && results[0].result) || { ok: false };
  };

  try {
    // Streaming is several times faster than passing the file as one script
    // argument, but it has more parts to go wrong; the single argument is
    // slower and always works, so it stands behind the stream.
    let outcome = null;
    try {
      const key = crypto.randomUUID();
      await streamToFrame(file, tabId, frame, key);
      outcome = await receive(key, null);
    } catch (e) {
      console.warn('stream failed, sending whole file:', e);
    }
    if (!outcome || outcome.error === 'handover failed') {
      outcome = await receive(null, toBase64(file.bytes));
    }
    return outcome;
  } catch (e) {
    console.error('injection failed:', e);
    return { ok: false, error: 'cannot access page' };
  }
}

// Sends the file into the frame's isolated world in pieces and resolves once
// it has been reassembled there, waiting for pageReceiveFile to collect it.
async function streamToFrame(file, tabId, frameId, key) {
  await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    func: installStreamReceiver,
    args: [key],
  });
  const port = chrome.tabs.connect(tabId, { name: key, frameId });
  try {
    const ready = new Promise((resolve, reject) => {
      port.onMessage.addListener((m) =>
        m && m.ready ? resolve() : reject(new Error((m && m.error) || 'receiver failed'))
      );
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        reject(new Error('receiver disconnected'));
      });
      setTimeout(() => reject(new Error('receiver timed out')), 30_000);
    });
    ready.catch(() => {});
    for (let i = 0; i < file.bytes.length; i += STREAM_CHUNK_BYTES) {
      port.postMessage({
        chunk: toBase64(file.bytes.subarray(i, i + STREAM_CHUNK_BYTES)),
      });
    }
    port.postMessage({ done: true, name: file.name, mime: file.mime });
    await ready;
  } finally {
    port.disconnect();
  }
}

// Injected into the frame (isolated world). Collects the streamed chunks into
// a File, then gives it to pageReceiveFile when that asks for it by key.
function installStreamReceiver(key) {
  const decode = (base64) => {
    if (Uint8Array.fromBase64) return Uint8Array.fromBase64(base64);
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  };
  const onConnect = (port) => {
    if (port.name !== key) return;
    chrome.runtime.onConnect.removeListener(onConnect);
    const parts = [];
    port.onMessage.addListener((m) => {
      try {
        if (m.chunk) {
          parts.push(decode(m.chunk));
          return;
        }
        if (!m.done) return;
        const file = new File(parts, m.name, { type: m.mime });
        const onWant = (e) => {
          if (e.source !== window || !e.data || e.data.fdbWant !== key) return;
          window.removeEventListener('message', onWant);
          window.postMessage({ fdbFile: key, file }, '*');
        };
        window.addEventListener('message', onWant);
        setTimeout(() => window.removeEventListener('message', onWant), 60_000);
        port.postMessage({ ready: true });
      } catch (e) {
        port.postMessage({ error: String(e) });
      }
    });
  };
  chrome.runtime.onConnect.addListener(onConnect);
  setTimeout(() => chrome.runtime.onConnect.removeListener(onConnect), 60_000);
}

// Read a download and identify its type. Returns {error} instead of throwing
// so callers can report a reason.
async function readDownload(item) {
  let name = item.filename.split(/[\\/]/).pop();
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';

  let blob;
  try {
    blob = await fetchFileBlob(item.filename);
  } catch {
    return { error: 'could not read file from disk' };
  }
  if (blob.size > MAX_UPLOAD_BYTES) return { error: 'too large' };
  const bytes = new Uint8Array(await blob.arrayBuffer());

  // Trust a known extension first. An unknown one is left alone — guessing
  // from content there renames .xlsm to .xlsm.zip. Only a name with no
  // extension at all is identified by content and given the matching
  // extension, since upload sites reject untyped files and many check the
  // name too. Failing all that, an empty type is what the browser itself
  // gives an unrecognized file.
  const sniffed = ext ? null : sniffMime(bytes);
  const mime =
    MIME_BY_EXT[ext] || sniffed || (looksLikeText(bytes) ? 'text/plain' : '');
  if (sniffed && EXT_BY_MIME[sniffed]) name += '.' + EXT_BY_MIME[sniffed];

  return { name, mime, bytes };
}

// Source code, logs and config files come in endless extensions; anything that
// decodes as UTF-8 with no NUL bytes is close enough to call text.
function looksLikeText(bytes) {
  const head = bytes.subarray(0, 8192);
  if (!head.length || head.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: true });
    return true;
  } catch {
    return false;
  }
}

// Dragging a row carries a DownloadURL so the file can be dropped on the
// desktop. When the drop lands on a web page instead, the browser abandons
// that copy and files it in history as a cancelled, zero-byte download of a
// file:// URL. Nothing else produces those, so clear them out.
async function eraseDragLeftovers() {
  const items = await chrome.downloads.search({
    state: 'interrupted',
    urlRegex: '^file://',
  });
  for (const item of items) {
    if (item.error === 'USER_CANCELED') chrome.downloads.erase({ id: item.id });
  }
}

chrome.downloads.onChanged.addListener((delta) => {
  if (delta.state || delta.error) eraseDragLeftovers().catch(() => {});
});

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
async function fetchFileBlob(filename) {
  const RETRY_DELAYS_MS = [150, 400, 800];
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

function toBase64(bytes) {
  return bytes.toBase64 ? bytes.toBase64() : bytesToBase64(bytes);
}

// For browsers without Uint8Array.prototype.toBase64.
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
  return (
    prefix +
    normalized
      .split('/')
      .map((part, i) => (i === 0 && /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part)))
      .join('/')
  );
}

// Injected into the target page (MAIN world). Takes the File — collected from
// the stream receiver by key, or rebuilt from base64 when there was no stream —
// and hands it to a file input if one exists, otherwise dispatches a drop
// event at the drop position.
async function pageReceiveFile(key, base64, name, mime, dropX, dropY) {
  try {
    let file;
    if (key) {
      file = await new Promise((resolve) => {
        const onFile = (e) => {
          if (e.source !== window || !e.data || e.data.fdbFile !== key) return;
          window.removeEventListener('message', onFile);
          resolve(e.data.file);
        };
        window.addEventListener('message', onFile);
        window.postMessage({ fdbWant: key }, '*');
        setTimeout(() => resolve(null), 3000);
      });
      if (!(file instanceof File)) return { ok: false, error: 'handover failed' };
    } else {
      let bytes;
      if (Uint8Array.fromBase64) {
        bytes = Uint8Array.fromBase64(base64);
      } else {
        const binary = atob(base64);
        bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      }
      file = new File([bytes], name, { type: mime });
    }

    const dt = new DataTransfer();
    dt.items.add(file);

    // Whether the page ever looked at the dropped file. Pages that block every
    // drop cancel the event too, so `defaultPrevented` alone proves nothing.
    let fileRead = false;
    for (const key of ['files', 'items']) {
      const value = dt[key];
      Object.defineProperty(dt, key, {
        get() {
          fileRead = true;
          return value;
        },
      });
    }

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
      fileRead = false;
      if (input.files.length === 0) return false;
      input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      return true;
    };

    // A drop names a place on the page, and a page can have several inputs:
    // take the one the drop landed on or nearest around, walking outwards.
    const pick = (inputs) => {
      if (dropX != null && dropY != null) {
        for (
          let node = document.elementFromPoint(dropX, dropY);
          node && node !== document;
          node = node.parentNode || node.host
        ) {
          if (node.control && inputs.includes(node.control)) return node.control;
          const inside = inputs.filter((el) => node.contains && node.contains(el));
          if (inside.length) return inside.find((el) => el.offsetParent) || inside[0];
        }
      }
      return inputs.find((el) => el.offsetParent) || inputs[0];
    };

    let inputs = findInputs();
    let input = pick(inputs);
    if (input && deliverTo(input)) return { ok: true, method: 'input' };

    // Gemini builds its input only when the attach menu opens, so with the
    // composer idle there is no input in the document at all. Open it and
    // look again. Only reached when the page exposes no usable input.
    if (!input) {
      const opener = Array.from(
        document.querySelectorAll('button,[role="button"]')
      ).find((b) => {
        const label = (b.getAttribute('aria-label') || '') + ' ' + (b.title || '');
        return (
          /attach|upload|add file|add photo|insert file/i.test(label) &&
          !/remove|delete|cancel|clear|discard|download/i.test(label)
        );
      });
      if (opener) {
        opener.click();
        // The menu renders a frame or two later; poll rather than guess.
        for (let i = 0; i < 20 && !input; i++) {
          await new Promise((r) => setTimeout(r, 50));
          inputs = findInputs();
          input = pick(inputs);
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
    if (drop.defaultPrevented) {
      if (!fileRead) await new Promise((r) => setTimeout(r, 150));
      if (fileRead) return { ok: true, method: 'drop' };
    }

    return { ok: false, error: 'not accepted' };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
}
