// OAuth 2.0 (loopback + PKCE) for Google, refresh token stored in the keyring.
// No GNOME Shell imports here: this module is shared by extension.js and prefs.js.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup?version=3.0';
import Secret from 'gi://Secret';

Gio._promisify(Soup.Session.prototype, 'send_and_read_async');
Gio._promisify(Secret, 'password_store', 'password_store_finish');
Gio._promisify(Secret, 'password_lookup', 'password_lookup_finish');
Gio._promisify(Secret, 'password_clear', 'password_clear_finish');

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
export const SCOPE = 'https://www.googleapis.com/auth/tasks';

const SIGN_IN_TIMEOUT_SECONDS = 300;

const SECRET_SCHEMA = new Secret.Schema(
    'org.gnome.shell.extensions.google-tasks',
    Secret.SchemaFlags.NONE,
    {account: Secret.SchemaAttributeType.STRING});
const SECRET_ATTRS = {account: 'default'};

export class AuthError extends Error {
    constructor(message, code = '') {
        super(message);
        this.code = code;
    }
}

// ---------- keyring ----------

/**
 * dev.sh runs a nested shell on its own D-Bus where the keyring isn't
 * reachable; it hands the token over in a private temporary file instead.
 * That token is the real one from the main session, so it is never revoked
 * or cleared from here.
 */
export function isDevSession() {
    return !!GLib.getenv('GTASKS_DEV_TOKEN_FILE');
}

export async function loadRefreshToken() {
    const devFile = GLib.getenv('GTASKS_DEV_TOKEN_FILE');
    if (devFile) {
        try {
            const [, bytes] = GLib.file_get_contents(devFile);
            return new TextDecoder().decode(bytes).trim() || null;
        } catch (e) {
            console.warn(`google-tasks: dev token file not readable: ${e.message}`);
            return null;
        }
    }
    return await Secret.password_lookup(SECRET_SCHEMA, SECRET_ATTRS, null);
}

export async function saveRefreshToken(token) {
    await Secret.password_store(SECRET_SCHEMA, SECRET_ATTRS, Secret.COLLECTION_DEFAULT,
        'Google Tasks (GNOME Shell extension)', token, null);
}

export async function clearRefreshToken() {
    if (isDevSession())
        return;
    await Secret.password_clear(SECRET_SCHEMA, SECRET_ATTRS, null);
}

// ---------- HTTP ----------

let _session = null;

function session() {
    if (!_session)
        _session = new Soup.Session({timeout: 30, user_agent: 'gnome-shell-google-tasks'});
    return _session;
}

export function abortAll() {
    if (_session) {
        _session.abort();
        _session = null;
    }
}

export function encodeForm(params) {
    return Object.entries(params)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
        .join('&');
}

export async function httpRequest(method, url, {headers = {}, body = null, contentType = null} = {}) {
    const msg = Soup.Message.new(method, url);
    if (!msg)
        throw new Error(`Bad URL: ${url}`);
    for (const [k, v] of Object.entries(headers))
        msg.request_headers.append(k, v);
    if (body !== null)
        msg.set_request_body_from_bytes(contentType, new GLib.Bytes(new TextEncoder().encode(body)));

    const bytes = await session().send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null);
    const data = bytes?.get_data();
    const text = data && data.length ? new TextDecoder().decode(data) : '';
    return {status: msg.get_status(), text};
}

function parseJson(text) {
    try {
        return text ? JSON.parse(text) : {};
    } catch {
        return {};
    }
}

async function postForm(url, params) {
    const res = await httpRequest('POST', url, {
        body: encodeForm(params),
        contentType: 'application/x-www-form-urlencoded',
    });
    return {status: res.status, json: parseJson(res.text)};
}

// ---------- PKCE helpers ----------

const PKCE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';

/** Random string from the OS CSPRNG (GLib.random_* is not cryptographically secure). */
function randomString(length) {
    const stream = Gio.File.new_for_path('/dev/urandom').read(null);
    // Rejection sampling: only bytes below a multiple of the alphabet size, so every char is equally likely.
    const limit = 256 - (256 % PKCE_CHARS.length);
    let s = '';
    try {
        while (s.length < length) {
            const bytes = stream.read_bytes(length * 2, null).get_data();
            for (const b of bytes) {
                if (b < limit && s.length < length)
                    s += PKCE_CHARS[b % PKCE_CHARS.length];
            }
        }
    } finally {
        stream.close(null);
    }
    return s;
}

