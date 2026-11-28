const MAX_ITEMS = 50;

let hasFileSchemeAccess = false;
let renderTimer = null;
let probeTimer = null;
let progressTimer = null;
let uploadInFlight = false;

// File icons by download id; they never change, so fetch each one once.
const iconCache = new Map();

// Records the result of a file read and toggles the file-access notice.
// Polling runs exactly while the notice is up: a success stops it, and a
// later failure restarts it so the notice can clear itself again.
function noteFileRead(ok) {
  hasFileSchemeAccess = ok;
  document.getElementById('file-access-notice').hidden = ok;
  if (ok) {
    clearInterval(probeTimer);
    probeTimer = null;
  } else if (!probeTimer) {
    probeTimer = setInterval(probeFileAccess, 1500);
  }
}

// Kept in sync with the copy in background.js.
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

// Dark unless the user chose light. localStorage, because it reads
// synchronously and the popup never paints in the wrong theme.
function applyTheme(theme) {
  const dark = theme !== 'light';
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const toggle = document.getElementById('theme-toggle');
  toggle.setAttribute('aria-checked', String(dark));
  document.getElementById('theme-label').textContent = dark ? 'Dark mode' : 'Light mode';
  toggle.title = dark ? 'Switch to light mode' : 'Switch to dark mode';
}

applyTheme(localStorage.getItem('theme'));
document.getElementById('theme-toggle').addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  localStorage.setItem('theme', next);
  applyTheme(next);
});

init();

