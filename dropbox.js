'use strict';
/*
 * Dropbox for the Lens phone app: sign-in with PKCE (no secret anywhere; the app key is public by design) and the few
 * API calls the app needs. Only the long-lived refresh token is kept, in this app's own storage on the phone.
 * The Dropbox app is an "App folder" app, so every path here is inside Dropbox/Apps/<app>.
 *
 * On a development host with ?mock, a local stand-in serves a sample folder instead (for building the UI).
 */
const Dropbox = (() => {
  const APP_KEY = 'em16ddw5el0dcbj';
  const AUTH = 'https://www.dropbox.com/oauth2/authorize';
  const TOKEN = 'https://api.dropboxapi.com/oauth2/token';
  const API = 'https://api.dropboxapi.com/2/';
  const CONTENT = 'https://content.dropboxapi.com/2/';
  const REDIRECT = location.origin + location.pathname.replace(/[^/]*$/, ''); // the app's folder, e.g. https://…/lens-web/
  const LS = { refresh: 'lens.dbx.refresh', verifier: 'lens.dbx.verifier', state: 'lens.dbx.state' };
  let access = null, accessUntil = 0, refreshing = null;

  const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const random = (n) => b64url(crypto.getRandomValues(new Uint8Array(n)));
  // Dropbox-API-Arg must be ASCII: escape everything else as \uXXXX.
  const argHeader = (o) => JSON.stringify(o).replace(/[\u007f-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));

  async function authorizeUrl(withRedirect) {
    const verifier = random(48);
    const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    const state = random(16);
    localStorage.setItem(LS.verifier, verifier);
    localStorage.setItem(LS.state, state);
    const q = new URLSearchParams({
      client_id: APP_KEY, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256',
      token_access_type: 'offline', state,
    });
    if (withRedirect) q.set('redirect_uri', REDIRECT);
    return `${AUTH}?${q}`;
  }

  async function exchange(code, withRedirect) {
    const form = new URLSearchParams({
      code, grant_type: 'authorization_code', client_id: APP_KEY, code_verifier: localStorage.getItem(LS.verifier) || '',
    });
    if (withRedirect) form.set('redirect_uri', REDIRECT);
    const res = await fetch(TOKEN, { method: 'POST', body: form });
    const json = await res.json();
    if (!res.ok || !json.refresh_token) throw new Error(json.error_description || json.error || 'Dropbox sign-in failed');
    localStorage.setItem(LS.refresh, json.refresh_token);
    localStorage.removeItem(LS.verifier);
    access = json.access_token; accessUntil = Date.now() + (json.expires_in - 120) * 1000;
  }

  async function token() {
    if (access && Date.now() < accessUntil) return access;
    const refresh = localStorage.getItem(LS.refresh);
    if (!refresh) throw new AuthError();
    refreshing ||= (async () => {
      try {
        const res = await fetch(TOKEN, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh, client_id: APP_KEY }) });
        const json = await res.json().catch(() => ({}));
        if (res.status === 400 || res.status === 401) { localStorage.removeItem(LS.refresh); throw new AuthError(); }
        if (!res.ok) throw new Error(json.error_description || 'Dropbox is unreachable');
        access = json.access_token; accessUntil = Date.now() + (json.expires_in - 120) * 1000;
        return access;
      } finally { refreshing = null; }
    })();
    return refreshing;
  }

  class AuthError extends Error { constructor() { super('Signed out'); this.auth = true; } }

  async function call(url, init, retry = 2) {
    const res = await fetch(url, { ...init, headers: { Authorization: 'Bearer ' + await token(), ...(init.headers || {}) } });
    if (res.status === 401) { access = null; if (retry) return call(url, init, retry - 1); throw new AuthError(); }
    if ((res.status === 429 || res.status >= 500) && retry) {
      await new Promise((r) => setTimeout(r, 1500 * (3 - retry)));
      return call(url, init, retry - 1);
    }
    if (!res.ok) {
      const body = await res.text();
      const err = new Error(body.includes('not_found') ? 'not_found' : `Dropbox: ${res.status} ${body.slice(0, 120)}`);
      err.status = res.status; err.notFound = body.includes('not_found');
      throw err;
    }
    return res;
  }

  const rpc = async (path, args) => (await call(API + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: args === undefined ? 'null' : JSON.stringify(args),
  })).json();

  const real = {
    get signedIn() { return !!localStorage.getItem(LS.refresh); },
    /** The sign-in key, for an iPhone Shortcut that uploads straight to Lens's inbox (it opens only Lens's folder). */
    get key() { return localStorage.getItem(LS.refresh); },
    async signIn() { location.href = await authorizeUrl(true); },
    /** For when the redirect doesn't come back to the Home Screen app: Dropbox shows a code to paste instead. */
    async codeUrl() { return authorizeUrl(false); },
    async useCode(code) { await exchange(code.trim(), false); },
    /** Finishes a sign-in if this page load is Dropbox's redirect back. Returns true if it did. */
    async completeRedirect() {
      const q = new URLSearchParams(location.search);
      if (!q.has('code')) {
        if (q.has('error')) { history.replaceState(null, '', REDIRECT); throw new Error(q.get('error_description') || 'Sign-in was cancelled'); }
        return false;
      }
      history.replaceState(null, '', REDIRECT);
      if (q.get('state') !== localStorage.getItem(LS.state)) throw new Error('Sign-in expired, please try again');
      await exchange(q.get('code'), true);
      return true;
    },
    async signOut() {
      try { await rpc('auth/token/revoke'); } catch { /* signed out anyway */ }
      localStorage.removeItem(LS.refresh); access = null;
    },
    account: () => rpc('users/get_current_account'),
    space: () => rpc('users/get_space_usage'),
    metadata: (path) => rpc('files/get_metadata', { path }),
    tempLink: async (path) => (await rpc('files/get_temporary_link', { path })).link,
    async download(path) {
      const res = await call(CONTENT + 'files/download', { method: 'POST', headers: { 'Dropbox-API-Arg': argHeader({ path }) } });
      return res.blob();
    },
    /** Uploads a blob (any size: big ones in 8 MB pieces). onProgress gets 0..1. */
    async upload(path, blob, onProgress) {
      const commit = { path, mode: 'add', autorename: true, mute: true };
      const headers = { 'Content-Type': 'application/octet-stream' };
      if (blob.size <= 140 * 1024 * 1024) {
        const res = await call(CONTENT + 'files/upload', { method: 'POST', headers: { ...headers, 'Dropbox-API-Arg': argHeader(commit) }, body: blob });
        onProgress?.(1);
        return res.json();
      }
      const PIECE = 8 * 1024 * 1024;
      const start = await (await call(CONTENT + 'files/upload_session/start', { method: 'POST', headers: { ...headers, 'Dropbox-API-Arg': argHeader({ close: false }) }, body: blob.slice(0, PIECE) })).json();
      let offset = PIECE;
      while (offset < blob.size) {
        const end = Math.min(blob.size, offset + PIECE);
        const cursor = { session_id: start.session_id, offset };
        if (end < blob.size) await call(CONTENT + 'files/upload_session/append_v2', { method: 'POST', headers: { ...headers, 'Dropbox-API-Arg': argHeader({ cursor, close: false }) }, body: blob.slice(offset, end) });
        else return (await call(CONTENT + 'files/upload_session/finish', { method: 'POST', headers: { ...headers, 'Dropbox-API-Arg': argHeader({ cursor, commit }) }, body: blob.slice(offset, end) })).json();
        offset = end;
        onProgress?.(offset / blob.size);
      }
    },
  };

  const useMock = /^(localhost|127\.0\.0\.1)$/.test(location.hostname) && new URLSearchParams(location.search).has('mock');
  return useMock ? MockDropbox() : real;

  /** A stand-in over a local sample folder (mock/), for working on the app without a Dropbox account. */
  function MockDropbox() {
    const base = 'mock/';
    const sent = [];
    return {
      get signedIn() { return localStorage.getItem('lens.mock.in') === '1'; },
      async signIn() { localStorage.setItem('lens.mock.in', '1'); location.reload(); },
      async codeUrl() { return '#'; },
      async useCode() { localStorage.setItem('lens.mock.in', '1'); },
      async completeRedirect() { return false; },
      async signOut() { localStorage.removeItem('lens.mock.in'); },
      account: async () => ({ email: 'you@example.com', name: { display_name: 'You' } }),
      space: async () => ({ used: 412e9, allocation: { allocated: 3.3e12 } }),
      metadata: async (path) => ({ rev: String((await fetch(base + path.slice(1), { method: 'HEAD', cache: 'no-store' })).headers.get('last-modified')) }),
      tempLink: async (path) => base + path.slice(1),
      async download(path) {
        const res = await fetch(base + path.slice(1), { cache: 'no-store' });
        if (!res.ok) { const e = new Error('not_found'); e.notFound = true; throw e; }
        return res.blob();
      },
      async upload(path, blob, onProgress) {
        sent.push(path); console.log('mock upload', path, blob.size);
        onProgress?.(1);
        return { path_display: path };
      },
    };
  }
})();
