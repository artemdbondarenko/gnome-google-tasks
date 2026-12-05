import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {TasksClient} from './lib/api.js';
import {AuthError, abortAll} from './lib/auth.js';
import * as Dates from './lib/dates.js';
import {splitEmoji, normalizeListName, stemListName} from './lib/names.js';

Gio._promisify(Gio.File.prototype, 'load_contents_async');
Gio._promisify(Gio.File.prototype, 'replace_contents_bytes_async', 'replace_contents_finish');

const CACHE_VERSION = 1;

function vbox(props = {}) {
    const box = new St.BoxLayout(props);
    box.get_layout_manager().orientation = Clutter.Orientation.VERTICAL;
    return box;
}

function smallButton(label, styleClass = '') {
    return new St.Button({
        label,
        style_class: `button gtasks-small-button ${styleClass}`,
        can_focus: true,
    });
}

/**
 * Tasks with a due date first, earliest on top; then tasks without one,
 * oldest first. The API has no creation time, but Google adds new tasks at
 * the top of a list, so the oldest ones are those with the largest position.
 */
function compareTasks(a, b) {
    const da = Dates.dueToDate(a.due);
    const db = Dates.dueToDate(b.due);
    if (da && db && da !== db)
        return da < db ? -1 : 1;
    if (!!da !== !!db)
        return da ? -1 : 1;
    return (b.position ?? '').localeCompare(a.position ?? '');
}

// Jira-like: blocker (red), major (yellow), minor (grey).
const PRIORITY_ICONS = ['priority-urgent.svg', 'priority-medium.svg', 'priority-low.svg'];

// ---------- hover popup ----------

const TOOLTIP_DELAY_MS = 450;
let _tooltip = null;
let _tooltipTimer = 0;

function hideTooltip() {
    if (_tooltipTimer) {
        GLib.source_remove(_tooltipTimer);
        _tooltipTimer = 0;
    }
    _tooltip?.destroy();
    _tooltip = null;
}

function scheduleTooltip(anchor, title, notes, due, completed) {
    hideTooltip();
    _tooltipTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TOOLTIP_DELAY_MS, () => {
        _tooltipTimer = 0;
        if (anchor.hover && anchor.get_stage())
            showTooltip(title, notes, due, completed);
        return GLib.SOURCE_REMOVE;
    });
}

function showTooltip(title, notes, due, completed) {
    hideTooltip();
    const box = vbox({style_class: 'gtasks-tooltip'});
    const dueText = due ? `Срок: ${Dates.formatLongDate(due, completed)}` : '';
    const dueClass = `gtasks-tooltip-due${due && !completed && Dates.isOverdue(due) ? ' overdue' : ''}`;
    for (const [text, cls] of [
        [title, 'gtasks-tooltip-title'],
        [dueText, dueClass],
        [notes, 'gtasks-tooltip-notes'],
    ]) {
        if (!text)
            continue;
        const label = new St.Label({text, style_class: cls});
        label.clutter_text.line_wrap = true;
        label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        box.add_child(label);
    }
    Main.layoutManager.uiGroup.add_child(box);
    Main.layoutManager.uiGroup.set_child_above_sibling(box, null);

    // Next to the pointer, kept inside the monitor.
    const [px, py] = global.get_pointer();
    const monitor = Main.layoutManager.currentMonitor;
    const [, natW] = box.get_preferred_width(-1);
    const width = Math.min(natW, monitor.width - 20);
    const [, natH] = box.get_preferred_height(width);
    let x = px + 14;
    let y = py + 18;
    if (x + width > monitor.x + monitor.width - 10)
        x = Math.max(monitor.x + 10, px - width - 14);
    if (y + natH > monitor.y + monitor.height - 10)
        y = Math.max(monitor.y + 10, py - natH - 10);
    box.set_position(Math.round(x), Math.round(y));
    _tooltip = box;
}

// ---------- one task row (with an inline editor) ----------

