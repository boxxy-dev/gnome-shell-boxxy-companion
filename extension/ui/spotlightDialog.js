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
    formatTaskCountdown,
    getActivePaneId,
    hexToRgba,
    isCharacterActive,
    sanitizeHexColor,
} from '../lib/format.js';
import {ChatTranscriptView} from './chatTranscript.js';

const MAX_SWITCHER_AVATARS = 5;
const PICKER_AVATAR_SIZE = 38;
const SWITCHER_AVATAR_SIZE = SPOTLIGHT_AVATAR_SIZE;
const PICKER_COLUMNS = 2;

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
        onCancelTask,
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
        this._onCancelTask = onCancelTask;

        this._daemonRunning = false;
        this._catalog = [];
        this._claims = [];
        this._thinkingHolders = {};
        this._pendingTasks = [];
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

        this._pickerOpen = false;
        this._pickerQuery = '';
        this._pickerFiltered = [];
        this._pickerSelectedIdx = 0;
        this._pickerCards = [];

        this._tasksDrawerOpen = false;
        this._taskCountdownEntries = [];
        this._taskTimerId = 0;

        this._promptHistory = [];
        this._historyIndex = -1;
        this._historyDraft = '';
        this._navigatingHistory = false;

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
        this._taskPill = null;
        this._taskPillIcon = null;
        this._taskPillLabel = null;
        this._modelPill = null;
        this._statusPill = null;
        this._offlineBox = null;
        this._tasksDrawer = null;
        this._taskCountdownEntries = [];
        this._pickerBox = null;
        this._pickerEntry = null;
        this._pickerCountLabel = null;
        this._pickerScroll = null;
        this._pickerGrid = null;
        this._pickerCards = [];
        this._pickerFiltered = [];
        this._composerBox = null;
        this._entry = null;
        this._sendBtn = null;
    }

    _clearTimers() {
        if (this._focusIdleId) {
            GLib.Source.remove(this._focusIdleId);
            this._focusIdleId = 0;
        }
        this._stopTaskCountdown();
    }

    _stopTaskCountdown() {
        if (this._taskTimerId) {
            GLib.Source.remove(this._taskTimerId);
            this._taskTimerId = 0;
        }
    }

    _startTaskCountdown() {
        this._stopTaskCountdown();
        if (this._taskCountdownEntries.length === 0)
            return;

        this._tickTaskCountdowns();
        this._taskTimerId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            1,
            () => {
                if (!this.isOpen || !this._tasksDrawerOpen || this._taskCountdownEntries.length === 0) {
                    this._taskTimerId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                this._tickTaskCountdowns();
                return GLib.SOURCE_CONTINUE;
            }
        );
        GLib.Source.set_name_by_id(this._taskTimerId, '[boxxy] spotlight-task-countdown');
    }

    _tickTaskCountdowns() {
        for (const {subLabel, task} of this._taskCountdownEntries) {
            if (!subLabel)
                continue;
            subLabel.set_text(formatTaskCountdown(task.due_at_unix, task.remaining_secs));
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

        // Bottom Identity Row inside Hero (clicking identity toggles character picker)
        const identityRow = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.END,
            style_class: 'boxxy-spotlight-identity-row',
        });

        const identityInner = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'boxxy-spotlight-identity-inner',
        });

        this._avatarSlot = new St.Bin({
            y_align: Clutter.ActorAlign.CENTER,
        });
        identityInner.add_child(this._avatarSlot);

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

        identityInner.add_child(idTextCol);

        const identityBtn = new St.Button({
            style_class: 'boxxy-spotlight-identity-btn',
            reactive: true,
            can_focus: false,
            track_hover: true,
            x_expand: true,
            accessible_name: 'Switch Character (Ctrl+K)',
            child: identityInner,
        });
        identityBtn.connect('clicked', () => {
            if (this._daemonRunning && this._catalog.length > 1)
                this._togglePicker();
        });
        identityRow.add_child(identityBtn);

        const heroBadges = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'boxxy-spotlight-hero-badges',
        });

        const taskPillInner = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'boxxy-spotlight-task-pill-inner',
        });
        this._taskPillIcon = new St.Icon({
            icon_name: 'alarm-symbolic',
            icon_size: 13,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'boxxy-spotlight-task-pill-icon',
        });
        this._taskPillLabel = new St.Label({
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'boxxy-spotlight-task-pill-label',
        });
        taskPillInner.add_child(this._taskPillIcon);
        taskPillInner.add_child(this._taskPillLabel);

        this._taskPill = new St.Button({
            style_class: 'boxxy-spotlight-task-pill',
            reactive: true,
            can_focus: true,
            track_hover: true,
            accessible_name: 'View Pending Tasks',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
            child: taskPillInner,
        });
        this._taskPill.connect('clicked', () => this._toggleTasksDrawer());
        heroBadges.add_child(this._taskPill);

        this._modelPill = new St.Label({
            text: '',
            style_class: 'boxxy-spotlight-model-pill',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._modelPill.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        heroBadges.add_child(this._modelPill);

        this._statusPill = new St.Label({
            text: 'Ready',
            style_class: 'boxxy-spotlight-status-pill',
            y_align: Clutter.ActorAlign.CENTER,
        });
        heroBadges.add_child(this._statusPill);

        identityRow.add_child(heroBadges);

        heroOverlay.add_child(identityRow);
        heroStack.add_child(heroOverlay);
        root.add_child(heroStack);

        // 2. Body Stage (Offline Banner + Searchable Character Picker + Chat Transcript)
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

        // Inline Searchable Character Picker
        this._pickerBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'boxxy-spotlight-picker',
            visible: false,
        });

        const pickerHeader = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'boxxy-spotlight-picker-header',
        });

        this._pickerEntry = new St.Entry({
            hint_text: 'Search characters…',
            can_focus: true,
            x_expand: true,
            style_class: 'boxxy-spotlight-picker-entry',
            primary_icon: new St.Icon({
                icon_name: 'system-search-symbolic',
                icon_size: 15,
                style_class: 'boxxy-spotlight-picker-search-icon',
            }),
        });
        this._pickerEntry.clutter_text.single_line_mode = true;
        this._pickerEntry.clutter_text.activatable = true;
        this._pickerEntry.clutter_text.connect('text-changed', () => {
            this._pickerQuery = this._pickerEntry.get_text() || '';
            this._pickerSelectedIdx = 0;
            this._renderPickerGrid();
        });
        this._pickerEntry.clutter_text.connect('activate', () => {
            this._confirmPickerSelection();
        });
        pickerHeader.add_child(this._pickerEntry);

        this._pickerCountLabel = new St.Label({
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'boxxy-spotlight-picker-count',
        });
        pickerHeader.add_child(this._pickerCountLabel);

        const pickerBackBtn = new St.Button({
            label: 'Done',
            style_class: 'boxxy-spotlight-picker-done-btn',
            reactive: true,
            can_focus: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        pickerBackBtn.connect('clicked', () => this._closePicker());
        pickerHeader.add_child(pickerBackBtn);

        this._pickerBox.add_child(pickerHeader);

        this._pickerScroll = new St.ScrollView({
            style_class: 'boxxy-spotlight-picker-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            x_expand: true,
        });
        this._pickerGrid = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'boxxy-spotlight-picker-grid',
        });
        this._pickerScroll.set_child(this._pickerGrid);
        this._pickerBox.add_child(this._pickerScroll);

        const pickerHintRow = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'boxxy-spotlight-hints-row',
        });
        pickerHintRow.add_child(new St.Label({
            text: 'Type to filter  •  Arrows Navigate  •  Enter Select  •  Esc Back to Chat',
            style_class: 'boxxy-spotlight-hints-label',
        }));
        this._pickerBox.add_child(pickerHintRow);

        bodyBox.add_child(this._pickerBox);

        // Collapsible Pending Tasks Drawer for current character
        this._tasksDrawer = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'boxxy-spotlight-tasks-drawer',
            visible: false,
        });
        bodyBox.add_child(this._tasksDrawer);

        this._transcript = new ChatTranscriptView({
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
        this._entry.clutter_text.connect('text-changed', () => {
            if (!this._navigatingHistory) {
                this._historyIndex = -1;
                this._historyDraft = '';
            }
            this._syncComposerStyle();
        });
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
            text: 'Enter Send  •  Ctrl+Enter Boxxy  •  Ctrl+K Characters  •  Ctrl+N New  •  Ctrl+Tab Next  •  Esc Hide',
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

        if (ctrl && !shift && !alt && (symbol === Clutter.KEY_k || symbol === Clutter.KEY_K)) {
            if (this._daemonRunning && this._catalog.length > 0)
                this._togglePicker();
            return Clutter.EVENT_STOP;
        }

        if (this._pickerOpen)
            return this._handlePickerKeyPress(symbol, ctrl, shift, alt);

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

        if (!ctrl && !alt && !shift && this._entryFocused) {
            if (symbol === Clutter.KEY_Up) {
                if (this._navigatePromptHistory(-1))
                    return Clutter.EVENT_STOP;
            } else if (symbol === Clutter.KEY_Down) {
                if (this._navigatePromptHistory(1))
                    return Clutter.EVENT_STOP;
            }
        }

        return Clutter.EVENT_PROPAGATE;
    }

    setPromptHistory(items) {
        if (!Array.isArray(items))
            return;
        const merged = [];
        for (const raw of items) {
            const text = typeof raw === 'string' ? raw.trim() : '';
            if (text && merged[merged.length - 1] !== text)
                merged.push(text);
        }
        // Preserve any prompts typed locally during this session not yet in DB snapshot
        for (const local of this._promptHistory) {
            if (local && merged[merged.length - 1] !== local && !merged.includes(local))
                merged.push(local);
        }
        if (merged.length > 100)
            merged.splice(0, merged.length - 100);
        this._promptHistory = merged;
        if (this._historyIndex >= this._promptHistory.length)
            this._historyIndex = -1;
    }

    _recordPromptHistory(text) {
        const trimmed = (text || '').trim();
        if (!trimmed)
            return;
        if (this._promptHistory[this._promptHistory.length - 1] !== trimmed) {
            this._promptHistory.push(trimmed);
            if (this._promptHistory.length > 100)
                this._promptHistory.splice(0, this._promptHistory.length - 100);
        }
        this._historyIndex = -1;
        this._historyDraft = '';
    }

    _navigatePromptHistory(direction) {
        if (!this._entry || this._promptHistory.length === 0)
            return false;

        let nextText = null;
        if (direction < 0) {
            // Up: step older
            if (this._historyIndex === -1) {
                this._historyDraft = this._entry.get_text() || '';
                this._historyIndex = this._promptHistory.length - 1;
            } else if (this._historyIndex > 0) {
                this._historyIndex--;
            }
            nextText = this._promptHistory[this._historyIndex];
        } else {
            // Down: step newer or restore draft
            if (this._historyIndex === -1)
                return false;
            if (this._historyIndex < this._promptHistory.length - 1) {
                this._historyIndex++;
                nextText = this._promptHistory[this._historyIndex];
            } else {
                this._historyIndex = -1;
                nextText = this._historyDraft;
                this._historyDraft = '';
            }
        }

        if (nextText === null || nextText === undefined)
            return false;

        this._navigatingHistory = true;
        this._entry.set_text(nextText);
        this._entry.clutter_text.set_cursor_position(-1);
        this._entry.clutter_text.set_selection(-1, -1);
        this._navigatingHistory = false;
        this._syncComposerStyle();
        return true;
    }

    _handlePickerKeyPress(symbol, ctrl, shift, alt) {
        if (symbol === Clutter.KEY_Escape) {
            this._closePicker();
            return Clutter.EVENT_STOP;
        }

        const isEnter =
            symbol === Clutter.KEY_Return ||
            symbol === Clutter.KEY_KP_Enter ||
            symbol === Clutter.KEY_ISO_Enter;

        if (isEnter) {
            this._confirmPickerSelection();
            return Clutter.EVENT_STOP;
        }

        const isTab =
            symbol === Clutter.KEY_Tab ||
            symbol === Clutter.KEY_ISO_Left_Tab ||
            symbol === Clutter.KEY_KP_Tab;

        if (isTab && !ctrl && !alt) {
            const reverse = shift || symbol === Clutter.KEY_ISO_Left_Tab;
            this._movePickerSelection(reverse ? -1 : 1);
            return Clutter.EVENT_STOP;
        }

        if (symbol === Clutter.KEY_Down) {
            this._movePickerSelection(PICKER_COLUMNS);
            return Clutter.EVENT_STOP;
        }
        if (symbol === Clutter.KEY_Up) {
            this._movePickerSelection(-PICKER_COLUMNS);
            return Clutter.EVENT_STOP;
        }
        if (symbol === Clutter.KEY_Right && !(this._pickerEntry?.get_text() || '')) {
            this._movePickerSelection(1);
            return Clutter.EVENT_STOP;
        }
        if (symbol === Clutter.KEY_Left && !(this._pickerEntry?.get_text() || '')) {
            this._movePickerSelection(-1);
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _togglePicker() {
        if (this._pickerOpen)
            this._closePicker();
        else
            this._openPicker();
    }

    _openPicker() {
        if (!this._daemonRunning || this._catalog.length === 0)
            return;

        this._pickerOpen = true;
        this._pickerQuery = '';
        if (this._pickerEntry)
            this._pickerEntry.set_text('');

        const currentId = this.characterId;
        const currentIdx = this._catalog.findIndex(c => c.config?.id === currentId);
        this._pickerSelectedIdx = currentIdx >= 0 ? currentIdx : 0;

        this._syncAll();
        this._focusPickerEntry();
    }

    _closePicker() {
        if (!this._pickerOpen)
            return;
        this._pickerOpen = false;
        this._pickerQuery = '';
        if (this._pickerEntry)
            this._pickerEntry.set_text('');
        this._syncAll();
        this.focusEntry();
    }

    _focusPickerEntry() {
        if (!this._pickerEntry || !this.isOpen)
            return;
        this._clearTimers();
        this._focusIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._focusIdleId = 0;
            if (this._pickerEntry?.mapped && this._pickerBox?.visible)
                global.stage.set_key_focus(this._pickerEntry.clutter_text);
            return GLib.SOURCE_REMOVE;
        });
    }

    _movePickerSelection(delta) {
        const len = this._pickerFiltered.length;
        if (len === 0)
            return;
        let next = this._pickerSelectedIdx + delta;
        if (next < 0)
            next = len - 1;
        else if (next >= len)
            next = 0;
        this._pickerSelectedIdx = next;
        this._syncPickerHighlight();
    }

    _confirmPickerSelection() {
        const target = this._pickerFiltered[this._pickerSelectedIdx];
        if (!target)
            return;
        this._pickerOpen = false;
        this._pickerQuery = '';
        if (this._pickerEntry)
            this._pickerEntry.set_text('');
        this._onSelectCharacter(target);
    }

    _syncPickerHighlight() {
        for (let i = 0; i < this._pickerCards.length; i++) {
            const {btn, color, isCurrent} = this._pickerCards[i];
            const isSelected = i === this._pickerSelectedIdx;
            if (isSelected) {
                btn.add_style_class_name('boxxy-spotlight-picker-card-selected');
                btn.style =
                    `border-color: ${color}; ` +
                    `background-color: ${hexToRgba(color, 0.22)};`;
            } else {
                btn.remove_style_class_name('boxxy-spotlight-picker-card-selected');
                btn.style = isCurrent
                    ? `border-color: ${hexToRgba(color, 0.45)};`
                    : '';
            }
        }

        const activeCard = this._pickerCards[this._pickerSelectedIdx]?.btn;
        const vadj = this._pickerScroll?.vadjustment;
        if (activeCard && vadj) {
            const row = activeCard.get_parent();
            if (row) {
                const box = row.get_allocation_box();
                const top = box.y1;
                const bottom = box.y2;
                const cur = vadj.value;
                const page = vadj.page_size;
                if (top < cur)
                    vadj.set_value(top);
                else if (bottom > cur + page)
                    vadj.set_value(Math.max(0, bottom - page));
            }
        }
    }

    _getPendingTasksFor(info) {
        const charId = info?.config?.id;
        const charSlug = info?.config?.name;
        if (!charId && !charSlug)
            return [];
        return this._pendingTasks.filter(task =>
            (charId && task.character_id === charId) ||
            (charSlug && task.character_slug === charSlug)
        );
    }

    _getPendingTaskCount(info) {
        return this._getPendingTasksFor(info).length;
    }

    _toggleTasksDrawer() {
        const tasks = this._daemonRunning && this._charInfo
            ? this._getPendingTasksFor(this._charInfo)
            : [];
        if (tasks.length === 0) {
            this._tasksDrawerOpen = false;
            this._renderTasksDrawer();
            return;
        }
        if (this._pickerOpen)
            this._pickerOpen = false;
        this._tasksDrawerOpen = !this._tasksDrawerOpen;
        this._syncAll();
    }

    _renderTasksDrawer() {
        this._stopTaskCountdown();
        this._taskCountdownEntries = [];
        if (!this._tasksDrawer)
            return;
        this._tasksDrawer.destroy_all_children();

        const tasks = this._daemonRunning && this._charInfo && !this._pickerOpen
            ? this._getPendingTasksFor(this._charInfo)
            : [];

        if (!this._tasksDrawerOpen || tasks.length === 0) {
            if (tasks.length === 0)
                this._tasksDrawerOpen = false;
            this._tasksDrawer.visible = false;
            this._taskPill?.remove_style_class_name('boxxy-spotlight-task-pill-active');
            return;
        }

        const safeColor = sanitizeHexColor(this._charInfo?.config?.color);
        this._tasksDrawer.visible = true;
        this._tasksDrawer.style = `border-left-color: ${safeColor};`;
        this._taskPill?.add_style_class_name('boxxy-spotlight-task-pill-active');

        for (const task of tasks) {
            const row = new St.BoxLayout({
                orientation: Clutter.Orientation.HORIZONTAL,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'boxxy-spotlight-task-row',
            });

            row.add_child(new St.Icon({
                icon_name: 'alarm-symbolic',
                icon_size: 14,
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'boxxy-spotlight-task-icon',
                style: `color: ${safeColor};`,
            }));

            const payloadLabel = new St.Label({
                text: (task.payload || 'Scheduled Reminder').trim(),
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'boxxy-spotlight-task-payload',
            });
            payloadLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            row.add_child(payloadLabel);

            const countdown = formatTaskCountdown(task.due_at_unix, task.remaining_secs);
            const subLabel = new St.Label({
                text: countdown,
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'boxxy-spotlight-task-countdown',
            });
            row.add_child(subLabel);
            this._taskCountdownEntries.push({subLabel, task});

            if (task.pane_id && task.id && this._onCancelTask) {
                const cancelBtn = new St.Button({
                    style_class: 'boxxy-circle-btn boxxy-circle-btn-danger boxxy-spotlight-task-cancel-btn',
                    reactive: true,
                    can_focus: true,
                    track_hover: true,
                    accessible_name: 'Cancel Task',
                    y_align: Clutter.ActorAlign.CENTER,
                    child: new St.Icon({
                        icon_name: 'window-close-symbolic',
                        icon_size: 12,
                    }),
                });
                cancelBtn.connect('clicked', () => {
                    this._onCancelTask(task.pane_id, task.id);
                });
                row.add_child(cancelBtn);
            }

            this._tasksDrawer.add_child(row);
        }

        if (this.isOpen)
            this._startTaskCountdown();
    }

    _getCharacterLiveMeta(info) {
        const cfg = info?.config || {};
        const selected = cfg.id === this.characterId;
        const inTerm = isCharacterActive(info);
        const paneId = getActivePaneId(info);
        const compClaim = this._claims.find(
            c => c.character_id === cfg.id && c.holder_kind === 'Companion'
        );
        const hasCompClaim = Boolean(compClaim);
        const isThinking = selected
            ? this._thinking
            : Boolean(
                (paneId && this._thinkingHolders[paneId]) ||
                (compClaim?.holder_id && this._thinkingHolders[compClaim.holder_id])
            );
        const pendingTaskCount = this._getPendingTaskCount(info);
        return {selected, inTerm, hasCompClaim, isThinking, pendingTaskCount};
    }

    _renderPickerGrid() {
        if (!this._pickerGrid)
            return;
        this._pickerGrid.destroy_all_children();
        this._pickerCards = [];

        const q = (this._pickerQuery || '').trim().toLowerCase();
        const filtered = q
            ? this._catalog.filter(info => {
                const cfg = info?.config || {};
                const display = formatCharacterName(cfg.display_name || cfg.name).toLowerCase();
                const slug = (cfg.name || '').toLowerCase();
                const duty = formatCharacterDuty(cfg.duties).toLowerCase();
                const model = (info?.model_label || '').toLowerCase();
                return (
                    display.includes(q) ||
                    slug.includes(q) ||
                    duty.includes(q) ||
                    model.includes(q)
                );
            })
            : [...this._catalog];

        this._pickerFiltered = filtered;
        if (this._pickerSelectedIdx >= filtered.length)
            this._pickerSelectedIdx = Math.max(0, filtered.length - 1);

        if (this._pickerCountLabel) {
            this._pickerCountLabel.set_text(
                q
                    ? `${filtered.length} / ${this._catalog.length}`
                    : `${this._catalog.length}`
            );
        }

        if (filtered.length === 0) {
            const emptyLabel = new St.Label({
                text: `No characters matching “${this._pickerQuery.trim()}”`,
                x_align: Clutter.ActorAlign.CENTER,
                style_class: 'boxxy-spotlight-picker-empty',
            });
            this._pickerGrid.add_child(emptyLabel);
            return;
        }

        for (let i = 0; i < filtered.length; i += PICKER_COLUMNS) {
            const rowBox = new St.BoxLayout({
                orientation: Clutter.Orientation.HORIZONTAL,
                homogeneous: true,
                x_expand: true,
                style_class: 'boxxy-spotlight-picker-row',
            });

            for (let col = 0; col < PICKER_COLUMNS; col++) {
                const idx = i + col;
                const info = filtered[idx];
                if (!info) {
                    rowBox.add_child(new St.Widget({x_expand: true}));
                    continue;
                }

                const cfg = info.config || {};
                const name = formatCharacterName(cfg.display_name || cfg.name) || 'Character';
                const duty = formatCharacterDuty(cfg.duties);
                const modelLabel = (info.model_label || '').trim();
                const color = sanitizeHexColor(cfg.color);
                const {selected: isCurrent, inTerm, hasCompClaim, isThinking, pendingTaskCount} =
                    this._getCharacterLiveMeta(info);

                const cardInner = new St.BoxLayout({
                    orientation: Clutter.Orientation.HORIZONTAL,
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                    style_class: 'boxxy-spotlight-picker-card-inner',
                });

                cardInner.add_child(
                    this._avatarCache.createAvatar(info, name, color, PICKER_AVATAR_SIZE)
                );

                const textCol = new St.BoxLayout({
                    orientation: Clutter.Orientation.VERTICAL,
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                    style_class: 'boxxy-spotlight-picker-card-text',
                });

                const titleRow = new St.BoxLayout({
                    orientation: Clutter.Orientation.HORIZONTAL,
                    y_align: Clutter.ActorAlign.CENTER,
                    style_class: 'boxxy-spotlight-picker-title-row',
                });

                const nameLabel = new St.Label({
                    text: name,
                    style_class: 'boxxy-spotlight-picker-name',
                    y_align: Clutter.ActorAlign.CENTER,
                });
                nameLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                titleRow.add_child(nameLabel);

                if (isThinking || inTerm || hasCompClaim) {
                    const dotColor = isThinking
                        ? '#f8e45c'
                        : (inTerm ? '#33d17a' : color);
                    titleRow.add_child(new St.Bin({
                        style_class: 'boxxy-spotlight-pill-dot',
                        style: `background-color: ${dotColor};`,
                        y_align: Clutter.ActorAlign.CENTER,
                    }));
                }

                if (pendingTaskCount > 0) {
                    const badgeBox = new St.BoxLayout({
                        orientation: Clutter.Orientation.HORIZONTAL,
                        y_align: Clutter.ActorAlign.CENTER,
                        style_class: 'boxxy-spotlight-picker-task-badge',
                    });
                    badgeBox.add_child(new St.Icon({
                        icon_name: 'alarm-symbolic',
                        icon_size: 11,
                        y_align: Clutter.ActorAlign.CENTER,
                        style: `color: ${color};`,
                    }));
                    badgeBox.add_child(new St.Label({
                        text: `${pendingTaskCount}`,
                        y_align: Clutter.ActorAlign.CENTER,
                    }));
                    titleRow.add_child(badgeBox);
                }

                textCol.add_child(titleRow);

                const subText = isThinking
                    ? 'Working…'
                    : (inTerm
                        ? (modelLabel ? `Live in Terminal · ${modelLabel}` : 'Live in Terminal')
                        : (modelLabel || duty || cfg.name || ''));
                if (subText) {
                    const subLabel = new St.Label({
                        text: subText,
                        style_class: isThinking
                            ? 'boxxy-spotlight-picker-duty boxxy-char-duty-thinking'
                            : 'boxxy-spotlight-picker-duty',
                    });
                    subLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                    textCol.add_child(subLabel);
                }

                cardInner.add_child(textCol);

                const catalogIdx = this._catalog.indexOf(info);
                if (!q && catalogIdx >= 0 && catalogIdx < 9) {
                    cardInner.add_child(new St.Label({
                        text: `Alt+${catalogIdx + 1}`,
                        y_align: Clutter.ActorAlign.CENTER,
                        style_class: 'boxxy-spotlight-picker-shortcut',
                    }));
                }

                const cardBtn = new St.Button({
                    style_class: 'boxxy-spotlight-picker-card',
                    reactive: true,
                    can_focus: true,
                    track_hover: true,
                    x_expand: true,
                    accessible_name: `Select ${name}`,
                    child: cardInner,
                });
                cardBtn.connect('enter-event', () => {
                    this._pickerSelectedIdx = idx;
                    this._syncPickerHighlight();
                    return Clutter.EVENT_PROPAGATE;
                });
                cardBtn.connect('clicked', () => {
                    this._pickerSelectedIdx = idx;
                    this._confirmPickerSelection();
                });

                rowBox.add_child(cardBtn);
                this._pickerCards.push({btn: cardBtn, color, isCurrent});
            }

            this._pickerGrid.add_child(rowBox);
        }

        this._syncPickerHighlight();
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
        this._pickerOpen = false;
        this._pickerQuery = '';
        this._tasksDrawerOpen = false;
        this._historyIndex = -1;
        this._historyDraft = '';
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
        if (this.isOpen) {
            this._renderSwitcher();
            if (this._pickerOpen)
                this._renderPickerGrid();
        }
    }

    setPendingTasks(tasks) {
        this._pendingTasks = Array.isArray(tasks) ? tasks : [];
        if (this.isOpen) {
            this._renderSwitcher();
            this._syncHeroBadges();
            this._renderTasksDrawer();
            if (this._pickerOpen)
                this._renderPickerGrid();
        }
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
            if (!this._pickerOpen)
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
            if (!this._pickerOpen && this._ready && !this._thinking)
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
            this._recordPromptHistory(text);
            this._entry.set_text('');
            this.close();
            this._onSendAndContinue(text);
            return;
        }

        if (!text || !this._ready || this._thinking)
            return;

        this._recordPromptHistory(text);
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
        let visibleChars = this._catalog.slice(0, MAX_SWITCHER_AVATARS);
        if (currentId && !visibleChars.some(c => c.config?.id === currentId)) {
            const activeItem = this._catalog.find(c => c.config?.id === currentId);
            if (activeItem)
                visibleChars = [...visibleChars.slice(0, MAX_SWITCHER_AVATARS - 1), activeItem];
        }

        for (const info of visibleChars) {
            const cfg = info.config || {};
            const name = formatCharacterName(cfg.display_name || cfg.name) || 'Character';
            const color = sanitizeHexColor(cfg.color);
            const {selected, inTerm, hasCompClaim, isThinking, pendingTaskCount} =
                this._getCharacterLiveMeta(info);

            const avatarStack = new St.Widget({
                layout_manager: new Clutter.BinLayout(),
                width: SWITCHER_AVATAR_SIZE,
                height: SWITCHER_AVATAR_SIZE,
            });

            avatarStack.add_child(
                this._avatarCache.createAvatar(info, name, color, SWITCHER_AVATAR_SIZE)
            );

            if (isThinking || pendingTaskCount > 0 || inTerm || (hasCompClaim && !selected)) {
                const dotColor = isThinking
                    ? '#f8e45c'
                    : (pendingTaskCount > 0
                        ? '#ffa348'
                        : (inTerm ? '#33d17a' : color));
                avatarStack.add_child(new St.Bin({
                    style_class: 'boxxy-spotlight-avatar-badge',
                    style: `background-color: ${dotColor};`,
                    x_align: Clutter.ActorAlign.END,
                    y_align: Clutter.ActorAlign.END,
                }));
            }

            const avatarBtn = new St.Button({
                style_class: selected
                    ? 'boxxy-spotlight-avatar-btn boxxy-spotlight-avatar-btn-selected'
                    : 'boxxy-spotlight-avatar-btn',
                style: selected
                    ? `border-color: ${color}; background-color: ${hexToRgba(color, 0.34)};`
                    : (hasCompClaim ? `border-color: ${hexToRgba(color, 0.48)};` : ''),
                reactive: true,
                can_focus: true,
                track_hover: true,
                accessible_name: `Switch to ${name}`,
                y_align: Clutter.ActorAlign.CENTER,
                child: avatarStack,
            });
            avatarBtn.connect('clicked', () => {
                if (this._pickerOpen)
                    this._pickerOpen = false;
                this._onSelectCharacter(info);
            });
            this._switcherBox.add_child(avatarBtn);
        }

        if (this._catalog.length > 1) {
            const overflow = Math.max(0, this._catalog.length - visibleChars.length);
            const moreBtn = new St.Button({
                style_class: this._pickerOpen
                    ? 'boxxy-spotlight-more-btn boxxy-spotlight-more-btn-active'
                    : 'boxxy-spotlight-more-btn',
                reactive: true,
                can_focus: true,
                track_hover: true,
                accessible_name: 'Browse All Characters (Ctrl+K)',
                y_align: Clutter.ActorAlign.CENTER,
            });

            if (overflow > 0) {
                moreBtn.set_label(`+${overflow}`);
            } else {
                moreBtn.set_child(new St.Icon({
                    icon_name: 'view-grid-symbolic',
                    icon_size: 15,
                }));
            }

            moreBtn.connect('clicked', () => this._togglePicker());
            this._switcherBox.add_child(moreBtn);
        }
    }

    _syncHeroBadges() {
        if (this._taskPill && this._taskPillLabel) {
            const taskCount = this._daemonRunning && this._charInfo
                ? this._getPendingTaskCount(this._charInfo)
                : 0;
            if (taskCount > 0) {
                const safeColor = sanitizeHexColor(this._charInfo?.config?.color);
                const arrow = this._tasksDrawerOpen ? '▴' : '▾';
                this._taskPillLabel.set_text(
                    taskCount === 1 ? `1 Task ${arrow}` : `${taskCount} Tasks ${arrow}`
                );
                if (this._taskPillIcon)
                    this._taskPillIcon.style = `color: ${safeColor};`;
                this._taskPill.style = this._tasksDrawerOpen
                    ? `background-color: ${hexToRgba(safeColor, 0.24)}; border-color: ${hexToRgba(safeColor, 0.65)};`
                    : `border-color: ${hexToRgba(safeColor, 0.45)};`;
                this._taskPill.visible = true;
            } else {
                this._taskPill.visible = false;
            }
        }

        if (this._modelPill) {
            const modelLabel = this._daemonRunning && this._charInfo?.model_label
                ? String(this._charInfo.model_label).trim()
                : '';
            if (modelLabel) {
                this._modelPill.set_text(modelLabel);
                this._modelPill.visible = true;
            } else {
                this._modelPill.visible = false;
            }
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

        this._syncHeroBadges();
        this._syncHeaderStatus();

        if (!this._daemonRunning) {
            this._pickerOpen = false;
            this._tasksDrawerOpen = false;
            this._offlineBox.visible = true;
            this._pickerBox.visible = false;
            this._renderTasksDrawer();
            this._transcript.actor.visible = false;
            this._composerBox.visible = false;
            return;
        }

        this._offlineBox.visible = false;

        if (this._pickerOpen) {
            this._pickerBox.visible = true;
            this._renderTasksDrawer();
            this._transcript.actor.visible = false;
            this._composerBox.visible = false;
            this._renderPickerGrid();
            return;
        }

        this._pickerBox.visible = false;
        this._renderTasksDrawer();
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
