// Loads js/config.js (written by the deploy script). If it is missing, the app
// still renders and shows a setup banner instead of failing silently.
let loaded = null;
try {
  loaded = (await import('./config.js')).config;
} catch {
  loaded = null;
}

export const config = loaded ?? {
  region: 'us-east-1', apiUrl: '', userPoolClientId: '', maxFileMB: 100, missing: true,
};
