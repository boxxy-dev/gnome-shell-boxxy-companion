import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {
    AGENT_IFACE,
    AGENT_PATH,
    ALWAYS_NEW_CHAT_KEY,
    AUTO_EXPAND_CHARS_KEY,
    DBUS_SERVICE_STABLE,
    DEFAULT_SPOTLIGHT_CHAR_KEY,
    METHOD_GET_DAEMON_STATUS,
    METHOD_GET_SNAPSHOT,
    SHORTCUT_ACTION_OPEN_TERMINAL,
    SHORTCUT_ACTION_QUICK_CHAT,
    SHORTCUT_ACTION_SPOTLIGHT,
    SHORTCUT_SLOTS,
    SHORTCUT_SPOTLIGHT_KEY,
    SPOTLIGHT_DIM_BG_KEY,
} from './lib/constants.js';
import {
    formatCharacterDuty,
    prettifyCharacterSlug,
} from './lib/format.js';

const SLUG_KEY = 'shortcut-slugs';
const SHORTCUT_ACTION_KEY = 'shortcut-action';

const AVATAR_CANDIDATES = [
    'custom_avatar.png',
    'custom_avatar.webp',
    'AVATAR.png',
    'avatar.png',
    'AVATAR.webp',
    'avatar.webp',
];

function normalizeSlugsArray(rawSlugs) {
    const out = Array.isArray(rawSlugs) ? rawSlugs.slice(0, SHORTCUT_SLOTS) : [];
    while (out.length < SHORTCUT_SLOTS)
        out.push('');
    return out.map(s => (typeof s === 'string' ? s.trim() : ''));
}

function sanitizeRelativePath(rel) {
    if (!rel || typeof rel !== 'string')
        return null;
    const trimmed = rel.trim();
    if (!trimmed || trimmed.startsWith('/') || trimmed.includes('\\'))
        return null;
    if (trimmed.split('/').some(p => !p || p === '.' || p === '..'))
        return null;
    return trimmed;
}

function enumerateDirectoryAsync(dirFile, cancellable) {
    return new Promise((resolve, reject) => {
        dirFile.enumerate_children_async(
            'standard::name,standard::type',
            Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT,
            cancellable,
            (file, res) => {
                try {
                    resolve(file.enumerate_children_finish(res));
                } catch (e) {
                    reject(e);
                }
            }
        );
    });
}

function nextFilesAsync(enumerator, count, cancellable) {
    return new Promise((resolve, reject) => {
        enumerator.next_files_async(
            count,
            GLib.PRIORITY_DEFAULT,
            cancellable,
            (enumObj, res) => {
                try {
                    resolve(enumObj.next_files_finish(res));
                } catch (e) {
                    reject(e);
                }
            }
        );
    });
}

function closeEnumeratorAsync(enumerator, cancellable) {
    return new Promise(resolve => {
        enumerator.close_async(GLib.PRIORITY_DEFAULT, cancellable, (enumObj, res) => {
            try {
                enumObj.close_finish(res);
            } catch (_e) {
                // Ignore close errors
            }
            resolve();
        });
    });
}

function loadFileContentsAsync(file, cancellable) {
    return new Promise((resolve, reject) => {
        file.load_contents_async(cancellable, (f, res) => {
            try {
                const [, bytes] = f.load_contents_finish(res);
                resolve(bytes);
            } catch (e) {
                reject(e);
            }
        });
    });
}

async function loadAvatarTextureAsync(configDir, slug, preferredRel, cancellable) {
    if (!configDir || !slug || cancellable.is_cancelled())
        return null;

    const safeRel = sanitizeRelativePath(preferredRel);
    const candidates = safeRel ? [safeRel, ...AVATAR_CANDIDATES] : AVATAR_CANDIDATES;

    for (const rel of candidates) {
        if (cancellable.is_cancelled())
            return null;
        const file = Gio.File.new_for_path(
            GLib.build_filenamev([configDir, 'boxxyclaw', 'characters', slug, rel])
        );
        try {
            const bytes = await loadFileContentsAsync(file, cancellable);
            return Gdk.Texture.new_from_bytes(GLib.Bytes.new(bytes));
        } catch (_e) {
            // Try next candidate
        }
    }
    return null;
}

