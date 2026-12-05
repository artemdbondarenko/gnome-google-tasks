import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import * as Auth from './lib/auth.js';
import {TasksClient} from './lib/api.js';
import {stemListName} from './lib/names.js';

const CONSOLE_URL = 'https://console.cloud.google.com/apis/credentials';

export default class GoogleTasksPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings;
        window.set_default_size(620, 640);

        const page = new Adw.PreferencesPage({title: 'Google Tasks', icon_name: 'object-select-symbolic'});
        window.add(page);

        // ----- account -----
        const account = new Adw.PreferencesGroup({
            title: 'Аккаунт Google',
            description: 'Нужен свой OAuth Client ID типа «Desktop app» из Google Cloud Console ' +
                'с включённым Google Tasks API. Пошаговая инструкция есть в README.',
        });
        page.add(account);

        const consoleRow = new Adw.ActionRow({
            title: 'Открыть Google Cloud Console',
            subtitle: 'APIs & Services → Credentials',
            activatable: true,
        });
        consoleRow.add_suffix(new Gtk.Image({icon_name: 'adw-external-link-symbolic'}));
        consoleRow.connect('activated', () => Gio.AppInfo.launch_default_for_uri(CONSOLE_URL, null));
        account.add(consoleRow);

        // Saved on Enter / the apply button, not on every keystroke: each change
        // makes the extension drop its token and sync again.
        const idRow = new Adw.EntryRow({title: 'Client ID', show_apply_button: true});
        const secretRow = new Adw.PasswordEntryRow({title: 'Client secret', show_apply_button: true});
        const credentialRows = [[idRow, 'client-id'], [secretRow, 'client-secret']];
        const applyCredentials = () => {
            for (const [row, key] of credentialRows) {
                const value = row.text.trim();
                if (settings.get_string(key) !== value)
                    settings.set_string(key, value);
            }
        };
        for (const [row, key] of credentialRows) {
            row.text = settings.get_string(key);
            row.connect('apply', applyCredentials);
            account.add(row);
        }

        const statusRow = new Adw.ActionRow({title: 'Статус'});
        const button = new Gtk.Button({valign: Gtk.Align.CENTER});
        statusRow.add_suffix(button);
        account.add(statusRow);

        let signedIn = false;
        let busy = false;
        const cancellable = new Gio.Cancellable();
        window.connect('close-request', () => {
            cancellable.cancel();
            return false;
        });

        const toast = title => window.add_toast(new Adw.Toast({title, timeout: 5}));
        const bump = () => settings.set_int('auth-generation', settings.get_int('auth-generation') + 1);

        const update = async () => {
            try {
                signedIn = !!await Auth.loadRefreshToken();
            } catch (e) {
                signedIn = false;
                statusRow.subtitle = `Нет доступа к связке ключей: ${e.message}`;
            }
            if (busy)
                return;
            statusRow.subtitle = signedIn ? 'Вход выполнен' : 'Вход не выполнен';
            button.label = signedIn ? 'Выйти' : 'Войти';
            button.css_classes = [signedIn ? 'destructive-action' : 'suggested-action'];
            button.sensitive = true;
        };

        button.connect('clicked', async () => {
            if (busy)
                return;
            busy = true;
            button.sensitive = false;
            try {
                if (signedIn) {
                    if (Auth.isDevSession()) {
                        // The token came from the main session's keyring: revoking it here would sign that out too.
                        toast('Во вложенной сессии dev.sh выход отключён');
                        return;
                    }
                    const token = await Auth.loadRefreshToken();
                    if (token)
                        await Auth.revoke(token);
                    await Auth.clearRefreshToken();
                    bump();
                    toast('Вы вышли из аккаунта');
                } else {
                    applyCredentials(); // typed but not applied yet
                    const clientId = settings.get_string('client-id').trim();
                    if (!clientId) {
                        toast('Сначала вставь Client ID');
                        return;
                    }
                    statusRow.subtitle = 'В браузере открылась страница Google, подтверди доступ…';
                    const tokens = await Auth.signIn(clientId,
                        settings.get_string('client-secret').trim(), cancellable);
                    if (!tokens.refresh_token)
                        throw new Error('Google не вернул refresh token');
                    await Auth.saveRefreshToken(tokens.refresh_token);
                    bump();
                    toast('Вход выполнен');
                }
            } catch (e) {
                console.error(`google-tasks prefs: ${e.message}`);
                if (!cancellable.is_cancelled())
                    toast(e.message);
            } finally {
                busy = false;
                if (!cancellable.is_cancelled())
                    update();
            }
        });
        update();

        // ----- appearance -----
        const view = new Adw.PreferencesGroup({title: 'Отображение'});
        page.add(view);

        const counterRow = new Adw.SwitchRow({
            title: 'Счётчик в панели',
            subtitle: 'Число невыполненных задач в первой непустой группе, её цветом',
        });
        settings.bind('show-counter', counterRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        view.add(counterRow);

        const completedRow = new Adw.SwitchRow({title: 'Показывать выполненные задачи'});
        settings.bind('show-completed', completedRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        view.add(completedRow);

        // ----- task lists -----
        const listsGroup = new Adw.PreferencesGroup({
            title: 'Списки задач',
            description: 'Эти списки всегда идут в меню первыми и в указанном порядке, остальные идут ' +
                'по алфавиту, с иконками приоритета: красный блокер, жёлтый мажор, серый минор. ' +
                'Сравнивается название без учёта регистра, эмодзи и окончаний («Срочные» = «Срочная»). Счётчик в панели показывает первую непустую группу её цветом.',
        });
        page.add(listsGroup);

        const priorityRow = new Adw.EntryRow({
            title: 'Приоритетные списки (через запятую)',
            show_apply_button: true,
        });
        priorityRow.text = settings.get_strv('priority-lists').join(', ');
        const applyPriority = () => settings.set_strv('priority-lists',
            priorityRow.text.split(',').map(k => k.trim()).filter(k => k));
        priorityRow.connect('apply', applyPriority);
        listsGroup.add(priorityRow);

        const createRow = new Adw.ActionRow({
            title: 'Создать недостающие списки в Google Tasks',
            subtitle: 'Создаёт приоритетные списки, которых ещё нет в аккаунте',
        });
        const createButton = new Gtk.Button({label: 'Создать', valign: Gtk.Align.CENTER});
        createRow.add_suffix(createButton);
        listsGroup.add(createRow);
        createButton.connect('clicked', async () => {
            createButton.sensitive = false;
            applyPriority(); // typed but not applied yet
            try {
                const client = new TasksClient(settings);
                const existing = new Set((await client.getLists()).map(l => stemListName(l.title)));
                const missing = settings.get_strv('priority-lists')
                    .filter(t => !existing.has(stemListName(t)));
                for (const title of missing)
                    await client.insertList(title);
                if (missing.length)
                    bump();
                toast(missing.length ? `Создано: ${missing.join(', ')}` : 'Все списки уже есть');
            } catch (e) {
                toast(e instanceof Auth.AuthError ? 'Сначала войди в аккаунт Google' : e.message);
            } finally {
                createButton.sensitive = true;
            }
        });

        // ----- sync -----
        const sync = new Adw.PreferencesGroup({title: 'Синхронизация'});
        page.add(sync);

        const intervalRow = new Adw.SpinRow({
            title: 'Интервал фоновой синхронизации',
            subtitle: 'В минутах. При открытии меню задачи обновляются всегда.',
            adjustment: new Gtk.Adjustment({lower: 1, upper: 120, step_increment: 1, page_increment: 5}),
        });
        settings.bind('sync-interval', intervalRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        sync.add(intervalRow);
    }
}