async function init() {
  hasFileSchemeAccess = await new Promise((resolve) => {
    try {
      chrome.extension.isAllowedFileSchemeAccess(resolve);
    } catch {
      resolve(false);
    }
  });

  const notice = document.getElementById('file-access-notice');
  notice.hidden = hasFileSchemeAccess;
  document.getElementById('open-settings').addEventListener('click', () => {
    chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` });
  });
  // The toggle can be flipped while the popup is open, and Chrome doesn't
  // notify us, so poll until a read works. noteFileRead stops the poll.
  if (!hasFileSchemeAccess) probeTimer = setInterval(probeFileAccess, 1500);
  // Even when the API reports access, verify with a real read — the API
  // misses revoked site access and not-yet-applied toggle flips.
  probeFileAccess();

  // Install the drop catcher on the active tab.
  armActiveTab();

  document.getElementById('refresh-btn').addEventListener('click', (ev) => {
    const btn = ev.currentTarget;
    btn.classList.add('spinning');
    setTimeout(() => btn.classList.remove('spinning'), 700);
    refresh();
  });

  await render();

  chrome.downloads.onCreated.addListener(scheduleRender);
  chrome.downloads.onChanged.addListener(scheduleRender);
  chrome.downloads.onErased.addListener(scheduleRender);
}

// Prove file access with a real read: isAllowedFileSchemeAccess only
// reflects the file-URLs toggle, so it stays true when access is broken
// another way (site access revoked, or a toggle flip the browser hasn't
// applied yet). Several candidates are tried so one deleted file doesn't
// read as missing access.
async function probeFileAccess() {
  const items = await chrome.downloads.search({
    orderBy: ['-startTime'],
    limit: MAX_ITEMS,
  });
  const candidates = items
    .filter((i) => i.state === 'complete' && i.exists !== false && i.filename)
    .slice(0, 3);
  if (!candidates.length) return; // nothing on disk to prove it either way
  for (const c of candidates) {
    if (await canRead(c.filename, false)) {
      noteFileRead(true);
      return;
    }
  }
  noteFileRead(false);
}

// Ask the worker to install the drop catcher on the active tab. Called on
// popup open and again on every dragstart: re-arming is idempotent, and the
// page may have been reloaded (or still been loading) since the last arm.
function armActiveTab() {
  chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
    if (tab) {
      chrome.runtime.sendMessage({ type: 'fdbArmTab', tabId: tab.id }).catch(() => {});
    }
  });
}

// Remove history entries whose file no longer exists on disk. Does not delete
// any files. Chrome's own `exists` flag can lag indefinitely, so the disk is
// asked directly — but failed reads only count when some read succeeded, since
// with file access off every one of them fails.
async function refresh() {
  const items = await chrome.downloads.search({
    orderBy: ['-startTime'],
    limit: MAX_ITEMS,
  });
  const done = items.filter((i) => i.state === 'complete' && i.filename);
  const readable = await Promise.all(done.map((i) => canRead(i.filename)));
  if (readable.some(Boolean)) {
    await Promise.all(
      done
        .filter((_, n) => !readable[n])
        .map((i) => chrome.downloads.erase({ id: i.id }))
    );
  }
  await chrome.downloads.erase({ exists: false });
  render();
}

async function canRead(filename, retry = true) {
  try {
    const r = await fetch(toFileUrl(filename), { headers: { Range: 'bytes=0-0' } });
    if (r.body) r.body.cancel().catch(() => {});
    return true;
  } catch {
    if (!retry) return false;
    // A file being scanned or briefly locked reads fine a moment later.
    await new Promise((resolve) => setTimeout(resolve, 400));
    return canRead(filename, false);
  }
}

function scheduleRender() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(render, 150);
}

// Rows are kept and updated in place: rebuilding the list on every change
// would drop the hover, a drag in flight, or an upload status mid-message.
const rows = new Map(); // download id -> {row, sig}

async function render() {
  // A cancelled download left no file behind, so there is nothing to open,
  // reveal or drag. Fetch extra so hiding them doesn't shorten the list.
  const items = (
    await chrome.downloads.search({ orderBy: ['-startTime'], limit: MAX_ITEMS * 2 })
  )
    .filter((item) => item.error !== 'USER_CANCELED')
    .slice(0, MAX_ITEMS);

  const list = document.getElementById('list');
  const next = [];
  for (const item of items) {
    const sig = [item.state, item.exists, item.filename, item.paused, item.error].join('|');
    let entry = rows.get(item.id);
    if (entry && entry.row.dataset.busy) {
      // Showing an upload status; it re-renders itself when that clears.
    } else if (!entry || entry.sig !== sig) {
      entry = { row: buildRow(item), sig };
      rows.set(item.id, entry);
    } else {
      entry.row.querySelector('.sub').textContent = subtitle(item);
    }
    next.push(entry.row);
  }
  for (const id of rows.keys()) {
    if (!items.some((item) => item.id === id)) rows.delete(id);
  }
  if (
    next.length !== list.children.length ||
    next.some((row, i) => list.children[i] !== row)
  ) {
    list.replaceChildren(...next);
  }
  document.getElementById('empty').hidden = items.length > 0;

  // Chrome fires no event for bytes arriving, so progress has to be polled.
  clearTimeout(progressTimer);
  if (items.some((item) => item.state === 'in_progress' && !item.paused)) {
    progressTimer = setTimeout(render, 500);
  }
}

function buildRow(item) {
  const name = displayName(item);
  const complete = item.state === 'complete';
  const missing = complete && item.exists === false;

  const row = document.createElement('li');
  row.className = 'item' + (missing ? ' missing' : '');
  row.title = name;

  const icon = document.createElement('img');
  icon.className = 'file-icon';
  icon.alt = '';
  // Icons never change for a given download, and re-renders are frequent
  // while a download is in progress, so fetch each one only once.
  const cachedIcon = iconCache.get(item.id);
  if (cachedIcon) {
    icon.src = cachedIcon;
  } else {
    chrome.downloads.getFileIcon(item.id, { size: 32 }, (url) => {
      if (chrome.runtime.lastError || !url) return;
      iconCache.set(item.id, url);
      icon.src = url;
    });
  }
  row.appendChild(icon);

  const meta = document.createElement('div');
  meta.className = 'meta';
  const nameEl = document.createElement('div');
  nameEl.className = 'name';
  nameEl.textContent = name;
  const sub = document.createElement('div');
  sub.className = 'sub';
  sub.textContent = subtitle(item);
  meta.append(nameEl, sub);
  row.appendChild(meta);

  if (complete && !missing) {
    const uploadBtn = document.createElement('button');
    uploadBtn.className = 'show-btn upload-btn';
    uploadBtn.title = 'Upload to current page';
    uploadBtn.innerHTML =
      '<svg viewBox="0 0 24 24"><path d="M12 3l5 5h-3v6h-4V8H7l5-5zM5 19h14v2H5v-2z"/></svg>';
    uploadBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      uploadToPage(item, row);
    });
    row.appendChild(uploadBtn);
  }

  const showBtn = document.createElement('button');
  showBtn.className = 'show-btn';
  showBtn.title = 'Show in folder';
  showBtn.innerHTML =
    '<svg viewBox="0 0 24 24"><path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z"/></svg>';
  showBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    chrome.downloads.show(item.id);
  });
  row.appendChild(showBtn);

  row.addEventListener('click', () => {
    if (complete && item.exists !== false) chrome.downloads.open(item.id);
  });

  // Only completed downloads are draggable.
  if (complete) {
    row.setAttribute('draggable', 'true');
    setupDrag(row, item, name);
  }

  return row;
}

function setupDrag(row, item, name) {
  row.addEventListener('dragstart', (ev) => {
    row.classList.add('dragging');
    armActiveTab();

    // Use a clone of the row with a transparent background as the drag image.
    const rect = row.getBoundingClientRect();
    const ghost = row.cloneNode(true);
    ghost.classList.add('drag-ghost');
    ghost.style.width = `${rect.width}px`;
    document.body.appendChild(ghost);
    ev.dataTransfer.setDragImage(
      ghost,
      ev.clientX - rect.left,
      ev.clientY - rect.top
    );
    setTimeout(() => ghost.remove(), 0);

    const mime = guessMime(name);

    // DownloadURL format is "mime:filename:url"; strip colons from the name.
    const safeName = name.replaceAll(':', '_');

    // Prefer a file:// URL to the local file; fall back to the source URL.
    let url;
    if (hasFileSchemeAccess && item.exists !== false && item.filename) {
      url = toFileUrl(item.filename);
    } else {
      url = item.finalUrl || item.url;
    }

    ev.dataTransfer.effectAllowed = 'copy';
    ev.dataTransfer.setData('DownloadURL', `${mime}:${safeName}:${url}`);

    // Marker so the in-page catcher knows to intercept this drop. The drag
    // token is not cleared on dragend: the drop can arrive after it.
    ev.dataTransfer.setData('application/x-fdb-download-id', '1');
    chrome.storage.session
      .set({ fdbPendingDrag: { downloadId: item.id, at: Date.now() } })
      .catch(() => {});
  });

  row.addEventListener('dragend', () => row.classList.remove('dragging'));
}

// Reads and injects happen in the background worker, which already does
// exactly this for drag-and-drop; going through it keeps one delivery path.
async function uploadToPage(item, row) {
  if (uploadInFlight) return;
  uploadInFlight = true;
  const statusEl = row.querySelector('.sub');
  row.dataset.busy = '1';
  statusEl.textContent = 'Uploading\u2026';

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const outcome = tab
      ? await chrome.runtime
          .sendMessage({ type: 'fdbUpload', downloadId: item.id, tabId: tab.id })
          .catch(() => null)
      : { ok: false, message: 'No active tab' };

    if (outcome && outcome.ok) {
      statusEl.textContent = `Sent to page \u2713 (${outcome.method})`;
      setTimeout(() => window.close(), 250);
      return;
    }
    // One unreadable file may just be a deleted one; a real read decides
    // whether file access itself is off.
    if (outcome && outcome.error === 'could not read file from disk') probeFileAccess();
    statusEl.textContent =
      (outcome && outcome.message) ||
      (outcome && outcome.error
        ? `Error: ${outcome.error.slice(0, 60)}`
        : "Can't upload on this page");
    setTimeout(() => {
      delete row.dataset.busy;
      render();
    }, 4000);
  } finally {
    uploadInFlight = false;
  }
}

function displayName(item) {
  if (item.filename) {
    return item.filename.split(/[\\/]/).pop();
  }
  try {
    const path = new URL(item.finalUrl || item.url).pathname;
    return decodeURIComponent(path.split('/').pop()) || 'Download';
  } catch {
    return 'Download';
  }
}

function subtitle(item) {
  if (item.state === 'in_progress') {
    if (item.paused) return 'Paused';
    if (item.totalBytes > 0) {
      const pct = Math.round((item.bytesReceived / item.totalBytes) * 100);
      return `Downloading\u2026 ${pct}%`;
    }
    return 'Downloading\u2026';
  }
  if (item.state === 'interrupted') return 'Failed';

  const size = item.fileSize > 0 ? item.fileSize : item.totalBytes;
  const parts = [];
  if (size > 0) parts.push(formatBytes(size));
  parts.push(relativeTime(new Date(item.endTime || item.startTime)));
  if (item.exists === false) parts.push('Deleted');
  return parts.join(' \u00b7 ');
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let i = -1;
  do {
    value /= 1024;
    i++;
  } while (value >= 1024 && i < units.length - 1);
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

function relativeTime(date) {
  const now = new Date();
  const diffMs = now - date;
  if (diffMs < 60_000) return 'Just now';
  if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)}m ago`;

  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (date >= startOfToday) return `${Math.floor(diffMs / 3_600_000)}h ago`;

  const startOfYesterday = new Date(startOfToday);
  startOfYesterday.setDate(startOfYesterday.getDate() - 1);
  if (date >= startOfYesterday) return 'Yesterday';

  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function guessMime(name) {
  const ext = name.split('.').pop().toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

function toFileUrl(path) {
  // Normalize Windows backslashes to forward slashes.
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
