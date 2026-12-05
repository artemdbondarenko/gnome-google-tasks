// Thin client for the Google Tasks REST API v1.

import GLib from 'gi://GLib';

import {
    AuthError, encodeForm, httpRequest, loadRefreshToken, refreshAccessToken,
} from './auth.js';

const BASE = 'https://tasks.googleapis.com/tasks/v1';

function nowSeconds() {
    return GLib.get_monotonic_time() / 1e6;
}

export class TasksClient {
    constructor(settings) {
        this._settings = settings;
        this.reset();
    }

    /** Forget cached tokens (after sign-in/out or a client ID change). */
    reset() {
        this._accessToken = null;
        this._expiresAt = 0;
        this._refreshToken = undefined;
    }

    get configured() {
        return this._settings.get_string('client-id').trim() !== '';
    }

    async hasAccount() {
        if (this._refreshToken === undefined)
            this._refreshToken = await loadRefreshToken();
        return !!this._refreshToken;
    }

    async _token() {
        if (this._accessToken && nowSeconds() < this._expiresAt - 60)
            return this._accessToken;
        if (!await this.hasAccount())
            throw new AuthError('not signed in');

        const json = await refreshAccessToken(
            this._settings.get_string('client-id').trim(),
            this._settings.get_string('client-secret').trim(),
            this._refreshToken);
        this._accessToken = json.access_token;
        this._expiresAt = nowSeconds() + (json.expires_in ?? 3600);
        return this._accessToken;
    }

    async _call(method, path, {query = null, body = null} = {}, retry = true) {
        const token = await this._token();
        let url = `${BASE}${path}`;
        if (query)
            url += `?${encodeForm(query)}`;

        const res = await httpRequest(method, url, {
            headers: {Authorization: `Bearer ${token}`},
            body: body !== null ? JSON.stringify(body) : null,
            contentType: 'application/json',
        });

        if (res.status === 401 && retry) {
            this._accessToken = null;
            return this._call(method, path, {query, body}, false);
        }
        if (res.status < 200 || res.status >= 300) {
            let detail = '';
            try {
                detail = JSON.parse(res.text).error?.message ?? '';
            } catch {}
            throw new Error(`Google Tasks API ${res.status}${detail ? `: ${detail}` : ''}`);
        }
        return res.text ? JSON.parse(res.text) : null;
    }

    async _paginate(path, query) {
        const items = [];
        let pageToken;
        do {
            const page = await this._call('GET', path, {query: {...query, pageToken}});
            items.push(...(page?.items ?? []));
            pageToken = page?.nextPageToken;
        } while (pageToken);
        return items;
    }

    getLists() {
        return this._paginate('/users/@me/lists', {maxResults: 100});
    }

    insertList(title) {
        return this._call('POST', '/users/@me/lists', {body: {title}});
    }

    getTasks(listId) {
        return this._paginate(`/lists/${encodeURIComponent(listId)}/tasks`, {
            maxResults: 100,
            showCompleted: true,
            showHidden: true,
        });
    }

    insertTask(listId, task) {
        return this._call('POST', `/lists/${encodeURIComponent(listId)}/tasks`, {body: task});
    }

    patchTask(listId, taskId, patch) {
        return this._call('PATCH',
            `/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(taskId)}`, {body: patch});
    }

    deleteTask(listId, taskId) {
        return this._call('DELETE',
            `/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(taskId)}`);
    }
}