async function loadOfflineCharactersAsync(configDir, cancellable) {
    const charsDir = GLib.build_filenamev([configDir, 'boxxyclaw', 'characters']);
    const dirFile = Gio.File.new_for_path(charsDir);

    let enumerator;
    try {
        enumerator = await enumerateDirectoryAsync(dirFile, cancellable);
    } catch (_e) {
        return [];
    }

    const slugs = [];
    try {
        while (!cancellable.is_cancelled()) {
            const infos = await nextFilesAsync(enumerator, 32, cancellable);
            if (infos.length === 0)
                break;

            for (const info of infos) {
                if (info.get_file_type() === Gio.FileType.DIRECTORY)
                    slugs.push(info.get_name());
            }
        }
    } catch (_e) {
        // Stop enumeration on cancellation or IO failure
    } finally {
        await closeEnumeratorAsync(enumerator, null);
    }

    if (cancellable.is_cancelled())
        return [];

    const decoder = new TextDecoder('utf-8');
    const entries = await Promise.all(
        slugs.map(async slug => {
            const tomlFile = Gio.File.new_for_path(
                GLib.build_filenamev([charsDir, slug, 'CHARACTER.toml'])
            );
            const manifestFile = Gio.File.new_for_path(
                GLib.build_filenamev([charsDir, slug, 'manifest.toml'])
            );
            try {
                const bytes = await loadFileContentsAsync(tomlFile, cancellable);
                const text = decoder.decode(bytes);
                const nameMatch = text.match(/^\s*display_name\s*=\s*"([^"]+)"/m);
                const dutyMatch = text.match(/^\s*duties\s*=\s*"([^"]+)"/m);
                const displayName = nameMatch?.[1]
                    ? prettifyCharacterSlug(nameMatch[1])
                    : prettifyCharacterSlug(slug);
                const duty = dutyMatch?.[1] ? formatCharacterDuty(dutyMatch[1]) : '';

                let avatarRelPath = null;
                try {
                    const manBytes = await loadFileContentsAsync(manifestFile, cancellable);
                    const manText = decoder.decode(manBytes);
                    const avatarMatch = manText.match(/^\s*avatar\s*=\s*"([^"]+)"/m);
                    if (avatarMatch?.[1])
                        avatarRelPath = sanitizeRelativePath(avatarMatch[1]);
                } catch (_e) {
                    // Optional manifest.toml
                }

                return {
                    slug,
                    displayName,
                    duty,
                    avatarRelPath,
                };
            } catch (_e) {
                return null;
            }
        })
    );

    const valid = entries.filter(Boolean);

    // Match Boxxy Terminal's exact character ordering from `characters.json` (falling back to slug order).
    let orderRank = null;
    const orderFile = Gio.File.new_for_path(
        GLib.build_filenamev([charsDir, 'characters.json'])
    );
    try {
        const orderBytes = await loadFileContentsAsync(orderFile, cancellable);
        const parsedOrder = JSON.parse(decoder.decode(orderBytes));
        if (Array.isArray(parsedOrder)) {
            orderRank = new Map();
            parsedOrder.forEach((slug, idx) => {
                if (typeof slug === 'string' && !orderRank.has(slug))
                    orderRank.set(slug, idx);
            });
        }
    } catch (_e) {
        // Ignore missing or unreadable characters.json
    }

    valid.sort((a, b) => {
        if (orderRank) {
            const rankA = orderRank.has(a.slug) ? orderRank.get(a.slug) : Number.MAX_SAFE_INTEGER;
            const rankB = orderRank.has(b.slug) ? orderRank.get(b.slug) : Number.MAX_SAFE_INTEGER;
            if (rankA !== rankB)
                return rankA - rankB;
        }
        return a.slug.localeCompare(b.slug);
    });
    return valid;
}

