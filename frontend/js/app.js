import { config } from './settings.js';
import * as auth from './auth.js';
import { api, uploadToS3 } from './api.js';
import {
  buildShareLink, encryptFile, encryptMeta, exportKey, generateKey,
} from './crypto.js';
import {
  $, describeDevice, el, formatBytes, formatDate, formatRelative, setBusy,
} from './util.js';

const MAX_BYTES = (config.maxFileMB || 100) * 1024 * 1024;

function show(node, message, kind = 'error') {
  node.textContent = message;
  node.dataset.kind = kind;
  node.hidden = !message;
}

// ------------------------------------------------------------------ Routing
async function render() {
  $('#config-warning').hidden = !config.missing;
  const signedIn = !config.missing && (await auth.getIdToken()) !== null;
  $('#auth-view').hidden = signedIn;
  $('#app-view').hidden = !signedIn;
  $('#user-menu').hidden = !signedIn;
  if (signedIn) {
    $('#user-email').textContent = auth.currentEmail() ?? '';
    loadShares();
  }
}

// --------------------------------------------------------------------- Auth
let pendingEmail = '';
let pendingPassword = '';
const authMessage = $('#auth-message');

function showAuthPanel(name) {
  document.querySelectorAll('[data-auth-panel]').forEach((p) => { p.hidden = p.dataset.authPanel !== name; });
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.authTab === name));
  show(authMessage, '');
}

document.querySelectorAll('[data-auth-tab]').forEach((b) => b.addEventListener('click', () => showAuthPanel(b.dataset.authTab)));

function formValues(form) {
  return Object.fromEntries(new FormData(form).entries());
}

async function withButton(form, label, fn) {
  const button = form.querySelector('button[type=submit]');
  setBusy(button, true, label);
  try {
    await fn();
  } catch (err) {
    show(authMessage, err.message);
  } finally {
    setBusy(button, false);
  }
}

$('#signin-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const { email, password } = formValues(e.target);
  withButton(e.target, 'Signing in…', async () => {
    try {
      await auth.signIn(email.trim(), password);
    } catch (err) {
      if (err.code !== 'UserNotConfirmedException') throw err;
      pendingEmail = email.trim();
      pendingPassword = password;
      await auth.resendCode(pendingEmail);
      $('#confirm-email').textContent = pendingEmail;
      showAuthPanel('confirm');
      return;
    }
    e.target.reset();
    render();
  });
});

$('#signup-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const { email, password } = formValues(e.target);
  withButton(e.target, 'Creating account…', async () => {
    await auth.signUp(email.trim(), password);
    pendingEmail = email.trim();
    pendingPassword = password;
    $('#confirm-email').textContent = pendingEmail;
    e.target.reset();
    showAuthPanel('confirm');
  });
});

$('#confirm-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const { code } = formValues(e.target);
  withButton(e.target, 'Verifying…', async () => {
    await auth.confirmSignUp(pendingEmail, code.trim());
    e.target.reset();
    if (pendingPassword) {
      await auth.signIn(pendingEmail, pendingPassword);
      pendingPassword = '';
      render();
    } else {
      showAuthPanel('signin');
      show(authMessage, 'Email verified. You can sign in now.', 'success');
    }
  });
});

$('#resend-code').addEventListener('click', async () => {
  try {
    await auth.resendCode(pendingEmail);
    show(authMessage, 'We sent a new code.', 'success');
  } catch (err) {
    show(authMessage, err.message);
  }
});

$('#forgot-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const form = e.target;
  const { email, code, password } = formValues(form);
  const resetFields = $('#reset-fields');
  withButton(form, 'Please wait…', async () => {
    if (resetFields.hidden) {
      await auth.forgotPassword(email.trim());
      resetFields.hidden = false;
      form.querySelector('button[type=submit]').dataset.label = 'Reset password';
      show(authMessage, 'If that email has an account, a code is on its way.', 'success');
      return;
    }
    await auth.confirmForgotPassword(email.trim(), code.trim(), password);
    form.reset();
    resetFields.hidden = true;
    form.querySelector('button[type=submit]').dataset.label = 'Send code';
    showAuthPanel('signin');
    show(authMessage, 'Password changed. Sign in with your new password.', 'success');
  });
});

$('#sign-out').addEventListener('click', async () => {
  await auth.signOut();
  resetUpload();
  render();
});

