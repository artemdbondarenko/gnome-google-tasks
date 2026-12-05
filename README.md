# Google Tasks для GNOME Shell

Иконка в верхней панели с выпадающим списком задач из Google Tasks.

- Все непустые списки задач сразу, секциями: первая открыта, остальные свёрнуты (клик по заголовку разворачивает до закрытия меню), «+» у секции добавляет задачу в этот список.
- Приоритетные списки «Срочная», «Среднесрочная», «Несрочная» всегда идут первыми и в этом порядке, со своими иконками приоритета в духе Jira: красный блокер, жёлтый мажор, серый минор (названия настраиваются, недостающие списки можно создать из настроек). Остальные списки идут по алфавиту. У остальных списков иконкой служит эмодзи в начале названия, если он есть.
- Отметка задач выполненными одним кликом, подзадачи с отступом.
- Внутри списка сначала задачи со сроком (раньше срок, выше), потом без срока, от старых к новым.
- Длинные названия переносятся максимум на 2 строки, при наведении на задачу со сроком или описанием появляется всплывашка с полным названием, сроком и описанием.
- Добавление, переименование, удаление, заметка и срок (клик по задаче открывает редактор).
- Скрытие и показ выполненных, в панели счётчик открытых задач первой непустой группы, окрашенный в её цвет.
- Синхронизация при открытии меню и в фоне (по умолчанию раз в 5 минут), кэш на диске.

Поддерживаются GNOME Shell 45–51.

## 1. Получить свой OAuth Client ID (один раз, ~5 минут)

У расширения нет общего ключа Google, поэтому нужен свой (это бесплатно).

1. Открой <https://console.cloud.google.com/>, создай проект (например, `gnome-tasks`).
2. **APIs & Services → Library**: найди **Google Tasks API** и нажми **Enable**.
3. **APIs & Services → OAuth consent screen** (в новой консоли это **Google Auth Platform**):
   - User type: **External**, имя приложения любое, свой e-mail в контактах.
   - В **Audience → Test users** добавь Google-аккаунт, задачи которого хочешь видеть.
     В режиме *Testing* Google сбрасывает вход раз в 7 дней: тогда просто снова нажми «Войти».
     Чтобы этого не было, приложение можно опубликовать (**Publish app**), но для этого Google
     попросит ссылки на домашнюю страницу и политику конфиденциальности.
4. **APIs & Services → Credentials → Create credentials → OAuth client ID**:
   - Application type: **Desktop app**.
   - Скопируй **Client ID** и **Client secret**.

## 2. Установка

```sh
git clone https://github.com/artemdbondarenko/gnome-google-tasks.git
cd gnome-google-tasks
sh build.sh
gnome-extensions install --force google-tasks@teppopgamer.shell-extension.zip
```

Выйди из сеанса и зайди снова (на Wayland GNOME подхватывает новые расширения только так), затем:

```sh
gnome-extensions enable google-tasks@teppopgamer
gnome-extensions prefs google-tasks@teppopgamer
```

В настройках вставь Client ID и Client secret, нажми **Войти** и подтверди доступ в браузере.
Refresh token хранится в связке ключей GNOME (libsecret), а не в открытом виде.

Пока приложение в Google Cloud в статусе **Testing**, Google выдаёт refresh token только на 7 дней:
раз в неделю расширение попросит войти снова. Чтобы этого не было, в **OAuth consent screen →
Publish app** переведи приложение в Production. Проверка Google для личного использования
не нужна, при входе просто будет предупреждение «Google hasn't verified this app».

Зависимости обычно уже стоят: `gir1.2-secret-1` (Ubuntu/Debian) или `libsecret` (Fedora/Arch),
плюс `glib-compile-schemas` и `zip` для сборки.

## Разработка без перезахода в сеанс

На Wayland GNOME подхватывает новый код расширения только после перезахода. Чтобы не выходить
каждый раз, используй `dev.sh`: он собирает и ставит расширение, а потом запускает GNOME Shell
во вложенном окне с новым кодом и выводит его логи. Закрыл окно, поправил код, запустил снова.

```sh
sudo apt install mutter-dev-bin   # один раз; на Fedora/Arch пакет mutter-devkit
sh dev.sh                         # вложенный GNOME Shell с новой версией
sh dev.sh prefs                   # только окно настроек: для prefs.js перезаход не нужен
```

Во вложенной сессии своя шина D-Bus и связка ключей там недоступна, поэтому `dev.sh` перед запуском
копирует токен входа во временный файл с правами 600 в `$XDG_RUNTIME_DIR` и удаляет его после
закрытия окна (нужен `python3-gi`, на Ubuntu он стоит по умолчанию). Выход из аккаунта во вложенной
сессии отключён, чтобы случайно не отозвать токен основной сессии.

Чтобы Client ID не терялся между сборками, его можно один раз сохранить в настройки
(после установки расширения):

```sh
S=~/.local/share/gnome-shell/extensions/google-tasks@teppopgamer/schemas
gsettings --schemadir $S set org.gnome.shell.extensions.google-tasks client-id 'ТВОЙ_CLIENT_ID'
read -rs -p 'Client secret: ' SECRET && echo   # bash; secret не попадёт в историю
gsettings --schemadir $S set org.gnome.shell.extensions.google-tasks client-secret "$SECRET"; unset SECRET
```

Client ID и secret лежат в dconf открытым текстом. Для приложений типа «Desktop app» Google
не считает secret тайной, но в публичный репозиторий его всё равно не клади.

Логи основной сессии:

```sh
journalctl -f -o cat /usr/bin/gnome-shell | grep -i google-tasks
```

## Устройство

- `extension.js` — индикатор в панели и меню.
- `prefs.js` — окно настроек и вход в Google.
- `lib/auth.js` — OAuth (loopback + PKCE), хранение токена, HTTP.
- `lib/api.js` — клиент Google Tasks API v1.
- `lib/dates.js` — работа со сроками.
- `build.sh` — сборка zip, `dev.sh` — быстрый тест во вложенном GNOME Shell.

## Лицензия

GPL-2.0-or-later, см. [LICENSE](LICENSE).
