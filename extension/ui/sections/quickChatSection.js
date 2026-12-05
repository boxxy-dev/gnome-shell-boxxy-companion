import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {ROW_AVATAR_SIZE} from '../../lib/constants.js';
import {
    formatCharacterName,
    hexToRgba,
    sanitizeHexColor,
} from '../../lib/format.js';
import {ChatTranscriptView} from '../chatTranscript.js';

/**
 * Persistent top-bar Quick Chat view for a catalog character.
 *
 * Shares the same `CompanionSessionSnapshot` and `ChatTranscriptView` as Center-Screen
 * Character Spotlight, preserving conversation continuity across menu close/reopen and
 * syncing live when the character is open in a Boxxy Terminal pane.
 */
export class QuickChatSection {
    constructor({
        avatarCache,
        onBack,
        onNewChat,
        onExitSession,
        onExpandSpotlight,
        onContinueInApp,
        onFocusPane,
        onSendAndContinue,
        onSendQuery,
        onAbortTurn,
    }) {
        this._avatarCache = avatarCache;
        this._onBack = onBack;
        this._onNewChat = onNewChat;
        this._onExitSession = onExitSession;
        this._onExpandSpotlight = onExpandSpotlight;
        this._onContinueInApp = onContinueInApp;
        this._onFocusPane = onFocusPane;
        this._onSendAndContinue = onSendAndContinue;
        this._onSendQuery = onSendQuery;
        this._onAbortTurn = onAbortTurn;

        this.section = new PopupMenu.PopupMenuSection();

        this._charInfo = null;
        this._seed = '';
        this._surfaceOwner = 'companion';
        this._paneId = null;
        this._ready = false;
        this._thinking = false;
        this._statusText = '';
        this._items = [];
        this._totalItems = 0;
        this._errorText = '';
        this._entryFocused = false;
        this._focusIdleId = 0;

        this._subLabel = null;
        this._newChatBtn = null;
        this._exitSessionBtn = null;
        this._continueBtn = null;
        this._transcript = null;
        this._entry = null;
        this._sendBtn = null;
    }

    get isOpen() {
        return Boolean(this._charInfo);
    }

    get characterId() {
        return this._charInfo?.config?.id || '';
    }

    destroy() {
        this.clear();
    }

    clear() {
        this._clearTimers();
        this._transcript?.destroy();
        this._transcript = null;
        this.section.removeAll();

        this._charInfo = null;
        this._seed = '';
        this._surfaceOwner = 'companion';
        this._paneId = null;
        this._ready = false;
        this._thinking = false;
        this._statusText = '';
        this._items = [];
        this._totalItems = 0;
        this._errorText = '';
        this._entryFocused = false;

        this._subLabel = null;
        this._newChatBtn = null;
        this._exitSessionBtn = null;
        this._continueBtn = null;
        this._entry = null;
        this._sendBtn = null;
    }

    _clearTimers() {
        if (this._focusIdleId) {
            GLib.Source.remove(this._focusIdleId);
            this._focusIdleId = 0;
        }
    }

    openCharacter(charInfo, sessionState = null) {
        this.clear();
        if (!charInfo)
            return;

        this._charInfo = charInfo;
        this._applySessionState(sessionState);
        this._buildCard();
        this._syncState();
        this.focusEntry();
    }

    syncSessionState(sessionState) {
        if (!this._charInfo || !sessionState)
            return;
        this._applySessionState(sessionState);
        this._syncState();
        if (this._ready && !this._thinking)
            this.focusEntry();
    }

    setStatusText(statusText) {
        this._statusText = statusText || 'Thinking…';
        this._transcript?.setStatusText(this._statusText);
        this._syncSubtitle();
    }

    _applySessionState(sessionState) {
        this._seed = sessionState?.holderId || this._seed || '';
        this._surfaceOwner = sessionState?.surfaceOwner || 'companion';
        this._paneId = sessionState?.paneId || null;
        this._ready = Boolean(sessionState?.ready);
        this._thinking = Boolean(sessionState?.thinking);
        this._statusText = sessionState?.statusText || '';
        this._items = Array.isArray(sessionState?.items) ? [...sessionState.items] : [];
        this._totalItems = Number(sessionState?.totalItems || this._items.length);
        this._errorText = sessionState?.errorText || '';
    }