// ------------------------------------------------------------------- Upload
const uploadForm = $('#upload-form');
const fileInput = $('#file-input');
const dropzone = $('#dropzone');
const uploadMessage = $('#upload-message');
let selectedFile = null;

$('#drop-hint').textContent = `Up to ${config.maxFileMB || 100} MB. It is encrypted on this computer before it is uploaded.`;

function selectFile(file) {
  selectedFile = file ?? null;
  show(uploadMessage, '');
  $('#drop-title').textContent = file ? file.name : 'Drop a file here, or choose one';
  dropzone.classList.toggle('has-file', Boolean(file));
  if (file) $('#drop-hint').textContent = `${formatBytes(file.size)} · ready to encrypt`;
}

fileInput.addEventListener('change', () => selectFile(fileInput.files[0]));
['dragenter', 'dragover'].forEach((t) => dropzone.addEventListener(t, (e) => {
  e.preventDefault();
  dropzone.classList.add('dragging');
}));
['dragleave', 'drop'].forEach((t) => dropzone.addEventListener(t, () => dropzone.classList.remove('dragging')));
dropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  if (e.dataTransfer.files.length) selectFile(e.dataTransfer.files[0]);
});

function setProgress(label, fraction) {
  $('#progress').hidden = false;
  $('#progress-label').textContent = label;
  const bar = $('#progress-bar');
  bar.classList.toggle('indeterminate', fraction == null);
  bar.style.width = fraction == null ? '' : `${Math.round(fraction * 100)}%`;
}

uploadForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const file = selectedFile;
  if (!file) return show(uploadMessage, 'Choose a file to send.');
  if (file.size === 0) return show(uploadMessage, 'That file is empty.');
  if (file.size > MAX_BYTES) return show(uploadMessage, `Files can be up to ${config.maxFileMB} MB.`);

  const values = formValues(uploadForm);
  const button = $('#upload-button');
  setBusy(button, true, 'Working…');
  show(uploadMessage, '');
  try {
    setProgress('Encrypting on this computer…', null);
    const key = await generateKey();
    const sealed = await encryptFile(key, await file.arrayBuffer());
    const encMeta = await encryptMeta(key, {
      name: file.name, type: file.type || 'application/octet-stream', size: file.size,
    });

    const expiresInHours = Number(values.expires);
    const maxDownloads = values.maxDownloads ? Number(values.maxDownloads) : null;
    const created = await api('/files', {
      method: 'POST',
      body: {
        label: values.label, encMeta, size: sealed.length, expiresInHours, maxDownloads,
      },
    });

    setProgress('Uploading the encrypted file…', 0);
    await uploadToS3(created.upload, new Blob([sealed], { type: 'application/octet-stream' }),
      (p) => setProgress(`Uploading the encrypted file… ${Math.round(p * 100)}%`, p));

    setProgress('Turning on the link…', null);
    await api(`/files/${created.shareId}/complete`, { method: 'POST' });

    const link = buildShareLink(location.origin, created.shareId, await exportKey(key));
    showResult(link, {
      name: file.name, expiresAt: created.expiresAt, maxDownloads,
    });
    loadShares();
  } catch (err) {
    show(uploadMessage, err.message);
    if (err.status === 401) render();
  } finally {
    $('#progress').hidden = true;
    setBusy(button, false);
  }
});

function showResult(link, { name, expiresAt, maxDownloads }) {
  uploadForm.hidden = true;
  $('#result').hidden = false;
  $('#share-link').value = link;
  const limit = maxDownloads ? `${maxDownloads} download${maxDownloads > 1 ? 's' : ''}` : 'unlimited downloads';
  $('#result-summary').textContent = `${name} · expires ${formatDate(expiresAt)} · ${limit}`;
  $('#share-link').select();
}

function resetUpload() {
  uploadForm.reset();
  uploadForm.hidden = false;
  $('#result').hidden = true;
  $('#share-link').value = '';
  selectFile(null);
  $('#drop-hint').textContent = `Up to ${config.maxFileMB || 100} MB. It is encrypted on this computer before it is uploaded.`;
}

$('#copy-link').addEventListener('click', async () => {
  const button = $('#copy-link');
  try {
    await navigator.clipboard.writeText($('#share-link').value);
  } catch {
    $('#share-link').select();
    document.execCommand('copy');
  }
  button.textContent = 'Copied';
  setTimeout(() => { button.textContent = 'Copy link'; }, 2000);
});
$('#send-another').addEventListener('click', resetUpload);

