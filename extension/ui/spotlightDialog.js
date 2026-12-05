import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';

import {SPOTLIGHT_AVATAR_SIZE} from '../lib/constants.js';
import {
    formatCharacterDuty,
    formatCharacterName,
    getActivePaneId,
    hexToRgba,
    isCharacterActive,
    sanitizeHexColor,
} from '../lib/format.js';
import {ChatTranscriptView} from './chatTranscript.js';

const MAX_SWITCHER_PILLS = 5;

const SpotlightModal = GObject.registerClass(
class SpotlightModal extends ModalDialog.ModalDialog {
    _init(onBackdropClick) {
        super._init({
            styleClass: 'boxxy-spotlight-dialog',
            actionMode: Shell.ActionMode.SYSTEM_MODAL,
            destroyOnClose: false,
            shouldFadeIn: true,
            shouldFadeOut: true,
        });

        // Strip `.modal-dialog` from the inner shell wrapper and opt out of popup-blur
        // extensions (e.g. Blur My Shell) so `.boxxy-spotlight-root` renders cleanly
        // without an outer translucent/blurred bounding box around its drop shadow.
        this.add_style_class_name('bms-popup-blur-skip');
        this.contentLayout?.get_parent()?.remove_style_class_name('modal-dialog');

        this.buttonLayout.visible = false;
        this._savedLightbox = this._lightbox || null;
        this._dimBackground = false;
        this.setDimBackground(false);

        if (this._eventBlocker) {
            const clickGesture = new Clutter.ClickGesture({
                recognize_on_press: true,
            });
            clickGesture.connect('recognize', () => onBackdropClick());
            this._eventBlocker.add_action(clickGesture);
        }
    }

    setDimBackground(enabled) {
        this._dimBackground = Boolean(enabled);
        if (!this._savedLightbox)
            return;

        if (this._dimBackground) {
            this._lightbox = this._savedLightbox;
            if (this.state === ModalDialog.State.OPENED || this.state === ModalDialog.State.OPENING)
                this._lightbox.lightOn();
        } else {
            this._savedLightbox.lightOff();
            this._savedLightbox.hide();
            this._lightbox = null;
        }
    }

    restoreLightboxForDestroy() {
        if (this._savedLightbox) {
            this._lightbox = this._savedLightbox;
            this._savedLightbox = null;
        }
    }
});

/**
 * Center-screen GNOME Shell Character Spotlight dialog.
 *
 * Connects to the persistent character conversation (owned by Companion or synced
 * live with an open Boxxy Terminal pane), renders up to `MAX_COMPANION_UI_ITEMS`
 * structured bubbles/code-cards/artifact-chips via `ChatTranscriptView`, and supports
 * `Ctrl+Tab` character switching, `Ctrl+N` new chat, and `Ctrl+Enter` Terminal handoff.
 */
export class CharacterSpotlight {
    constructor({
        avatarCache,
        onSelectCharacter,
        onNewChat,
        onExitSession,
        onUserDismiss,
        onContinueInApp,
        onSendAndContinue,
        onFocusPane,
        onStartAgent,
        onSendQuery,
        onAbortTurn,
    }) {
        this._avatarCache = avatarCache;
        this._onSelectCharacter = onSelectCharacter;
        this._onNewChat = onNewChat;
        this._onExitSession = onExitSession;
        this._onUserDismiss = onUserDismiss;
        this._onContinueInApp = onContinueInApp;
        this._onSendAndContinue = onSendAndContinue;
        this._onFocusPane = onFocusPane;
        this._onStartAgent = onStartAgent;
        this._onSendQuery = onSendQuery;
        this._onAbortTurn = onAbortTurn;

        this._daemonRunning = false;
        this._catalog = [];
        this._claims = [];
        this._thinkingHolders = {};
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

        this._dialog = new SpotlightModal(() => this._handleDismissRequest());
        this._build();
    }