    focusEntry() {
        if (!this._entry)
            return;
        this._clearTimers();
        this._focusIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._focusIdleId = 0;
            if (this._entry?.mapped)
                global.stage.set_key_focus(this._entry.clutter_text);
            return GLib.SOURCE_REMOVE;
        });
    }

    _activateHandoff() {
        if (this._surfaceOwner === 'pane' && this._paneId) {
            this._onFocusPane?.(this._paneId);
            return;
        }
        this._onContinueInApp?.();
    }

    _buildCard() {
        const cfg = this._charInfo?.config || {};
        const name = formatCharacterName(cfg.display_name || cfg.name) || 'Character';
        const safeColor = sanitizeHexColor(cfg.color);

        this.section.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const wrapperItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'boxxy-quickchat-wrapper',
        });
        wrapperItem.setOrnament(PopupMenu.Ornament.HIDDEN);

        const card = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'boxxy-quickchat-card',
            style: `border-color: ${hexToRgba(safeColor, 0.38)};`,
        });

        // 1. Header Row: Back + Avatar/Identity + New Chat + Spotlight + Continue/Focus
        const headerRow = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'boxxy-quickchat-header',
        });

        const backBtn = new St.Button({
            style_class: 'boxxy-circle-btn boxxy-quickchat-back-btn',
            reactive: true,
            can_focus: true,
            track_hover: true,
            accessible_name: 'Back to Characters',
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                icon_name: 'go-previous-symbolic',
                icon_size: 15,
            }),
        });
        backBtn.connect('clicked', () => this._onBack());
        headerRow.add_child(backBtn);

        headerRow.add_child(
            this._avatarCache.createAvatar(this._charInfo, name, safeColor, ROW_AVATAR_SIZE)
        );

        const titleBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'boxxy-char-text-box',
        });

        const nameRow = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'boxxy-char-name-row',
        });

        const nameLabel = new St.Label({
            text: name,
            style_class: 'boxxy-char-name',
            y_align: Clutter.ActorAlign.CENTER,
        });
        nameLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        nameRow.add_child(nameLabel);

        nameRow.add_child(new St.Bin({
            style_class: 'boxxy-char-accent-dot',
            style: `background-color: ${safeColor};`,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        titleBox.add_child(nameRow);

        this._subLabel = new St.Label({
            text: 'Quick Chat • Saved in Boxxy',
            style_class: 'boxxy-char-duty',
        });
        this._subLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        titleBox.add_child(this._subLabel);

        headerRow.add_child(titleBox);

        this._newChatBtn = new St.Button({
            style_class: 'boxxy-circle-btn boxxy-quickchat-back-btn',
            reactive: true,
            can_focus: true,
            track_hover: true,
            accessible_name: 'New Conversation (Ctrl+N)',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
            child: new St.Icon({
                icon_name: 'list-add-symbolic',
                icon_size: 14,
            }),
        });
        this._newChatBtn.connect('clicked', () => this._onNewChat?.());
        headerRow.add_child(this._newChatBtn);

        this._exitSessionBtn = new St.Button({
            style_class: 'boxxy-circle-btn boxxy-circle-btn-danger boxxy-quickchat-back-btn',
            reactive: true,
            can_focus: true,
            track_hover: true,
            accessible_name: 'Exit Session (Ctrl+W)',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
            child: new St.Icon({
                icon_name: 'application-exit-symbolic',
                icon_size: 14,
            }),
        });
        this._exitSessionBtn.connect('clicked', () => {
            if (this._charInfo)
                this._onExitSession?.(this._charInfo);
        });
        headerRow.add_child(this._exitSessionBtn);

        if (this._onExpandSpotlight) {
            const expandBtn = new St.Button({
                style_class: 'boxxy-circle-btn boxxy-quickchat-back-btn',
                reactive: true,
                can_focus: true,
                track_hover: true,
                accessible_name: 'Expand to Character Spotlight',
                y_align: Clutter.ActorAlign.CENTER,
                child: new St.Icon({
                    icon_name: 'view-fullscreen-symbolic',
                    icon_size: 14,
                }),
            });
            expandBtn.connect('clicked', () => this._onExpandSpotlight());
            headerRow.add_child(expandBtn);
        }

        this._continueBtn = new St.Button({
            label: 'Continue ↗',
            style_class: 'boxxy-pill-btn boxxy-restore-btn',
            style: `background-color: ${hexToRgba(safeColor, 0.3)};`,
            reactive: true,
            can_focus: true,
            track_hover: true,
            accessible_name: 'Open Session in Boxxy Terminal',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._continueBtn.connect('clicked', () => this._activateHandoff());
        headerRow.add_child(this._continueBtn);

        card.add_child(headerRow);

        // 2. Shared Bounded Chat Stream
        const stageBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'boxxy-quickchat-stage',
        });

        this._transcript = new ChatTranscriptView({
            variant: 'popup',
            onOpenInApp: () => this._activateHandoff(),
            onAbortTurn: () => this._onAbortTurn(),
        });
        stageBox.add_child(this._transcript.actor);
        card.add_child(stageBox);

        // 3. Composer Input Row
        const composerRow = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'boxxy-quickchat-composer',
        });

        this._entry = new St.Entry({
            hint_text: `Message ${name}…`,
            can_focus: true,
            x_expand: true,
            style_class: 'boxxy-quickchat-entry',
        });
        this._entry.clutter_text.single_line_mode = true;
        this._entry.clutter_text.activatable = true;
        this._entry.clutter_text.connect('activate', () => this._submitEntry(false));
        this._entry.clutter_text.connect('text-changed', () => this._syncSendSensitivity());
        this._entry.clutter_text.connect('key-focus-in', () => {
            this._entryFocused = true;
            this._syncSendSensitivity();
        });
        this._entry.clutter_text.connect('key-focus-out', () => {
            this._entryFocused = false;
            this._syncSendSensitivity();
        });

        const keyController = new Clutter.KeyController();
        keyController.connect('key-press', () => {
            const [, symbol] = keyController.get_key();
            const [, pressed, latched, locked] = keyController.get_state();
            const state = pressed | latched | locked;
            const ctrl = Boolean(state & Clutter.ModifierType.CONTROL_MASK);
            const alt = Boolean(state & Clutter.ModifierType.MOD1_MASK);

            const isEnter =
                symbol === Clutter.KEY_Return ||
                symbol === Clutter.KEY_KP_Enter ||
                symbol === Clutter.KEY_ISO_Enter;

            if (isEnter && ctrl) {
                this._submitEntry(true);
                return Clutter.EVENT_STOP;
            }
            if (ctrl && (symbol === Clutter.KEY_n || symbol === Clutter.KEY_N)) {
                if (this._surfaceOwner === 'companion' && !this._thinking && this._items.length > 0)
                    this._onNewChat?.();
                return Clutter.EVENT_STOP;
            }
            if (ctrl && (symbol === Clutter.KEY_w || symbol === Clutter.KEY_W)) {
                if (this._surfaceOwner === 'companion' && this._charInfo) {
                    if (this._items.length > 0 || this._thinking)
                        this._onExitSession?.(this._charInfo);
                    else
                        this._onBack();
                }
                return Clutter.EVENT_STOP;
            }
            if (alt && symbol === Clutter.KEY_Left) {
                this._onBack();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        card.add_action_full('boxxy-quickchat-keys', Clutter.EventPhase.CAPTURE, keyController);

        composerRow.add_child(this._entry);

        this._sendBtn = new St.Button({
            style_class: 'boxxy-circle-btn boxxy-quickchat-send-btn',
            reactive: true,
            can_focus: true,
            track_hover: true,
            accessible_name: 'Send Message',
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                icon_name: 'go-up-symbolic',
                icon_size: 16,
            }),
        });
        this._sendBtn.connect('clicked', () => this._submitEntry(false));
        composerRow.add_child(this._sendBtn);

        card.add_child(composerRow);
        wrapperItem.add_child(card);
        this.section.addMenuItem(wrapperItem);
    }

    _submitEntry(continueInApp = false) {
        if (!this._entry)
            return;

        const text = (this._entry.get_text() || '').trim();
        if (continueInApp) {
            if (!text) {
                this._activateHandoff();
                return;
            }
            if (!this._ready || this._thinking)
                return;
            this._entry.set_text('');
            this._onSendAndContinue?.(text);
            return;
        }

        if (!this._ready || this._thinking || !text)
            return;

        this._entry.set_text('');
        this._onSendQuery(text);
    }

    _syncSubtitle() {
        if (!this._subLabel)
            return;

        if (this._surfaceOwner === 'pane') {
            this._subLabel.set_text(
                this._thinking ? (this._statusText || 'Working…') : 'Live in Terminal'
            );
            return;
        }

        if (this._errorText && !this._ready)
            this._subLabel.set_text('Session unavailable');
        else if (!this._ready)
            this._subLabel.set_text('Connecting session…');
        else if (this._thinking)
            this._subLabel.set_text(this._statusText || 'Thinking…');
        else if (this._items.length > 0)
            this._subLabel.set_text('Active session');
        else
            this._subLabel.set_text('Ready');
    }

    _syncSendSensitivity() {
        if (!this._sendBtn || !this._entry)
            return;

        const safeColor = sanitizeHexColor(this._charInfo?.config?.color);
        const hasText = Boolean((this._entry.get_text() || '').trim());
        const canSend = this._ready && !this._thinking && hasText;

        this._entry.style = this._entryFocused
            ? `border-color: ${hexToRgba(safeColor, 0.82)};`
            : '';

        this._sendBtn.reactive = canSend;
        this._sendBtn.can_focus = canSend;
        this._sendBtn.style = canSend
            ? `background-color: ${safeColor}; color: #ffffff;`
            : `background-color: ${hexToRgba(safeColor, 0.28)};`;

        if (canSend)
            this._sendBtn.remove_style_class_name('boxxy-btn-disabled');
        else
            this._sendBtn.add_style_class_name('boxxy-btn-disabled');
    }

    _syncState() {
        if (!this._transcript)
            return;

        const isPane = this._surfaceOwner === 'pane';
        this._syncSubtitle();

        if (this._newChatBtn) {
            this._newChatBtn.visible = Boolean(
                !isPane && !this._thinking && this._items.length > 0
            );
        }
        if (this._exitSessionBtn) {
            this._exitSessionBtn.visible = Boolean(
                !isPane && (this._items.length > 0 || this._thinking)
            );
        }
        if (this._continueBtn)
            this._continueBtn.label = isPane ? 'Focus ↗' : 'Continue ↗';

        this._transcript.render({
            charInfo: this._charInfo,
            seed: this._seed,
            items: this._items,
            totalItems: this._totalItems,
            thinking: this._thinking,
            statusText: this._statusText,
            errorText: this._errorText,
        });

        this._syncSendSensitivity();
    }
}