function getCharacterShortcut(settings, slug) {
    if (!slug)
        return '';
    const slugs = normalizeSlugsArray(settings.get_strv(SLUG_KEY));
    const idx = slugs.indexOf(slug);
    if (idx === -1)
        return '';
    return settings.get_strv(`shortcut-${idx + 1}`)[0] || '';
}

function assignCharacterShortcut(settings, slug, accelArray) {
    if (!slug)
        return;

    const slugs = normalizeSlugsArray(settings.get_strv(SLUG_KEY));
    const nextAccel = (accelArray && accelArray[0]) ? accelArray[0] : '';

    if (!nextAccel) {
        let mutated = false;
        for (let i = 0; i < SHORTCUT_SLOTS; i++) {
            if (slugs[i] === slug) {
                settings.set_strv(`shortcut-${i + 1}`, []);
                slugs[i] = '';
                mutated = true;
            }
        }
        if (mutated)
            settings.set_strv(SLUG_KEY, slugs);
        return;
    }

    // Clear colliding global Spotlight shortcut if identical
    if ((settings.get_strv(SHORTCUT_SPOTLIGHT_KEY)[0] || '') === nextAccel)
        settings.set_strv(SHORTCUT_SPOTLIGHT_KEY, []);

    // Clear colliding direct character slots
    for (let i = 0; i < SHORTCUT_SLOTS; i++) {
        if (slugs[i] !== slug) {
            const existing = settings.get_strv(`shortcut-${i + 1}`)[0] || '';
            if (existing === nextAccel) {
                settings.set_strv(`shortcut-${i + 1}`, []);
                slugs[i] = '';
            }
        }
    }

    let targetIdx = slugs.indexOf(slug);
    if (targetIdx === -1)
        targetIdx = slugs.findIndex(s => !s);
    if (targetIdx === -1) {
        targetIdx = slugs.findIndex(
            (_s, i) => !(settings.get_strv(`shortcut-${i + 1}`)[0] || '')
        );
    }
    if (targetIdx === -1)
        targetIdx = SHORTCUT_SLOTS - 1;

    slugs[targetIdx] = slug;
    settings.set_strv(SLUG_KEY, slugs);
    settings.set_strv(`shortcut-${targetIdx + 1}`, [nextAccel]);
}

function assignSpotlightShortcut(settings, accelArray) {
    const nextAccel = (accelArray && accelArray[0]) ? accelArray[0] : '';
    if (!nextAccel) {
        settings.set_strv(SHORTCUT_SPOTLIGHT_KEY, []);
        return;
    }

    // Clear colliding character slot shortcuts
    const slugs = normalizeSlugsArray(settings.get_strv(SLUG_KEY));
    let slugsChanged = false;
    for (let i = 0; i < SHORTCUT_SLOTS; i++) {
        const existing = settings.get_strv(`shortcut-${i + 1}`)[0] || '';
        if (existing === nextAccel) {
            settings.set_strv(`shortcut-${i + 1}`, []);
            slugs[i] = '';
            slugsChanged = true;
        }
    }
    if (slugsChanged)
        settings.set_strv(SLUG_KEY, slugs);

    settings.set_strv(SHORTCUT_SPOTLIGHT_KEY, [nextAccel]);
}