const TaskItem = GObject.registerClass(
class TaskItem extends PopupMenu.PopupBaseMenuItem {
    _init(task, {depth = 0, handlers}) {
        super._init({activate: false, can_focus: false, style_class: 'gtasks-task'});
        this._task = task;
        this._handlers = handlers;
        this._confirmDelete = false;

        const completed = task.status === 'completed';
        const content = vbox({x_expand: true, style_class: 'gtasks-task-content'});
        if (depth > 0)
            content.add_style_class_name('gtasks-subtask');
        this.add_child(content);

        // Top row: checkbox + title/meta.
        const row = new St.BoxLayout({x_expand: true, style_class: 'gtasks-task-row'});
        content.add_child(row);

        const checkIcon = new St.Icon({icon_name: 'object-select-symbolic', style_class: 'gtasks-check-icon'});
        checkIcon.opacity = completed ? 255 : 0;
        const check = new St.Button({
            style_class: `gtasks-check${completed ? ' checked' : ''}`,
            child: checkIcon,
            y_align: Clutter.ActorAlign.START,
            can_focus: true,
            accessible_name: completed ? 'Вернуть в работу' : 'Отметить выполненной',
        });
        check.connect('clicked', () => this._handlers.onToggle(this._task));
        row.add_child(check);

        const textBox = vbox({x_expand: true});
        const title = new St.Label({
            text: task.title || '(без названия)',
            style_class: `gtasks-title${completed ? ' completed' : ''}`,
            x_expand: true,
        });
        // Up to two lines; the height cap is in the stylesheet (.gtasks-title max-height),
        // Pango then ellipsizes the end of the second line.
        title.clutter_text.line_wrap = true;
        title.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        textBox.add_child(title);

        const meta = [];
        const due = Dates.dueToDate(task.due);
        if (due)
            meta.push(Dates.formatDate(due));
        if (task.notes)
            meta.push(task.notes.split('\n')[0]);
        if (meta.length) {
            const metaLabel = new St.Label({
                text: meta.join(' · '),
                style_class: 'gtasks-meta',
            });
            if (!completed && Dates.isOverdue(due))
                metaLabel.add_style_class_name('overdue');
            metaLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            textBox.add_child(metaLabel);
        }

        const textButton = new St.Button({
            child: textBox,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            style_class: 'gtasks-text-button',
            can_focus: true,
        });
        textButton.connect('clicked', () => {
            hideTooltip();
            this._handlers.onEdit(this);
        });
        row.add_child(textButton);

        // Hover popup with the full title, due date and notes.
        if (task.notes || due) {
            textButton.connect('notify::hover', () => {
                if (textButton.hover && !this.editing)
                    scheduleTooltip(textButton, task.title, task.notes, due, completed);
                else
                    hideTooltip();
            });
            this.connect('destroy', () => hideTooltip());
        }

        this._content = content;
        this._editor = null;
    }

    get task() {
        return this._task;
    }

    get editing() {
        return this._editor !== null;
    }

    openEditor() {
        if (this._editor)
            return;
        const t = this._task;
        const editor = vbox({style_class: 'gtasks-editor', x_expand: true});

        this._titleEntry = new St.Entry({
            text: t.title ?? '', hint_text: 'Название', x_expand: true, can_focus: true,
            style_class: 'gtasks-entry',
        });
        this._notesEntry = new St.Entry({
            text: t.notes ?? '', hint_text: 'Заметка', x_expand: true, can_focus: true,
            style_class: 'gtasks-entry',
        });
        this._dueEntry = new St.Entry({
            text: Dates.dueToDate(t.due), hint_text: 'Срок: ГГГГ-ММ-ДД', x_expand: true, can_focus: true,
            style_class: 'gtasks-entry',
        });
        for (const e of [this._titleEntry, this._notesEntry, this._dueEntry])
            e.clutter_text.connect('activate', () => this._save());

        const dueRow = new St.BoxLayout({style_class: 'gtasks-editor-row', x_expand: true});
        dueRow.add_child(this._dueEntry);
        for (const [label, value] of [['Сегодня', 0], ['Завтра', 1], ['×', null]]) {
            const b = smallButton(label);
            b.connect('clicked', () => {
                this._dueEntry.text = value === null ? '' : Dates.todayStr(value);
                this._dueEntry.remove_style_class_name('gtasks-entry-error');
            });
            dueRow.add_child(b);
        }

        const actions = new St.BoxLayout({style_class: 'gtasks-editor-row', x_expand: true});
        this._deleteButton = smallButton('Удалить', 'gtasks-delete');
        this._deleteButton.connect('clicked', () => {
            if (!this._confirmDelete) {
                this._confirmDelete = true;
                this._deleteButton.label = 'Точно удалить?';
                return;
            }
            this._handlers.onDelete(this._task);
        });
        actions.add_child(this._deleteButton);
        actions.add_child(new St.Widget({x_expand: true}));
        const cancel = smallButton('Отмена');
        cancel.connect('clicked', () => this._handlers.onEdit(this));
        actions.add_child(cancel);
        const save = smallButton('Сохранить', 'default');
        save.connect('clicked', () => this._save());
        actions.add_child(save);

        editor.add_child(this._titleEntry);
        editor.add_child(this._notesEntry);
        editor.add_child(dueRow);
        editor.add_child(actions);
        this._content.add_child(editor);
        this._editor = editor;
        this._titleEntry.grab_key_focus();
    }

    closeEditor() {
        if (!this._editor)
            return;
        this._editor.destroy();
        this._editor = null;
        this._confirmDelete = false;
    }

    _save() {
        const title = this._titleEntry.text.trim();
        const notes = this._notesEntry.text.trim();
        const due = this._dueEntry.text.trim();
        if (due && !Dates.isValidDate(due)) {
            this._dueEntry.add_style_class_name('gtasks-entry-error');
            this._dueEntry.grab_key_focus();
            return;
        }
        if (!title) {
            this._titleEntry.add_style_class_name('gtasks-entry-error');
            this._titleEntry.grab_key_focus();
            return;
        }
        this._handlers.onSave(this._task, {
            title,
            notes: notes || null,
            due: Dates.dateToDue(due),
        });
    }
});