    get isOpen() {
        return Boolean(
            this._dialog &&
            (this._dialog.state === ModalDialog.State.OPENED ||
             this._dialog.state === ModalDialog.State.OPENING)
        );
    }

    get characterId() {
        return this._charInfo?.config?.id || '';
    }

    destroy() {
        this._clearTimers();
        this._transcript?.destroy();
        this._transcript = null;
        if (this._dialog) {
            this._dialog.restoreLightboxForDestroy();
            this._dialog.destroy();
            this._dialog = null;
        }
        this._root = null;
        this._heroArtBin = null;
        this._switcherBox = null;
        this._newChatBtn = null;
        this._exitSessionBtn = null;
        this._handoffBtn = null;
        this._avatarSlot = null;
        this._nameLabel = null;
        this._accentDot = null;
        this._dutyLabel = null;
        this._statusPill = null;
        this._offlineBox = null;
        this._composerBox = null;
        this._entry = null;
        this._sendBtn = null;
    }

    _clearTimers() {
        if (this._focusIdleId) {
            GLib.Source.remove(this._focusIdleId);
            this._focusIdleId = 0;
        }
    }

    _build() {
        const root = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'boxxy-spotlight-root',
        });
        this._root = root;

        // 1. Widescreen 16:9 Hero Stage
        const heroStack = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            style_class: 'boxxy-spotlight-hero',
        });

        this._heroArtBin = new St.Bin({
            x_expand: true,
            y_expand: true,
            style_class: 'boxxy-spotlight-hero-art',
        });
        heroStack.add_child(this._heroArtBin);

        const heroScrim = new St.Bin({
            x_expand: true,
            y_expand: true,
            style_class: 'boxxy-spotlight-hero-scrim',
        });
        heroStack.add_child(heroScrim);

        const heroOverlay = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            style_class: 'boxxy-spotlight-hero-overlay',
        });

        // Top Bar inside Hero: Character Switcher Pills + New Chat + Handoff + Close
        const topBar = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.START,
            style_class: 'boxxy-spotlight-topbar',
        });

        this._switcherBox = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'boxxy-spotlight-switcher',
        });
        topBar.add_child(this._switcherBox);

        const topActions = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'boxxy-spotlight-top-actions',
        });

        this._newChatBtn = new St.Button({
            label: '+ New',
            style_class: 'boxxy-spotlight-handoff-btn',
            reactive: true,
            can_focus: true,
            track_hover: true,
            accessible_name: 'Start New Conversation (Ctrl+N)',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._newChatBtn.connect('clicked', () => this._triggerNewChat());
        topActions.add_child(this._newChatBtn);

        this._handoffBtn = new St.Button({
            label: 'Continue in Boxxy ↗',
            style_class: 'boxxy-spotlight-handoff-btn',
            reactive: true,
            can_focus: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._handoffBtn.connect('clicked', () => this._activateHandoff());
        topActions.add_child(this._handoffBtn);

        this._exitSessionBtn = new St.Button({
            label: 'Exit',
            style_class: 'boxxy-spotlight-exit-btn',
            reactive: true,
            can_focus: true,
            track_hover: true,
            accessible_name: 'Exit Session (Ctrl+W)',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._exitSessionBtn.connect('clicked', () => this._triggerExitSession());
        topActions.add_child(this._exitSessionBtn);

        const closeBtn = new St.Button({
            style_class: 'boxxy-spotlight-close-btn',
            reactive: true,
            can_focus: true,
            track_hover: true,
            accessible_name: 'Hide Character Spotlight (Esc)',
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                icon_name: 'window-close-symbolic',
                icon_size: 15,
            }),
        });
        closeBtn.connect('clicked', () => this._handleDismissRequest());
        topActions.add_child(closeBtn);

        topBar.add_child(topActions);
        heroOverlay.add_child(topBar);

        heroOverlay.add_child(new St.Widget({y_expand: true}));

        // Bottom Identity Row inside Hero
        const identityRow = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.END,
            style_class: 'boxxy-spotlight-identity-row',
        });

        this._avatarSlot = new St.Bin({
            y_align: Clutter.ActorAlign.CENTER,
        });
        identityRow.add_child(this._avatarSlot);

        const idTextCol = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'boxxy-spotlight-identity-text',
        });

        const nameLine = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'boxxy-spotlight-name-line',
        });

        this._nameLabel = new St.Label({
            text: 'Boxxy Companion',
            style_class: 'boxxy-spotlight-name',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._nameLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        nameLine.add_child(this._nameLabel);

        this._accentDot = new St.Bin({
            style_class: 'boxxy-spotlight-accent-dot',
            y_align: Clutter.ActorAlign.CENTER,
        });
        nameLine.add_child(this._accentDot);
        idTextCol.add_child(nameLine);

        this._dutyLabel = new St.Label({
            text: '',
            style_class: 'boxxy-spotlight-duty',
        });
        this._dutyLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        idTextCol.add_child(this._dutyLabel);

        identityRow.add_child(idTextCol);

        this._statusPill = new St.Label({
            text: 'Ready',
            style_class: 'boxxy-spotlight-status-pill',
            y_align: Clutter.ActorAlign.CENTER,
        });
        identityRow.add_child(this._statusPill);

        heroOverlay.add_child(identityRow);
        heroStack.add_child(heroOverlay);
        root.add_child(heroStack);

        // 2. Body Stage (Offline Banner + Shared Bounded Chat Transcript)
        const bodyBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'boxxy-spotlight-body',
        });

        this._offlineBox = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'boxxy-spotlight-callout',
            visible: false,
        });
        const offlineLabel = new St.Label({
            text: 'Starting Boxxy Agent in the background…',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'boxxy-spotlight-callout-text',
        });
        offlineLabel.clutter_text.line_wrap = true;
        this._offlineBox.add_child(offlineLabel);

        const startBtn = new St.Button({
            label: 'Start Agent',
            style_class: 'boxxy-pill-btn boxxy-restore-btn',
            reactive: true,
            can_focus: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        startBtn.connect('clicked', () => this._onStartAgent());
        this._offlineBox.add_child(startBtn);
        bodyBox.add_child(this._offlineBox);

        this._transcript = new ChatTranscriptView({
            variant: 'spotlight',
            onOpenInApp: () => this._activateHandoff(),
            onAbortTurn: () => this._onAbortTurn(),
        });
        bodyBox.add_child(this._transcript.actor);
        root.add_child(bodyBox);

        // 3. Composer Input Bar + Keyboard Hints Footer
        this._composerBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'boxxy-spotlight-composer-section',
        });

        const inputRow = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'boxxy-spotlight-input-row',
        });

        this._entry = new St.Entry({
            hint_text: 'Ask anything…',
            can_focus: true,
            x_expand: true,
            style_class: 'boxxy-spotlight-entry',
        });
        this._entry.clutter_text.single_line_mode = true;
        this._entry.clutter_text.activatable = true;
        this._entry.clutter_text.connect('activate', () => this._submitEntry(false));
        this._entry.clutter_text.connect('text-changed', () => this._syncComposerStyle());
        this._entry.clutter_text.connect('key-focus-in', () => {
            this._entryFocused = true;
            this._syncComposerStyle();
        });
        this._entry.clutter_text.connect('key-focus-out', () => {
            this._entryFocused = false;
            this._syncComposerStyle();
        });
        inputRow.add_child(this._entry);

        this._sendBtn = new St.Button({
            style_class: 'boxxy-circle-btn boxxy-spotlight-send-btn',
            reactive: true,
            can_focus: true,
            track_hover: true,
            accessible_name: 'Send Message',
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                icon_name: 'go-up-symbolic',
                icon_size: 17,
            }),
        });
        this._sendBtn.connect('clicked', () => this._submitEntry(false));
        inputRow.add_child(this._sendBtn);

        this._composerBox.add_child(inputRow);

        const hintRow = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'boxxy-spotlight-hints-row',
        });
        hintRow.add_child(new St.Label({
            text: 'Enter Send  •  Ctrl+Enter Open in Boxxy  •  Ctrl+N New  •  Ctrl+W Exit  •  Ctrl+Tab Switch  •  Esc Hide',
            style_class: 'boxxy-spotlight-hints-label',
        }));
        this._composerBox.add_child(hintRow);

        root.add_child(this._composerBox);

        this._dialog.contentLayout.add_child(root);
        this._dialog.setInitialKeyFocus(this._entry.clutter_text);

        const keyController = new Clutter.KeyController();
        keyController.connect('key-press', () => {
            const [, symbol] = keyController.get_key();
            const [, pressed, latched, locked] = keyController.get_state();
            const state = pressed | latched | locked;
            return this._handleKeyPress(symbol, state);
        });
        this._dialog.add_action_full(
            'boxxy-spotlight-keys',
            Clutter.EventPhase.CAPTURE,
            keyController
        );
    }

    _handleKeyPress(symbol, state) {
        const ctrl = Boolean(state & Clutter.ModifierType.CONTROL_MASK);
        const shift = Boolean(state & Clutter.ModifierType.SHIFT_MASK);
        const alt = Boolean(state & Clutter.ModifierType.MOD1_MASK);

        if (symbol === Clutter.KEY_Escape) {
            this._handleDismissRequest();
            return Clutter.EVENT_STOP;
        }

        const isEnter =
            symbol === Clutter.KEY_Return ||
            symbol === Clutter.KEY_KP_Enter ||
            symbol === Clutter.KEY_ISO_Enter;

        if (isEnter && ctrl) {
            this._submitEntry(true);
            return Clutter.EVENT_STOP;
        }

        if (ctrl && !shift && !alt && (symbol === Clutter.KEY_n || symbol === Clutter.KEY_N)) {
            this._triggerNewChat();
            return Clutter.EVENT_STOP;
        }

        if (ctrl && !shift && !alt && (symbol === Clutter.KEY_w || symbol === Clutter.KEY_W)) {
            this._triggerExitSession();
            return Clutter.EVENT_STOP;
        }

        const isTab =
            symbol === Clutter.KEY_Tab ||
            symbol === Clutter.KEY_ISO_Left_Tab ||
            symbol === Clutter.KEY_KP_Tab;

        if (ctrl && isTab) {
            const reverse = shift || symbol === Clutter.KEY_ISO_Left_Tab;
            this._cycleCharacter(reverse ? -1 : 1);
            return Clutter.EVENT_STOP;
        }

        if (alt && !ctrl && symbol >= Clutter.KEY_1 && symbol <= Clutter.KEY_9) {
            const idx = symbol - Clutter.KEY_1;
            if (idx >= 0 && idx < this._catalog.length) {
                this._onSelectCharacter(this._catalog[idx]);
                return Clutter.EVENT_STOP;
            }
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _triggerNewChat() {
        if (this._surfaceOwner !== 'companion' || this._thinking || !this._charInfo)
            return;
        if (this._items.length === 0 && !this._errorText)
            return;
        this._onNewChat?.();
    }

    _hasOpenCompanionSession() {
        if (!this._charInfo || this._surfaceOwner === 'pane')
            return false;
        if (this._items.length > 0 || this._thinking)
            return true;
        const charId = this.characterId;
        return Boolean(
            charId &&
            this._claims.some(c => c.character_id === charId && c.holder_kind === 'Companion')
        );
    }

    _triggerExitSession() {
        if (!this._daemonRunning || !this._charInfo || this._surfaceOwner === 'pane')
            return;
        if (!this._hasOpenCompanionSession()) {
            this._handleDismissRequest();
            return;
        }
        this.close();
        this._onExitSession?.(this._charInfo);
    }

    _cycleCharacter(delta) {
        if (!Array.isArray(this._catalog) || this._catalog.length <= 1)
            return;

        const currentId = this.characterId;
        let idx = this._catalog.findIndex(c => c.config?.id === currentId);
        if (idx < 0)
            idx = 0;

        const nextIdx = (idx + delta + this._catalog.length) % this._catalog.length;
        const target = this._catalog[nextIdx];
        if (target)
            this._onSelectCharacter(target);
    }

    _handleDismissRequest() {
        this.close();
        this._onUserDismiss();
    }

    _activateHandoff() {
        if (this._surfaceOwner === 'pane' && this._paneId) {
            const targetPane = this._paneId;
            this.close();
            this._onFocusPane(targetPane);
            return;
        }
        this.close();
        this._onContinueInApp();
    }

    open() {
        if (!this._dialog)
            return;
        this._syncAll();
        this._dialog.open();
        this.focusEntry();
    }

    close() {
        this._clearTimers();
        if (this._dialog && this.isOpen)
            this._dialog.close();
    }

    focusEntry() {
        if (!this._entry || !this.isOpen)
            return;
        this._clearTimers();
        this._focusIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._focusIdleId = 0;
            if (this._entry?.mapped && this._composerBox?.visible)
                global.stage.set_key_focus(this._entry.clutter_text);
            return GLib.SOURCE_REMOVE;
        });
    }

    setDimBackground(enabled) {
        this._dialog?.setDimBackground(enabled);
    }

    setDaemonRunning(running) {
        this._daemonRunning = Boolean(running);
        if (!running)
            this._thinkingHolders = {};
        if (this.isOpen)
            this._syncAll();
    }

    setThinkingHolders(holdersMap) {
        this._thinkingHolders =
            holdersMap && typeof holdersMap === 'object' ? holdersMap : {};
        if (this.isOpen)
            this._renderSwitcher();
    }

    setCatalog(catalog, claims = []) {
        this._catalog = Array.isArray(catalog) ? catalog : [];
        this._claims = Array.isArray(claims) ? claims : [];
        if (this._charInfo) {
            const updated = this._catalog.find(
                c => c.config?.id === this._charInfo?.config?.id
            );
            if (updated)
                this._charInfo = updated;
        }
        if (this.isOpen)
            this._syncAll();
    }

    presentSession(charInfo, sessionState = null) {
        this._charInfo = charInfo || null;
        this._seed = sessionState?.holderId || '';
        this._surfaceOwner = sessionState?.surfaceOwner || 'companion';
        this._paneId = sessionState?.paneId || null;
        this._ready = Boolean(sessionState?.ready);
        this._thinking = Boolean(sessionState?.thinking);
        this._statusText = sessionState?.statusText || '';
        this._items = Array.isArray(sessionState?.items) ? [...sessionState.items] : [];
        this._totalItems = Number(sessionState?.totalItems || this._items.length);
        this._errorText = sessionState?.errorText || '';

        if (this.isOpen) {
            this._syncAll();
            this.focusEntry();
        }
    }

    syncSessionState(sessionState) {
        if (!sessionState)
            return;
        this._seed = sessionState.holderId || this._seed;
        this._surfaceOwner = sessionState.surfaceOwner || 'companion';
        this._paneId = sessionState.paneId || null;
        this._ready = Boolean(sessionState.ready);
        this._thinking = Boolean(sessionState.thinking);
        this._statusText = sessionState.statusText || '';
        this._items = Array.isArray(sessionState.items) ? [...sessionState.items] : [];
        this._totalItems = Number(sessionState.totalItems || this._items.length);
        this._errorText = sessionState.errorText || '';

        if (this.isOpen) {
            this._syncAll();
            if (this._ready && !this._thinking)
                this.focusEntry();
        }
    }

    setStatusText(statusText) {
        this._statusText = statusText || 'Thinking…';
        if (this.isOpen) {
            this._transcript?.setStatusText(this._statusText);
            this._syncHeaderStatus();
        }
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
            this.close();
            this._onSendAndContinue(text);
            return;
        }

        if (!text || !this._ready || this._thinking)
            return;

        this._entry.set_text('');
        this._onSendQuery(text);
    }

    _renderSwitcher() {
        if (!this._switcherBox)
            return;
        this._switcherBox.destroy_all_children();

        if (!this._daemonRunning || this._catalog.length === 0)
            return;

        const currentId = this.characterId;
        let visibleChars = this._catalog.slice(0, MAX_SWITCHER_PILLS);
        if (currentId && !visibleChars.some(c => c.config?.id === currentId)) {
            const activeItem = this._catalog.find(c => c.config?.id === currentId);
            if (activeItem)
                visibleChars = [...visibleChars.slice(0, MAX_SWITCHER_PILLS - 1), activeItem];
        }

        for (const info of visibleChars) {
            const cfg = info.config || {};
            const name = formatCharacterName(cfg.display_name || cfg.name) || 'Character';
            const color = sanitizeHexColor(cfg.color);
            const selected = cfg.id === currentId;
            const inTerm = isCharacterActive(info);
            const paneId = getActivePaneId(info);
            const compClaim = this._claims.find(
                c => c.character_id === cfg.id && c.holder_kind === 'Companion'
            );
            const hasCompClaim = Boolean(compClaim);
            const isCharThinking = selected
                ? this._thinking
                : Boolean(
                    (paneId && this._thinkingHolders[paneId]) ||
                    (compClaim?.holder_id && this._thinkingHolders[compClaim.holder_id])
                );

            const pillContent = new St.BoxLayout({
                orientation: Clutter.Orientation.HORIZONTAL,
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'boxxy-spotlight-pill-inner',
            });

            pillContent.add_child(new St.Bin({
                style_class: 'boxxy-spotlight-pill-dot',
                style: `background-color: ${isCharThinking ? '#f8e45c' : (inTerm ? '#33d17a' : color)};`,
                y_align: Clutter.ActorAlign.CENTER,
            }));

            pillContent.add_child(new St.Label({
                text: isCharThinking && !selected ? `${name}…` : name,
                style_class: 'boxxy-spotlight-pill-label',
                y_align: Clutter.ActorAlign.CENTER,
            }));

            const pillBtn = new St.Button({
                style_class: selected
                    ? 'boxxy-spotlight-char-pill boxxy-spotlight-char-pill-selected'
                    : 'boxxy-spotlight-char-pill',
                style: selected
                    ? `background-color: ${hexToRgba(color, 0.42)}; border-color: ${color};`
                    : (hasCompClaim ? `border-color: ${hexToRgba(color, 0.48)};` : ''),
                reactive: true,
                can_focus: true,
                track_hover: true,
                accessible_name: `Switch to ${name}`,
                y_align: Clutter.ActorAlign.CENTER,
                child: pillContent,
            });
            pillBtn.connect('clicked', () => {
                this._onSelectCharacter(info);
            });
            this._switcherBox.add_child(pillBtn);
        }
    }

    _syncHeaderStatus() {
        if (!this._statusPill)
            return;

        if (!this._daemonRunning) {
            this._statusPill.set_text('Agent Offline');
            this._statusPill.remove_style_class_name('boxxy-spotlight-status-live');
            return;
        }

        if (this._surfaceOwner === 'pane') {
            this._statusPill.set_text(
                this._thinking ? (this._statusText || 'Working…') : '● Live in Terminal'
            );
            this._statusPill.add_style_class_name('boxxy-spotlight-status-live');
            return;
        }

        this._statusPill.remove_style_class_name('boxxy-spotlight-status-live');
        if (this._errorText && !this._ready)
            this._statusPill.set_text('Unavailable');
        else if (!this._ready)
            this._statusPill.set_text('Connecting…');
        else if (this._thinking)
            this._statusPill.set_text('Working…');
        else if (this._items.length > 0)
            this._statusPill.set_text('Active Session');
        else
            this._statusPill.set_text('Ready');
    }

    _syncComposerStyle() {
        if (!this._entry || !this._sendBtn)
            return;

        const safeColor = sanitizeHexColor(this._charInfo?.config?.color);
        const hasText = Boolean((this._entry.get_text() || '').trim());
        const canSend = this._daemonRunning && this._ready && !this._thinking && hasText;

        this._entry.style = this._entryFocused
            ? `border-color: ${hexToRgba(safeColor, 0.85)};`
            : '';

        this._sendBtn.reactive = canSend;
        this._sendBtn.can_focus = canSend;
        this._sendBtn.style = canSend
            ? `background-color: ${safeColor}; color: #ffffff;`
            : `background-color: ${hexToRgba(safeColor, 0.24)};`;

        if (canSend)
            this._sendBtn.remove_style_class_name('boxxy-btn-disabled');
        else
            this._sendBtn.add_style_class_name('boxxy-btn-disabled');
    }

    _syncAll() {
        if (!this._root)
            return;

        this._renderSwitcher();

        const cfg = this._charInfo?.config || {};
        const safeColor = sanitizeHexColor(cfg.color);
        const name = this._charInfo
            ? (formatCharacterName(cfg.display_name || cfg.name) || 'Character')
            : 'Character Spotlight';
        const duty = this._charInfo
            ? (formatCharacterDuty(cfg.duties) || 'Boxxy AI Companion')
            : 'Summon any Boxxy character directly from GNOME Shell';

        this._root.style = `border-color: ${hexToRgba(safeColor, 0.42)};`;

        const portraitUri = this._charInfo
            ? this._avatarCache.getPortraitUri(this._charInfo)
            : null;
        if (portraitUri) {
            this._heroArtBin.style =
                `background-image: url("${portraitUri}"); background-size: cover;`;
        } else {
            this._heroArtBin.style =
                `background-gradient-direction: vertical; ` +
                `background-gradient-start: ${hexToRgba(safeColor, 0.36)}; ` +
                `background-gradient-end: #18181f;`;
        }

        this._avatarSlot.set_child(
            this._avatarCache.createAvatar(
                this._charInfo || '',
                name,
                safeColor,
                SPOTLIGHT_AVATAR_SIZE
            )
        );
        this._nameLabel.set_text(name);
        this._accentDot.style = `background-color: ${safeColor};`;
        this._dutyLabel.set_text(duty);

        const isPane = this._surfaceOwner === 'pane';
        this._newChatBtn.visible = Boolean(
            this._daemonRunning &&
            this._charInfo &&
            !isPane &&
            !this._thinking &&
            this._items.length > 0
        );
        this._exitSessionBtn.visible = Boolean(
            this._daemonRunning &&
            this._charInfo &&
            !isPane &&
            (this._items.length > 0 || this._thinking)
        );

        this._handoffBtn.visible = Boolean(this._daemonRunning && this._charInfo);
        this._handoffBtn.label = isPane ? 'Focus in Boxxy ↗' : 'Continue in Boxxy ↗';
        this._handoffBtn.style = `border-color: ${hexToRgba(safeColor, 0.55)};`;

        this._syncHeaderStatus();

        if (!this._daemonRunning) {
            this._offlineBox.visible = true;
            this._transcript.actor.visible = false;
            this._composerBox.visible = false;
            return;
        }

        this._offlineBox.visible = false;
        this._transcript.actor.visible = Boolean(this._charInfo);
        this._composerBox.visible = Boolean(this._charInfo);
        this._entry.hint_text = `Ask ${name} anything…`;

        this._transcript.render({
            charInfo: this._charInfo,
            seed: this._seed,
            items: this._items,
            totalItems: this._totalItems,
            thinking: this._thinking,
            statusText: this._statusText,
            errorText: this._errorText,
        });

        this._syncComposerStyle();
    }
}