const ShortcutRecorderDialog = GObject.registerClass(
class ShortcutRecorderDialog extends Adw.Dialog {
    constructor(title, onCommit) {
        super({
            title: 'Set Keyboard Shortcut',
            content_width: 440,
            content_height: 260,
        });

        const safeTitle = GLib.markup_escape_text(title || 'Shortcut', -1);

        const box = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 16,
            margin_top: 28,
            margin_bottom: 28,
            margin_start: 32,
            margin_end: 32,
            valign: Gtk.Align.CENTER,
        });

        const icon = new Gtk.Image({
            icon_name: 'preferences-desktop-keyboard-shortcuts-symbolic',
            pixel_size: 42,
        });
        icon.add_css_class('dim-label');
        box.append(icon);

        const label = new Gtk.Label({
            label: `Press shortcut for <b>${safeTitle}</b>`,
            use_markup: true,
            wrap: true,
            justify: Gtk.Justification.CENTER,
        });
        label.add_css_class('title-2');
        box.append(label);

        const sublabel = new Gtk.Label({
            label: 'Press Backspace to clear or Esc to cancel.',
            wrap: true,
            justify: Gtk.Justification.CENTER,
        });
        sublabel.add_css_class('dim-label');
        box.append(sublabel);

        this.set_child(box);

        const controller = new Gtk.EventControllerKey({
            propagation_phase: Gtk.PropagationPhase.CAPTURE,
        });
        this.add_controller(controller);

        controller.connect('key-pressed', (_controller, keyval, _keycode, state) => {
            const mask = state & Gtk.accelerator_get_default_mod_mask();

            if (this._isModifier(keyval))
                return Gdk.EVENT_STOP;

            if (keyval === Gdk.KEY_Escape) {
                this.close();
                return Gdk.EVENT_STOP;
            }

            if (keyval === Gdk.KEY_Backspace && mask === 0) {
                onCommit([]);
                this.close();
                return Gdk.EVENT_STOP;
            }

            const accel = Gtk.accelerator_name(keyval, mask);
            if (accel) {
                onCommit([accel]);
                this.close();
            }

            return Gdk.EVENT_STOP;
        });
    }

    _isModifier(keyval) {
        return [
            Gdk.KEY_Control_L, Gdk.KEY_Control_R,
            Gdk.KEY_Shift_L, Gdk.KEY_Shift_R,
            Gdk.KEY_Alt_L, Gdk.KEY_Alt_R,
            Gdk.KEY_Meta_L, Gdk.KEY_Meta_R,
            Gdk.KEY_Super_L, Gdk.KEY_Super_R,
            Gdk.KEY_Hyper_L, Gdk.KEY_Hyper_R,
        ].includes(keyval);
    }
});