// ---------- panel button ----------

const Indicator = GObject.registerClass(
class Indicator extends PanelMenu.Button {
    _init(extension) {
        super._init(0.0, 'Google Tasks');
        this._ext = extension;
        this._settings = extension.getSettings();
        this._client = new TasksClient(this._settings);
        this._cacheFile = Gio.File.new_for_path(
            GLib.build_filenamev([GLib.get_user_cache_dir(), 'google-tasks-extension', 'cache.json']));

        this._lists = [];
        this._tasksByList = {};
        this._targetListId = null; // chosen with "+" until the menu closes
        this._state = 'idle'; // idle | loading | setup | signin | error
        this._error = '';
        this._editingItem = null;
        this._expandOverrides = new Map();
        this._renderPending = false;
        this._refreshing = false;
        this._needRefresh = false; // another refresh was asked for while one was running
        this._mutationGen = 0; // bumped by every local change
        this._mutationsInFlight = 0;
        this._destroyed = false;
        this._timerId = 0;

        // Panel: icon + counter.
        const box = new St.BoxLayout({style_class: 'panel-status-menu-box'});
        box.add_child(new St.Icon({
            gicon: Gio.icon_new_for_string(`${extension.path}/icons/google-tasks-symbolic.svg`),
            style_class: 'system-status-icon',
        }));
        this._counter = new St.Label({
            style_class: 'gtasks-counter',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        box.add_child(this._counter);
        this.add_child(box);

        this._buildMenu();

        this.menu.connect('open-state-changed', (_menu, open) => {
            if (open) {
                this._refresh();
            } else {
                hideTooltip();
                this._closeEditor();
                this._newEntry.text = '';
                this._expandOverrides.clear();
                this._targetListId = null;
                this._render();
            }
        });

        this._settingsIds = [
            this._settings.connect('changed::show-completed', () => {
                this._render();
                this._refresh(); // completed tasks are fetched only when shown
            }),
            this._settings.connect('changed::show-counter', () => this._render()),
            this._settings.connect('changed::priority-lists', () => this._render()),
            this._settings.connect('changed::sync-interval', () => this._startTimer()),
            this._settings.connect('changed::auth-generation', () => this._onAuthChanged()),
            this._settings.connect('changed::client-id', () => this._onAuthChanged()),
            this._settings.connect('changed::client-secret', () => this._onAuthChanged()),
        ];
        this.connect('destroy', () => this._onDestroy());

        this._loadCache().then(() => this._refresh());
        this._startTimer();
    }

    // ----- menu skeleton -----

    _buildMenu() {
        this.menu.box.add_style_class_name('gtasks-menu');

        this._statusItem = new PopupMenu.PopupMenuItem('', {reactive: false, can_focus: false});
        this._statusItem.label.clutter_text.line_wrap = true;
        this._statusItem.add_style_class_name('gtasks-status');
        this.menu.addMenuItem(this._statusItem);

        this._actionItem = new PopupMenu.PopupMenuItem('');
        this._actionItem.connect('activate', () => this._openPrefs());
        this.menu.addMenuItem(this._actionItem);

        // Scrollable task area: one section per task list.
        this._tasksSection = new PopupMenu.PopupMenuSection();
        const scroll = new St.ScrollView({
            style_class: 'gtasks-scroll',
            overlay_scrollbars: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
        });
        scroll.set_child(this._tasksSection.actor);
        const scrollSection = new PopupMenu.PopupMenuSection();
        scrollSection.actor.add_child(scroll);
        this.menu.addMenuItem(scrollSection);
        this._scroll = scroll;

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // New task entry (goes to the target list, chosen with "+" on a section).
        this._newItem = new PopupMenu.PopupBaseMenuItem({
            activate: false, can_focus: false, hover: false, style_class: 'gtasks-new',
        });
        this._newEntry = new St.Entry({
            hint_text: 'Новая задача…',
            x_expand: true,
            can_focus: true,
            style_class: 'gtasks-entry',
        });
        this._newEntry.clutter_text.connect('activate', () => this._addTask());
        this._newItem.add_child(this._newEntry);
        this.menu.addMenuItem(this._newItem);

        // Bottom toolbar.
        const toolbar = new PopupMenu.PopupBaseMenuItem({
            activate: false, can_focus: false, hover: false, style_class: 'gtasks-toolbar',
        });
        this._syncLabel = new St.Label({
            style_class: 'gtasks-meta',
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        });
        toolbar.add_child(this._syncLabel);

        this._completedButton = this._iconButton('object-select-symbolic', 'Показать выполненные', () => {
            this._settings.set_boolean('show-completed', !this._settings.get_boolean('show-completed'));
        });
        this._completedButton.toggle_mode = true;
        toolbar.add_child(this._completedButton);
        toolbar.add_child(this._iconButton('view-refresh-symbolic', 'Обновить', () => this._refresh()));
        toolbar.add_child(this._iconButton('emblem-system-symbolic', 'Настройки', () => this._openPrefs()));
        this.menu.addMenuItem(toolbar);

        this._render();
    }

    _iconButton(iconName, accessibleName, callback, extraClass = '') {
        const button = new St.Button({
            style_class: `icon-button gtasks-icon-button ${extraClass}`,
            child: new St.Icon({icon_name: iconName}),
            accessible_name: accessibleName,
            can_focus: true,
        });
        button.connect('clicked', callback);
        return button;
    }

    _openPrefs() {
        this.menu.close();
        this._ext.openPreferences();
    }

    _startTimer() {
        if (this._timerId)
            GLib.source_remove(this._timerId);
        const minutes = Math.max(1, this._settings.get_int('sync-interval'));
        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, minutes * 60, () => {
            this._refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _onAuthChanged() {
        this._client.reset();
        this._refresh();
    }

    // ----- data -----

    /** Priority rank of a list: index in "priority-lists" (matched by name; emoji, case and word endings ignored), or -1. */
    _priorityRank(list) {
        const stem = stemListName(list.title);
        return this._settings.get_strv('priority-lists').map(stemListName).indexOf(stem);
    }

    /** Priority lists first, in the configured order; the rest alphabetically. */
    _orderedLists() {
        const rank = l => {
            const r = this._priorityRank(l);
            return r < 0 ? Infinity : r;
        };
        const name = l => normalizeListName(l.title);
        return [...this._lists].sort((a, b) =>
            (rank(a) - rank(b) || 0) || name(a).localeCompare(name(b)));
    }

    /** Where new tasks go: the list picked with "+", else the first priority list («Срочные»), else the first list. */
    _targetList() {
        const ordered = this._orderedLists();
        return ordered.find(l => l.id === this._targetListId) ??
            ordered.find(l => this._priorityRank(l) === 0) ??
            ordered[0] ?? null;
    }

    async _refresh() {
        if (this._destroyed)
            return;
        if (this._refreshing) {
            this._needRefresh = true;
            return;
        }
        this._refreshing = true;
        this._needRefresh = false;
        try {
            if (!this._client.configured) {
                this._setState('setup');
                return;
            }
            if (!await this._client.hasAccount()) {
                this._clearData();
                this._setState('signin');
                return;
            }
            this._setState('loading');

            const gen = this._mutationGen;
            const includeCompleted = this._settings.get_boolean('show-completed');
            const lists = await this._client.getLists();
            if (this._destroyed)
                return;
            const results = await Promise.all(lists.map(l => this._client.getTasks(l.id, includeCompleted)));
            if (this._destroyed)
                return;
            // A task was added/changed meanwhile, or a change is still on its way to
            // Google: this snapshot may not have it and would undo it on screen.
            // Keep the local state and fetch again once the changes have landed.
            if (gen !== this._mutationGen || this._mutationsInFlight > 0) {
                this._needRefresh = true;
                this._setState('idle');
                return;
            }
            this._lists = lists.map(l => ({id: l.id, title: l.title}));
            this._tasksByList = {};
            lists.forEach((l, i) => {
                this._tasksByList[l.id] = results[i];
            });
            this._lastSync = GLib.DateTime.new_now_local();
            this._setState('idle');
            this._saveCache();
        } catch (e) {
            if (this._destroyed)
                return;
            if (e instanceof AuthError) {
                if (!await this._client.hasAccount().catch(() => true))
                    this._clearData();
                this._setState('signin');
            } else {
                console.error(`google-tasks: refresh failed: ${e.message}`);
                this._error = e.message;
                this._setState('error');
            }
        } finally {
            this._refreshing = false;
            if (this._needRefresh && this._mutationsInFlight === 0 && !this._destroyed)
                this._refresh();
        }
    }

    /** Signed out: forget the old account's tasks, on screen and on disk. */
    _clearData() {
        if (!this._lists.length && !Object.keys(this._tasksByList).length)
            return;
        this._lists = [];
        this._tasksByList = {};
        this._lastSync = null;
        this._cacheFile.delete_async(GLib.PRIORITY_DEFAULT, null, (file, res) => {
            try {
                file.delete_finish(res);
            } catch (e) {
                if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                    console.warn(`google-tasks: cache not deleted: ${e.message}`);
            }
        });
    }

    _setState(state) {
        this._state = state;
        this._render();
    }

    async _mutate(description, localChange, remoteCall) {
        this._mutationGen++;
        this._mutationsInFlight++;
        localChange();
        this._render();
        try {
            await remoteCall();
            this._saveCache();
        } catch (e) {
            if (this._destroyed)
                return;
            console.error(`google-tasks: ${description} failed: ${e.message}`);
            Main.notify('Google Tasks', `Не удалось ${description}: ${e.message}`);
            this._needRefresh = true;
        } finally {
            this._mutationsInFlight--;
            if (this._needRefresh && this._mutationsInFlight === 0 && !this._destroyed)
                this._refresh();
        }
    }

    _replaceTask(listId, oldId, task) {
        const tasks = this._tasksByList[listId] ?? [];
        const i = tasks.findIndex(t => t.id === oldId);
        if (i >= 0)
            tasks[i] = task;
        this._render();
    }

    _toggleTask(listId, task) {
        if (task.id.startsWith('local-'))
            return; // not saved on Google yet
        const done = task.status !== 'completed';
        this._mutate(done ? 'отметить задачу' : 'вернуть задачу',
            () => {
                task.status = done ? 'completed' : 'needsAction';
                task.completed = done ? Dates.nowRfc3339() : undefined;
            },
            async () => {
                const updated = await this._client.patchTask(listId, task.id,
                    done ? {status: 'completed'} : {status: 'needsAction', completed: null});
                this._replaceTask(listId, task.id, updated);
            });
    }

    _addTask() {
        const title = this._newEntry.text.trim();
        const list = this._targetList();
        if (!title || !list || this._state === 'setup' || this._state === 'signin')
            return;
        this._newEntry.text = '';
        const listId = list.id;
        const tempId = `local-${GLib.uuid_string_random()}`;
        const temp = {id: tempId, title, status: 'needsAction', position: ''};
        this._mutate('добавить задачу',
            () => {
                this._tasksByList[listId] ??= [];
                this._tasksByList[listId].unshift(temp);
            },
            async () => {
                const created = await this._client.insertTask(listId, {title});
                this._replaceTask(listId, tempId, created);
            });
    }

    _saveTask(listId, task, patch) {
        this._closeEditor();
        this._mutate('сохранить задачу',
            () => Object.assign(task, patch),
            async () => {
                const updated = await this._client.patchTask(listId, task.id, patch);
                this._replaceTask(listId, task.id, updated);
            });
    }

    _deleteTask(listId, task) {
        this._closeEditor();
        this._mutate('удалить задачу',
            () => {
                // Google deletes subtasks together with the parent.
                this._tasksByList[listId] = (this._tasksByList[listId] ?? [])
                    .filter(t => t.id !== task.id && t.parent !== task.id);
            },
            () => this._client.deleteTask(listId, task.id));
    }

    _setTarget(listId) {
        this._targetListId = listId;
        this._updateNewEntry();
        this._newEntry.grab_key_focus();
    }

    _toggleCollapsed(listId, isCollapsed) {
        this._expandOverrides.set(listId, isCollapsed);
        this._render();
    }

    _updateNewEntry() {
        const list = this._targetList();
        const multiple = this._lists.length > 1;
        this._newEntry.hint_text = list && multiple
            ? `Новая задача в «${list.title}»…`
            : 'Новая задача…';
    }

    // ----- editor -----

    _toggleEditor(item) {
        if (this._editingItem === item) {
            this._closeEditor();
            return;
        }
        this._closeEditor();
        if (item.task.id.startsWith('local-'))
            return; // not saved on Google yet
        hideTooltip();
        this._editingItem = item;
        item.openEditor();
    }

    _closeEditor() {
        if (!this._editingItem)
            return;
        this._editingItem.closeEditor();
        this._editingItem = null;
        if (this._renderPending)
            this._render();
    }

    // ----- rendering -----

    _render() {
        if (this._destroyed)
            return;

        const configured = this._state !== 'setup' && this._state !== 'signin';
        const lists = this._orderedLists();
        const openOf = id => (this._tasksByList[id] ?? []).filter(t => !t.deleted && t.status !== 'completed');

        // Panel counter: open tasks of the first non-empty group, in that group's colour.
        const firstGroup = lists.find(l => openOf(l.id).length > 0);
        const count = firstGroup ? openOf(firstGroup.id).length : 0;
        this._counter.text = String(count);
        this._counter.visible = configured && count > 0 &&
            this._settings.get_boolean('show-counter');
        for (let i = 0; i < PRIORITY_ICONS.length; i++)
            this._counter.remove_style_class_name(`priority-${i}`);
        const rank = firstGroup ? this._priorityRank(firstGroup) : -1;
        if (rank >= 0)
            this._counter.add_style_class_name(`priority-${Math.min(rank, PRIORITY_ICONS.length - 1)}`);

        // Status + action rows.
        const status = {
            setup: 'Укажи OAuth Client ID в настройках расширения.',
            signin: 'Нужно войти в аккаунт Google.',
            error: `Ошибка синхронизации: ${this._error}`,
        }[this._state];
        this._statusItem.label.text = status ?? '';
        this._statusItem.visible = !!status;
        this._actionItem.label.text = this._state === 'setup' ? 'Открыть настройки' : 'Войти в Google…';
        this._actionItem.visible = !configured;
        this._newItem.visible = configured && lists.length > 0;
        this._scroll.visible = configured;
        this._updateNewEntry();

        const showCompleted = this._settings.get_boolean('show-completed');
        this._completedButton.checked = showCompleted;
        this._completedButton.accessible_name = showCompleted ? 'Скрыть выполненные' : 'Показать выполненные';

        this._syncLabel.text = this._state === 'loading'
            ? 'Синхронизация…'
            : this._lastSync ? `Обновлено в ${this._lastSync.format('%H:%M')}` : '';

        // Don't rebuild rows under an open editor; do it when it closes.
        if (this._editingItem) {
            this._renderPending = true;
            return;
        }
        this._renderPending = false;
        this._tasksSection.removeAll();
        if (!configured)
            return;

        // Only non-empty groups; the first one is expanded by default, the rest collapsed.
        // Clicking a header overrides that until the menu closes.
        const visibleOf = id => (this._tasksByList[id] ?? [])
            .filter(t => !t.deleted && (showCompleted || t.status !== 'completed'));
        const visible = lists.filter(l => visibleOf(l.id).length > 0);
        const showHeaders = lists.length > 1;
        visible.forEach((list, i) => {
            const expanded = this._expandOverrides.get(list.id) ?? i === 0;
            const isCollapsed = showHeaders && !expanded;
            if (showHeaders)
                this._renderHeader(list, openOf(list.id).length, isCollapsed);
            if (!isCollapsed)
                this._renderListTasks(list, showCompleted, showHeaders);
        });

        if (visible.length === 0 && lists.length > 0 && this._state !== 'loading') {
            const empty = new PopupMenu.PopupMenuItem('Задач нет 🎉', {reactive: false});
            empty.add_style_class_name('gtasks-empty');
            this._tasksSection.addMenuItem(empty);
        }
    }

    _renderHeader(list, openCount, isCollapsed) {
        const item = new PopupMenu.PopupBaseMenuItem({
            activate: false, can_focus: false, style_class: 'gtasks-list-header',
        });
        if (this._priorityRank(list) >= 0)
            item.add_style_class_name(`priority-${Math.min(this._priorityRank(list), 2)}`);
        const {emoji, name} = splitEmoji(list.title);

        const box = new St.BoxLayout({x_expand: true, style_class: 'gtasks-list-header-box'});
        box.add_child(new St.Icon({
            icon_name: isCollapsed ? 'pan-end-symbolic' : 'pan-down-symbolic',
            style_class: 'gtasks-list-arrow',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const rank = this._priorityRank(list);
        if (rank >= 0) {
            box.add_child(new St.Icon({
                gicon: Gio.icon_new_for_string(
                    `${this._ext.path}/icons/${PRIORITY_ICONS[Math.min(rank, PRIORITY_ICONS.length - 1)]}`),
                style_class: 'gtasks-priority-icon',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        } else if (emoji) {
            box.add_child(new St.Label({
                text: emoji, style_class: 'gtasks-list-emoji', y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        const title = new St.Label({
            text: name || list.title, style_class: 'gtasks-list-title',
            x_expand: true, y_align: Clutter.ActorAlign.CENTER,
        });
        title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        box.add_child(title);
        if (openCount > 0) {
            box.add_child(new St.Label({
                text: String(openCount), style_class: 'gtasks-list-count', y_align: Clutter.ActorAlign.CENTER,
            }));
        }

        const toggle = new St.Button({
            child: box, x_expand: true, x_align: Clutter.ActorAlign.FILL,
            style_class: 'gtasks-text-button', can_focus: true,
            accessible_name: isCollapsed ? `Развернуть «${list.title}»` : `Свернуть «${list.title}»`,
        });
        toggle.connect('clicked', () => this._toggleCollapsed(list.id, isCollapsed));
        item.add_child(toggle);

        const add = this._iconButton('list-add-symbolic', `Добавить задачу в «${list.title}»`,
            () => this._setTarget(list.id), 'gtasks-list-add');
        if (this._targetList()?.id === list.id)
            add.add_style_class_name('active');
        item.add_child(add);

        this._tasksSection.addMenuItem(item);
    }

    _renderListTasks(list, showCompleted, indented) {
        const tasks = (this._tasksByList[list.id] ?? []).filter(t => !t.deleted);
        const open = tasks.filter(t => t.status !== 'completed');
        const handlers = {
            onToggle: t => this._toggleTask(list.id, t),
            onEdit: item => this._toggleEditor(item),
            onSave: (t, patch) => this._saveTask(list.id, t, patch),
            onDelete: t => this._deleteTask(list.id, t),
        };
        const add = (t, depth) => {
            const item = new TaskItem(t, {depth, handlers});
            if (indented)
                item.add_style_class_name('gtasks-in-section');
            this._tasksSection.addMenuItem(item);
        };

        // Open tasks as a tree (subtasks under parents).
        const openIds = new Set(open.map(t => t.id));
        const children = new Map();
        const roots = [];
        for (const t of open) {
            if (t.parent && openIds.has(t.parent)) {
                if (!children.has(t.parent))
                    children.set(t.parent, []);
                children.get(t.parent).push(t);
            } else {
                roots.push(t);
            }
        }
        roots.sort(compareTasks);
        for (const t of roots) {
            add(t, 0);
            for (const c of (children.get(t.id) ?? []).sort(compareTasks))
                add(c, 1);
        }

        if (open.length === 0 && this._state !== 'loading') {
            const empty = new PopupMenu.PopupMenuItem(
                tasks.length ? 'Все задачи выполнены 🎉' : 'Задач нет', {reactive: false});
            empty.add_style_class_name('gtasks-empty');
            if (indented)
                empty.add_style_class_name('gtasks-in-section');
            this._tasksSection.addMenuItem(empty);
        }

        const completed = tasks.filter(t => t.status === 'completed');
        if (showCompleted && completed.length > 0) {
            const header = new PopupMenu.PopupMenuItem(`Выполнено (${completed.length})`, {reactive: false});
            header.add_style_class_name('gtasks-section-title');
            if (indented)
                header.add_style_class_name('gtasks-in-section');
            this._tasksSection.addMenuItem(header);
            completed.sort((a, b) => (b.completed ?? '').localeCompare(a.completed ?? ''));
            for (const t of completed)
                add(t, 0);
        }
    }

    // ----- cache -----

    async _loadCache() {
        try {
            const [contents] = await this._cacheFile.load_contents_async(null);
            const data = JSON.parse(new TextDecoder().decode(contents));
            if (data.version !== CACHE_VERSION || this._destroyed)
                return;
            this._lists = data.lists ?? [];
            this._tasksByList = data.tasksByList ?? {};
            this._render();
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                console.warn(`google-tasks: cache not loaded: ${e.message}`);
        }
    }

    async _saveCache() {
        try {
            const dir = this._cacheFile.get_parent();
            if (!dir.query_exists(null))
                dir.make_directory_with_parents(null);
            const data = JSON.stringify({
                version: CACHE_VERSION,
                lists: this._lists,
                tasksByList: this._tasksByList,
            });
            await this._cacheFile.replace_contents_bytes_async(
                new GLib.Bytes(new TextEncoder().encode(data)), null, false,
                Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        } catch (e) {
            console.warn(`google-tasks: cache not saved: ${e.message}`);
        }
    }

    _onDestroy() {
        this._destroyed = true;
        hideTooltip();
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = 0;
        }
        for (const id of this._settingsIds)
            this._settings.disconnect(id);
        this._settingsIds = [];
    }
});

export default class GoogleTasksExtension extends Extension {
    enable() {
        this._indicator = new Indicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator, 0, 'right');
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
        abortAll();
    }
}