function sha256Base64Url(str) {
    const hex = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, str, -1);
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i++)
        bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
    return GLib.base64_encode(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function parseQuery(query) {
    const params = {};
    for (const part of (query ?? '').split('&')) {
        if (!part)
            continue;
        const i = part.indexOf('=');
        const k = i < 0 ? part : part.slice(0, i);
        const v = i < 0 ? '' : part.slice(i + 1);
        params[decodeURIComponent(k)] = decodeURIComponent(v.replace(/\+/g, ' '));
    }
    return params;
}

function page(title, text) {
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${title}</title>
<style>body{font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:90vh;background:#242424;color:#eee}
div{text-align:center}h1{font-weight:600}</style></head>
<body><div><h1>${title}</h1><p>${text}</p></div></body></html>`;
}

// ---------- sign-in ----------

/**
 * Runs the browser sign-in flow. Resolves with Google's token response
 * ({access_token, refresh_token, expires_in, ...}).
 */
export function signIn(clientId, clientSecret, cancellable = null) {
    return new Promise((resolve, reject) => {
        if (!clientId)
            throw new Error('Client ID не задан');

        const server = new Soup.Server({});
        const verifier = randomString(64);
        const state = randomString(32);
        let done = false;
        let timeoutId = 0;
        let cancelId = 0;

        const finish = (error, value) => {
            if (done)
                return;
            done = true;
            if (timeoutId)
                GLib.source_remove(timeoutId);
            if (cancelId) {
                // g_cancellable_disconnect() deadlocks when called from the
                // ::cancelled handler itself, so do it once that has returned.
                const id = cancelId;
                cancelId = 0;
                GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                    cancellable.disconnect(id);
                    return GLib.SOURCE_REMOVE;
                });
            }
            // Let the HTTP response flush before shutting the server down.
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
                server.disconnect();
                return GLib.SOURCE_REMOVE;
            });
            if (error)
                reject(error);
            else
                resolve(value);
        };

        server.listen_local(0, Soup.ServerListenOptions.IPV4_ONLY);
        const port = server.get_uris()[0].get_port();
        const redirectUri = `http://127.0.0.1:${port}`;

        server.add_handler(null, (_srv, msg) => {
            const uri = msg.get_uri();
            const respond = (status, title, text) => {
                msg.set_status(status, null);
                msg.set_response('text/html; charset=utf-8', Soup.MemoryUse.COPY,
                    new TextEncoder().encode(page(title, text)));
            };

            if (uri.get_path() !== '/') {
                respond(404, 'Not found', '');
                return;
            }

            let params;
            try {
                params = parseQuery(uri.get_query());
            } catch {
                respond(400, 'Ошибка', 'Неверный ответ авторизации.');
                return;
            }
            // Ignore anything that doesn't carry our state, errors included:
            // another local process must not be able to cancel the sign-in.
            if (params.state !== state) {
                respond(400, 'Ошибка', 'Неверный ответ авторизации.');
                return;
            }
            if (params.error) {
                respond(200, 'Вход отменён', 'Можно закрыть эту вкладку.');
                finish(new Error(`Google вернул ошибку: ${params.error}`));
                return;
            }
            if (!params.code) {
                respond(400, 'Ошибка', 'Неверный ответ авторизации.');
                return;
            }

            respond(200, 'Готово', 'Вход выполнен. Можно закрыть эту вкладку и вернуться в GNOME.');
            postForm(TOKEN_URL, {
                code: params.code,
                client_id: clientId,
                client_secret: clientSecret || undefined,
                redirect_uri: redirectUri,
                grant_type: 'authorization_code',
                code_verifier: verifier,
            }).then(({status, json}) => {
                if (status !== 200)
                    throw new Error(`Обмен кода не удался (${status}): ${json.error_description ?? json.error ?? ''}`);
                finish(null, json);
            }).catch(e => finish(e));
        });

        timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, SIGN_IN_TIMEOUT_SECONDS, () => {
            timeoutId = 0;
            finish(new Error('Время ожидания входа истекло'));
            return GLib.SOURCE_REMOVE;
        });
        if (cancellable)
            cancelId = cancellable.connect(() => finish(new Error('Вход отменён')));

        const url = `${AUTH_URL}?${encodeForm({
            client_id: clientId,
            redirect_uri: redirectUri,
            response_type: 'code',
            scope: SCOPE,
            code_challenge: sha256Base64Url(verifier),
            code_challenge_method: 'S256',
            state,
            access_type: 'offline',
            prompt: 'consent',
        })}`;

        try {
            Gio.AppInfo.launch_default_for_uri(url, null);
        } catch (e) {
            finish(e);
        }
    });
}

export async function refreshAccessToken(clientId, clientSecret, refreshToken) {
    const {status, json} = await postForm(TOKEN_URL, {
        client_id: clientId,
        client_secret: clientSecret || undefined,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
    });
    if (status === 400 || status === 401) {
        if (json.error === 'invalid_grant' || json.error === 'invalid_client' || json.error === 'unauthorized_client')
            throw new AuthError(json.error_description ?? json.error, json.error);
    }
    if (status !== 200)
        throw new Error(`Не удалось обновить токен (${status}): ${json.error_description ?? json.error ?? ''}`);
    return json;
}

export async function revoke(token) {
    try {
        await postForm(REVOKE_URL, {token});
    } catch (e) {
        // Best effort: the local token is removed anyway.
        console.warn(`google-tasks: revoke failed: ${e.message}`);
    }
}