// ------------------------------------------------------------------- Shares
const STATE_LABELS = {
  active: 'Active', expired: 'Expired', limit_reached: 'Limit reached', revoked: 'Revoked',
};
let sharesById = new Map();

async function loadShares() {
  const message = $('#shares-message');
  try {
    const { shares } = await api('/files');
    sharesById = new Map(shares.map((s) => [s.shareId, s]));
    show(message, '');
    $('#shares-empty').hidden = shares.length > 0;
    $('#shares-table').hidden = shares.length === 0;
    $('#shares-body').replaceChildren(...shares.map(shareRow));
  } catch (err) {
    show(message, err.message);
    if (err.status === 401) render();
  }
}

function shareRow(s) {
  const downloads = s.maxDownloads ? `${s.downloadCount} / ${s.maxDownloads}` : String(s.downloadCount);
  const expires = formatRelative(s.expiresAt);
  return el('tr', {},
    el('td', { class: 'label-cell' },
      el('strong', {}, s.label),
      el('span', { class: 'hint', title: formatDate(s.createdAt) },
        `${formatBytes(Math.max(0, s.size - 28))} · sent ${formatRelative(s.createdAt)}`)),
    el('td', { title: formatDate(s.expiresAt) }, expires),
    el('td', {}, downloads),
    el('td', {}, el('span', { class: `chip chip-${s.state}` }, STATE_LABELS[s.state] ?? s.state)),
    el('td', { class: 'actions' },
      el('button', { class: 'btn btn-small', type: 'button', onclick: () => openLog(s.shareId) }, 'Activity'),
      s.state === 'active'
        && el('button', { class: 'btn btn-small btn-danger', type: 'button', onclick: (e) => revoke(s, e.currentTarget) }, 'Revoke')));
}

async function revoke(share, button) {
  if (!confirm(`Revoke "${share.label}"? The link stops working immediately and the encrypted file is deleted.`)) return;
  setBusy(button, true, 'Revoking…');
  try {
    await api(`/files/${share.shareId}`, { method: 'DELETE' });
    await loadShares();
  } catch (err) {
    show($('#shares-message'), err.message);
    setBusy(button, false);
  }
}

$('#refresh-shares').addEventListener('click', loadShares);

// ------------------------------------------------------------- Activity log
const dialog = $('#log-dialog');
let currentLog = null;

function describeOutcome(e) {
  if (e.outcome === 'downloaded') return e.downloadNumber ? `Downloaded (#${e.downloadNumber})` : 'Downloaded';
  const reason = e.outcome.replace('denied:', '');
  return `Refused: ${STATE_LABELS[reason]?.toLowerCase() ?? reason}`;
}

async function openLog(shareId) {
  const share = sharesById.get(shareId);
  $('#log-title').textContent = share?.label ?? 'Download activity';
  $('#log-summary').textContent = 'Loading…';
  $('#log-body').replaceChildren();
  $('#log-empty').hidden = true;
  dialog.showModal();
  try {
    const data = await api(`/files/${shareId}/log`);
    currentLog = data;
    const s = data.share;
    $('#log-summary').textContent = `Sent ${formatDate(s.createdAt)} · expires ${formatDate(s.expiresAt)} · `
      + `${s.downloadCount} download${s.downloadCount === 1 ? '' : 's'}`;
    $('#log-empty').hidden = data.events.length > 0;
    $('#log-table').hidden = data.events.length === 0;
    $('#log-body').replaceChildren(...data.events.map((e) => el('tr', {},
      el('td', {}, formatDate(e.at)),
      el('td', { class: 'mono' }, e.ip),
      el('td', { title: e.userAgent }, describeDevice(e.userAgent)),
      el('td', {}, el('span', { class: e.outcome === 'downloaded' ? 'ok' : 'denied' }, describeOutcome(e))))));
  } catch (err) {
    $('#log-summary').textContent = err.message;
  }
}

$('#log-close').addEventListener('click', () => dialog.close());
dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });

$('#log-export').addEventListener('click', () => {
  if (!currentLog) return;
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [['time_utc', 'ip_address', 'result', 'download_number', 'user_agent'],
    ...currentLog.events.map((e) => [e.at, e.ip, e.outcome, e.downloadNumber ?? '', e.userAgent])];
  const csv = rows.map((r) => r.map(esc).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  const a = el('a', { href: url, download: `sharevault-activity-${currentLog.share.shareId}.csv` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

render();