export default class BoxxyPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        window.set_default_size(680, 720);
        window.search_enabled = false;

        const settings = this.getSettings();
        const cancellable = new Gio.Cancellable();
        const settingsSignalIds = [];
        const characterRowSyncers = [];
        const dynamicCharRows = [];

        window.connect('close-request', () => {
            cancellable.cancel();
            for (const id of settingsSignalIds)
                settings.disconnect(id);
            settingsSignalIds.length = 0;
            characterRowSyncers.length = 0;
            dynamicCharRows.length = 0;
            return false;
        });

        const page = new Adw.PreferencesPage({
            title: 'Boxxy Companion',
            icon_name: 'preferences-desktop-keyboard-shortcuts-symbolic',
        });
        window.add(page);

        // 1. Global Character Spotlight Group
        const spotlightGroup = new Adw.PreferencesGroup({
            title: 'Character Spotlight',
            description: 'Summon a center-screen GNOME Shell dialog to talk with any character and cycle companions with Ctrl+Tab.',
        });
        page.add(spotlightGroup);

        const spotlightRow = new Adw.ActionRow({
            title: 'Summon Character Spotlight',
            subtitle: 'Press from anywhere on your desktop to open or dismiss',
            title_lines: 0,
            subtitle_lines: 0,
            activatable: true,
        });
        spotlightRow.add_prefix(new Gtk.Image({
            icon_name: 'system-search-symbolic',
            valign: Gtk.Align.CENTER,
        }));

        const spotlightSuffix = this._createShortcutSuffix({
            initialAccel: settings.get_strv(SHORTCUT_SPOTLIGHT_KEY)[0] || '',
            onClear: () => assignSpotlightShortcut(settings, []),
        });
        spotlightRow.add_suffix(spotlightSuffix.box);
        spotlightRow.connect('activated', () => {
            const dialog = new ShortcutRecorderDialog(
                'Character Spotlight',
                accels => assignSpotlightShortcut(settings, accels)
            );
            dialog.present(window);
        });
        spotlightGroup.add(spotlightRow);

        settingsSignalIds.push(
            settings.connect(`changed::${SHORTCUT_SPOTLIGHT_KEY}`, () => {
                const accel = settings.get_strv(SHORTCUT_SPOTLIGHT_KEY)[0] || '';
                spotlightSuffix.sync(accel);
            })
        );

        let defaultCharSlugs = [''];
        let syncingDefaultChar = false;
        const defaultCharModel = Gtk.StringList.new(['Last Used Character']);

        const defaultCharRow = new Adw.ComboRow({
            title: 'Default Character',
            subtitle: 'Character selected by default when summoning Character Spotlight',
            title_lines: 0,
            subtitle_lines: 0,
            model: defaultCharModel,
        });
        defaultCharRow.add_prefix(new Gtk.Image({
            icon_name: 'avatar-default-symbolic',
            valign: Gtk.Align.CENTER,
        }));

        const syncDefaultCharSelection = () => {
            const saved = (settings.get_string(DEFAULT_SPOTLIGHT_CHAR_KEY) || '').trim();
            const idx = saved ? defaultCharSlugs.indexOf(saved) : 0;
            const targetIdx = idx >= 0 ? idx : 0;
            if (defaultCharRow.selected !== targetIdx) {
                syncingDefaultChar = true;
                defaultCharRow.selected = targetIdx;
                syncingDefaultChar = false;
            }
        };

        const populateDefaultCharChoices = entries => {
            syncingDefaultChar = true;
            const slugs = [''];
            const labels = ['Last Used Character'];
            for (const entry of entries) {
                if (entry?.slug && !slugs.includes(entry.slug)) {
                    slugs.push(entry.slug);
                    labels.push(entry.displayName || prettifyCharacterSlug(entry.slug));
                }
            }
            const saved = (settings.get_string(DEFAULT_SPOTLIGHT_CHAR_KEY) || '').trim();
            if (saved && !slugs.includes(saved)) {
                slugs.push(saved);
                labels.push(prettifyCharacterSlug(saved));
            }
            defaultCharSlugs = slugs;
            defaultCharRow.model = Gtk.StringList.new(labels);
            const idx = saved ? slugs.indexOf(saved) : 0;
            defaultCharRow.selected = idx >= 0 ? idx : 0;
            syncingDefaultChar = false;
        };

        defaultCharRow.connect('notify::selected', () => {
            if (syncingDefaultChar)
                return;
            const idx = defaultCharRow.selected;
            const nextSlug = defaultCharSlugs[idx] || '';
            if ((settings.get_string(DEFAULT_SPOTLIGHT_CHAR_KEY) || '') !== nextSlug)
                settings.set_string(DEFAULT_SPOTLIGHT_CHAR_KEY, nextSlug);
        });
        spotlightGroup.add(defaultCharRow);

        settingsSignalIds.push(
            settings.connect(`changed::${DEFAULT_SPOTLIGHT_CHAR_KEY}`, syncDefaultCharSelection)
        );

        const alwaysNewRow = new Adw.SwitchRow({
            title: 'Always Start New Conversation',
            subtitle: 'Start a fresh chat on open unless the character is already in use',
            title_lines: 0,
            subtitle_lines: 0,
        });
        alwaysNewRow.add_prefix(new Gtk.Image({
            icon_name: 'list-add-symbolic',
            valign: Gtk.Align.CENTER,
        }));
        settings.bind(
            ALWAYS_NEW_CHAT_KEY,
            alwaysNewRow,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );
        spotlightGroup.add(alwaysNewRow);

        const dimBgRow = new Adw.SwitchRow({
            title: 'Distraction-Free Background',
            subtitle: 'Dim the desktop behind Character Spotlight when open',
            title_lines: 0,
            subtitle_lines: 0,
        });
        dimBgRow.add_prefix(new Gtk.Image({
            icon_name: 'weather-clear-night-symbolic',
            valign: Gtk.Align.CENTER,
        }));
        settings.bind(
            SPOTLIGHT_DIM_BG_KEY,
            dimBgRow,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );
        spotlightGroup.add(dimBgRow);

        // 2. Character Shortcut Behavior (Clean 3-Mode Radio Switcher — zero ComboRow truncation)
        const behaviorGroup = new Adw.PreferencesGroup({
            title: 'Character Shortcut Behavior',
            description: 'Choose how direct character shortcuts behave when that character is available. Active terminal panes are always focused immediately.',
        });
        page.add(behaviorGroup);

        const behaviorModes = [
            {
                id: SHORTCUT_ACTION_SPOTLIGHT,
                title: 'Character Spotlight (Center Screen)',
                subtitle: 'Open the widescreen center-screen Shell dialog with character portrait and instant chat',
                icon: 'system-search-symbolic',
            },
            {
                id: SHORTCUT_ACTION_QUICK_CHAT,
                title: 'Top-Bar Quick Chat',
                subtitle: 'Open the compact inline chat card inside the top panel menu',
                icon: 'user-available-symbolic',
            },
            {
                id: SHORTCUT_ACTION_OPEN_TERMINAL,
                title: 'Boxxy Terminal Tab',
                subtitle: 'Spawn a full conversation tab directly inside Boxxy Terminal',
                icon: 'utilities-terminal-symbolic',
            },
        ];

        const modeButtons = new Map();
        let rootCheckBtn = null;
        let syncingAction = false;
        const currentAction = settings.get_string(SHORTCUT_ACTION_KEY);

        for (const mode of behaviorModes) {
            const row = new Adw.ActionRow({
                title: mode.title,
                subtitle: mode.subtitle,
                title_lines: 0,
                subtitle_lines: 0,
            });
            row.add_prefix(new Gtk.Image({
                icon_name: mode.icon,
                valign: Gtk.Align.CENTER,
            }));

            const checkBtn = new Gtk.CheckButton({
                valign: Gtk.Align.CENTER,
                active: currentAction === mode.id,
            });
            if (rootCheckBtn)
                checkBtn.set_group(rootCheckBtn);
            else
                rootCheckBtn = checkBtn;

            checkBtn.connect('toggled', () => {
                if (syncingAction || !checkBtn.active)
                    return;
                settings.set_string(SHORTCUT_ACTION_KEY, mode.id);
            });

            row.add_suffix(checkBtn);
            row.set_activatable_widget(checkBtn);
            behaviorGroup.add(row);
            modeButtons.set(mode.id, checkBtn);
        }

        if (!modeButtons.has(currentAction))
            modeButtons.get(SHORTCUT_ACTION_SPOTLIGHT)?.set_active(true);

        settingsSignalIds.push(
            settings.connect(`changed::${SHORTCUT_ACTION_KEY}`, () => {
                syncingAction = true;
                const next = settings.get_string(SHORTCUT_ACTION_KEY);
                const btn = modeButtons.get(next) || modeButtons.get(SHORTCUT_ACTION_SPOTLIGHT);
                btn?.set_active(true);
                syncingAction = false;
            })
        );

        // 3. Direct Character Shortcuts Group (Character-first cards with avatars)
        const charsGroup = new Adw.PreferencesGroup({
            title: 'Direct Character Shortcuts',
            description: 'Click any character to assign a dedicated global keyboard shortcut.',
        });
        page.add(charsGroup);

        const syncAllCharacterRows = () => {
            for (const syncFn of characterRowSyncers)
                syncFn();
        };

        settingsSignalIds.push(
            settings.connect(`changed::${SLUG_KEY}`, syncAllCharacterRows)
        );
        for (let i = 1; i <= SHORTCUT_SLOTS; i++) {
            settingsSignalIds.push(
                settings.connect(`changed::shortcut-${i}`, syncAllCharacterRows)
            );
        }

        const rebuildCharacterRows = (entries, configDir) => {
            for (const oldRow of dynamicCharRows)
                charsGroup.remove(oldRow);
            dynamicCharRows.length = 0;
            characterRowSyncers.length = 0;

            if (entries.length === 0) {
                const emptyRow = new Adw.ActionRow({
                    title: 'No Characters Found Yet',
                    subtitle: 'Open Boxxy Terminal once to initialize your default AI characters.',
                    title_lines: 0,
                    subtitle_lines: 0,
                });
                charsGroup.add(emptyRow);
                dynamicCharRows.push(emptyRow);
                return;
            }

            for (const entry of entries) {
                const row = new Adw.ActionRow({
                    title: entry.displayName,
                    subtitle: entry.duty || entry.slug,
                    title_lines: 0,
                    subtitle_lines: 0,
                    activatable: true,
                });

                const avatar = new Adw.Avatar({
                    size: 38,
                    text: entry.displayName,
                    show_initials: true,
                    valign: Gtk.Align.CENTER,
                });
                row.add_prefix(avatar);

                if (configDir) {
                    void loadAvatarTextureAsync(
                        configDir,
                        entry.slug,
                        entry.avatarRelPath,
                        cancellable
                    ).then(texture => {
                        if (texture && !cancellable.is_cancelled())
                            avatar.set_custom_image(texture);
                    });
                }

                const suffix = this._createShortcutSuffix({
                    initialAccel: getCharacterShortcut(settings, entry.slug),
                    onClear: () => assignCharacterShortcut(settings, entry.slug, []),
                });
                row.add_suffix(suffix.box);

                row.connect('activated', () => {
                    const dialog = new ShortcutRecorderDialog(
                        entry.displayName,
                        accels => assignCharacterShortcut(settings, entry.slug, accels)
                    );
                    dialog.present(window);
                });

                charsGroup.add(row);
                dynamicCharRows.push(row);
                characterRowSyncers.push(() => {
                    suffix.sync(getCharacterShortcut(settings, entry.slug));
                });
            }
        };

        const defaultConfigDir = GLib.build_filenamev([
            GLib.get_home_dir(),
            '.config',
            'boxxy-terminal',
        ]);

        const savedOnlyEntries = this._mergeSavedSlugs(
            [],
            normalizeSlugsArray(settings.get_strv(SLUG_KEY))
        );
        populateDefaultCharChoices(savedOnlyEntries);
        if (savedOnlyEntries.length > 0)
            rebuildCharacterRows(savedOnlyEntries, defaultConfigDir);

        // 4. Top Panel Menu Preferences Group
        const menuGroup = new Adw.PreferencesGroup({
            title: 'Top Panel Menu',
        });
        page.add(menuGroup);

        const autoExpandRow = new Adw.SwitchRow({
            title: 'Auto-Expand Available Characters',
            subtitle: 'Show the character list already expanded when 5 or fewer characters are available',
            title_lines: 0,
            subtitle_lines: 0,
        });
        settings.bind(
            AUTO_EXPAND_CHARS_KEY,
            autoExpandRow,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );
        menuGroup.add(autoExpandRow);

        void this._populateCatalogAsync(
            cancellable,
            settings,
            defaultConfigDir,
            (merged, configDir) => {
                populateDefaultCharChoices(merged);
                rebuildCharacterRows(merged, configDir);
            }
        );
    }

    _createShortcutSuffix({initialAccel, onClear}) {
        const box = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 8,
            valign: Gtk.Align.CENTER,
        });

        const shortcutLabel = new Gtk.ShortcutLabel({
            valign: Gtk.Align.CENTER,
            accelerator: initialAccel || '',
            disabled_text: 'Set Shortcut',
        });

        const clearBtn = new Gtk.Button({
            icon_name: 'edit-clear-symbolic',
            valign: Gtk.Align.CENTER,
            tooltip_text: 'Clear shortcut',
            visible: Boolean(initialAccel),
        });
        clearBtn.add_css_class('flat');
        clearBtn.connect('clicked', () => onClear());

        box.append(shortcutLabel);
        box.append(clearBtn);

        return {
            box,
            sync(accel) {
                shortcutLabel.accelerator = accel || '';
                clearBtn.visible = Boolean(accel);
            },
        };
    }

    async _populateCatalogAsync(cancellable, settings, defaultConfigDir, onReady) {
        const liveData = await this._fetchLiveCatalogAsync(cancellable);
        if (cancellable.is_cancelled())
            return;

        const configDir = liveData?.configDir || defaultConfigDir;
        let baseEntries = liveData?.entries || [];

        if (baseEntries.length === 0) {
            baseEntries = await loadOfflineCharactersAsync(configDir, cancellable);
            if (cancellable.is_cancelled())
                return;
        }

        const merged = this._mergeSavedSlugs(
            baseEntries,
            normalizeSlugsArray(settings.get_strv(SLUG_KEY))
        );
        onReady(merged, configDir);
    }

    _mergeSavedSlugs(entries, savedSlugs) {
        const out = [...entries];
        const known = new Set(out.map(e => e.slug));
        for (const slug of savedSlugs) {
            if (slug && !known.has(slug)) {
                known.add(slug);
                out.push({
                    slug,
                    displayName: prettifyCharacterSlug(slug),
                    duty: 'Saved shortcut',
                    avatarRelPath: null,
                });
            }
        }
        return out;
    }

    async _fetchLiveCatalogAsync(cancellable) {
        const [statusJson, snapshotJson] = await Promise.all([
            this._callAgentStringMethod(METHOD_GET_DAEMON_STATUS, cancellable),
            this._callAgentStringMethod(METHOD_GET_SNAPSHOT, cancellable),
        ]);

        if (!snapshotJson)
            return null;

        try {
            const status = statusJson ? JSON.parse(statusJson) : {};
            const snapshot = JSON.parse(snapshotJson);
            const catalog = Array.isArray(snapshot.catalog) ? snapshot.catalog : [];
            const entries = catalog
                .filter(c => c?.config?.name)
                .map(c => ({
                    slug: c.config.name,
                    displayName: prettifyCharacterSlug(
                        c.config.display_name || c.config.name
                    ),
                    duty: formatCharacterDuty(c.config.duties),
                    avatarRelPath: c.has_avatar ? (c.avatar_rel_path || null) : null,
                }));
            return {
                configDir: typeof status.config_dir === 'string' && status.config_dir.trim()
                    ? status.config_dir.trim()
                    : '',
                entries,
            };
        } catch (_e) {
            return null;
        }
    }

    _callAgentStringMethod(methodName, cancellable) {
        return new Promise(resolve => {
            Gio.DBus.session.call(
                DBUS_SERVICE_STABLE,
                AGENT_PATH,
                AGENT_IFACE,
                methodName,
                null,
                new GLib.VariantType('(s)'),
                Gio.DBusCallFlags.NO_AUTO_START,
                3000,
                cancellable,
                (conn, res) => {
                    try {
                        const reply = conn.call_finish(res);
                        const [json] = reply.deepUnpack();
                        resolve(json || '');
                    } catch (_e) {
                        resolve('');
                    }
                }
            );
        });
    }
}
