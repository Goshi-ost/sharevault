import { config } from './settings.js';
import { api } from './api.js';
import {
  decryptFile, decryptMeta, importKey, parseShareFragment,
} from './crypto.js';
import { $, formatBytes, formatDate, formatRelative } from './util.js';

const ERRORS = {
  expired: ['This link has expired', 'Ask the sender to share the file again.'],
  limit_reached: ['This link has been used up', 'It has reached its download limit. Ask the sender for a new link.'],
  revoked: ['This link was revoked', 'The sender turned this link off.'],
  not_found: ['This link is not valid', 'Check that you copied the whole link, or ask the sender for a new one.'],
  damaged: ['This link is incomplete', 'Part of the link is missing or changed, so the file cannot be decrypted. Copy the whole link from the message you received.'],
};

function showError(kind, detail) {
  const [title, text] = ERRORS[kind] ?? ['Something went wrong', detail || 'Please try again later.'];
  $('#loading').hidden = true;
  $('#file-view').hidden = true;
  $('#error-view').hidden = false;
  $('#error-title').textContent = title;
  $('#error-text').textContent = text;
}

function setProgress(label, fraction) {
  $('#dl-progress').hidden = false;
  $('#dl-progress-label').textContent = label;
  const bar = $('#dl-progress-bar');
  bar.classList.toggle('indeterminate', fraction == null);
  bar.style.width = fraction == null ? '' : `${Math.round(fraction * 100)}%`;
}

/** Fetch with progress, so large files don't look frozen. */
async function fetchBytes(url, onProgress) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  const total = Number(res.headers.get('content-length')) || 0;
  if (!res.body || !total) return new Uint8Array(await res.arrayBuffer());
  const out = new Uint8Array(total);
  const reader = res.body.getReader();
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out.set(value, received);
    received += value.length;
    onProgress(received / total);
  }
  return out;
}

function safeFileName(name) {
  const cleaned = String(name || 'download').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  return cleaned.slice(0, 200) || 'download';
}

function saveFile(bytes, name, type) {
  const url = URL.createObjectURL(new Blob([bytes], { type: type || 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = safeFileName(name);
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function renderRemaining(n) {
  $('#file-remaining').textContent = n == null ? 'No limit' : String(n);
}

async function main() {
  if (config.missing) return showError('other', 'This copy of ShareVault is not configured yet.');
  const parsed = parseShareFragment(location.hash);
  if (!parsed) return showError('damaged');

  let key;
  try {
    key = await importKey(parsed.keyText);
  } catch {
    return showError('damaged');
  }

  let info;
  try {
    info = await api(`/share/${parsed.shareId}`, { auth: false });
  } catch (err) {
    return showError(err.data?.reason ?? 'other', err.message);
  }

  let meta;
  try {
    meta = await decryptMeta(key, info.encMeta);
  } catch {
    return showError('damaged');
  }

  const ext = (meta.name.includes('.') ? meta.name.split('.').pop() : 'file').slice(0, 4).toUpperCase();
  $('#file-ext').textContent = ext;
  $('#file-name').textContent = meta.name;
  $('#file-size').textContent = formatBytes(meta.size);
  $('#file-expires').textContent = `${formatRelative(info.expiresAt)} (${formatDate(info.expiresAt)})`;
  renderRemaining(info.downloadsRemaining);
  $('#loading').hidden = true;
  $('#file-view').hidden = false;

  const button = $('#download-button');
  const message = $('#dl-message');
  button.addEventListener('click', async () => {
    button.disabled = true;
    message.hidden = true;
    try {
      setProgress('Checking the link…', null);
      const grant = await api(`/share/${parsed.shareId}/download`, { method: 'POST', auth: false });
      renderRemaining(grant.downloadsRemaining);

      const sealed = await fetchBytes(grant.url, (p) => setProgress(`Downloading… ${Math.round(p * 100)}%`, p));
      setProgress('Decrypting on this device…', null);
      const plain = await decryptFile(key, sealed);
      saveFile(plain, meta.name, meta.type);

      setProgress('Done. Check your downloads folder.', 1);
      message.textContent = 'Your file was decrypted and saved.';
      message.dataset.kind = 'success';
      message.hidden = false;
      button.disabled = grant.downloadsRemaining === 0;
      if (grant.downloadsRemaining === 0) button.textContent = 'No downloads left';
    } catch (err) {
      $('#dl-progress').hidden = true;
      if (err.data?.reason) return showError(err.data.reason, err.message);
      message.textContent = err.name === 'OperationError'
        ? 'The file could not be decrypted. The link may be incomplete or the file was changed.'
        : err.message;
      message.dataset.kind = 'error';
      message.hidden = false;
      button.disabled = false;
    }
  });
}

main();
