import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    ALWAYS_NEW_CHAT_KEY,
    AUTO_EXPAND_CHARS_KEY,
    DEFAULT_SPOTLIGHT_CHAR_KEY,
    LAST_SPOTLIGHT_CHAR_KEY,
    MAX_COMPANION_UI_ITEMS,
    SHORTCUT_ACTION_QUICK_CHAT,
    SHORTCUT_ACTION_SPOTLIGHT,
    SHORTCUT_SLOTS,
    SHORTCUT_SPOTLIGHT_KEY,
    SPOTLIGHT_DIM_BG_KEY,
} from './lib/constants.js';
import {AgentClient, DevAgentWatcher} from './lib/dbus.js';
import {
    formatAcceleratorHint,
    getActivePaneId,
    isCharacterActive,
    isInternalSystemBanner,
    stripMarkdownImages,
    summarizeLiveTraceArtifacts,
    summarizeTraceStatus,
} from './lib/format.js';
import {
    launchBoxxyTerminal,
    startAgentDaemon,
} from './lib/launcher.js';
import {AvatarCache} from './ui/avatarCache.js';
import {BoxxyIndicator} from './ui/indicator.js';
import {CharacterSpotlight} from './ui/spotlightDialog.js';
import {
    focusBoxxyWindow,
    focusOrLaunchBoxxyWindow,
} from './ui/windowFocus.js';

export default class BoxxyExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._catalog = [];
        this._claims = [];
        this._thinkingHolders = {};
        this._avatarCache = new AvatarCache();
        this._quickSession = null;
        this._pendingLaunch = null; // { slug: string, surface: 'spotlight' | 'popup' }
        this._claimEpoch = 0;

        this._spotlight = new CharacterSpotlight({
            avatarCache: this._avatarCache,
            onSelectCharacter: charInfo => void this._openSpotlightForCharacter(charInfo),
            onNewChat: () => void this._startNewConversation(),
            onExitSession: charInfo => void this._exitCompanionSession(charInfo),
            onUserDismiss: () => void this._handleSpotlightDismissed(),
            onContinueInApp: () => void this._continueQuickChatInApp(),
            onSendAndContinue: query => void this._sendAndContinueInApp(query),
            onFocusPane: paneId => void this._focusPane(paneId),
            onStartAgent: () => startAgentDaemon(),
            onSendQuery: query => void this._sendQuickChatQuery(query),
            onAbortTurn: () => void this._abortQuickChatTurn(),
        });

        this._indicator = new BoxxyIndicator({
            uuid: this.uuid,
            extensionPath: this.path,
            avatarCache: this._avatarCache,
            onStartAgent: () => startAgentDaemon(),
            onStopAgent: () => void this._agent?.requestStop(),
            onReloadAgent: () => void this._agent?.requestReload(),
            onStopDevAgent: busName => void this._devWatcher?.stopInstance(busName),
            onReloadDevAgent: busName => void this._devWatcher?.reloadInstance(busName),
            onOpenSpotlight: () => void this._summonSpotlight(''),
            onOpenTerminal: () => focusOrLaunchBoxxyWindow(),
            onOpenPreferences: () => this.openPreferences(),
            onMenuOpened: () => this._agent?.refreshVolatile(),
            onFocusPane: paneId => void this._focusPane(paneId),
            onSpawnCharacter: charKey => void this._spawnCharacter(charKey),
            onQuickChatStart: charInfo =>
                void this._openCompanionChat(
                    charInfo,
                    'popup',
                    this._shouldForceNewOnOpen(charInfo, 'popup')
                ),
            onQuickChatNew: () => void this._startNewConversation(),
            onQuickChatExit: charInfo => void this._exitCompanionSession(charInfo),
            onQuickChatClose: () => void this._parkCurrentSession(true),
            onQuickChatExpandSpotlight: () => void this._promotePopupChatToSpotlight(),
            onQuickChatContinue: () => void this._continueQuickChatInApp(),
            onQuickChatSendAndContinue: query => void this._sendAndContinueInApp(query),
            onQuickChatSend: query => void this._sendQuickChatQuery(query),
            onQuickChatAbort: () => void this._abortQuickChatTurn(),
            onRestoreDetached: pid => void this._restoreDetached(pid),
            onTerminateDetached: pid => void this._agent?.terminateDetachedSession(pid),
            onCancelTask: (paneId, taskId) => void this._agent?.cancelPendingTask(paneId, taskId),
        });

        const syncSpotlightHint = () => {
            if (!this._settings || !this._indicator)
                return;
            const accel = this._settings.get_strv(SHORTCUT_SPOTLIGHT_KEY)[0] || '';
            this._indicator.setSpotlightShortcutHint(formatAcceleratorHint(accel));
        };

        this._indicator.setAutoExpandCharacters(
            this._settings.get_boolean(AUTO_EXPAND_CHARS_KEY)
        );
        this._spotlight.setDimBackground(
            this._settings.get_boolean(SPOTLIGHT_DIM_BG_KEY)
        );
        syncSpotlightHint();

        this._autoExpandSigId = this._settings.connect(
            `changed::${AUTO_EXPAND_CHARS_KEY}`,
            () => {
                if (this._settings && this._indicator) {
                    this._indicator.setAutoExpandCharacters(
                        this._settings.get_boolean(AUTO_EXPAND_CHARS_KEY)
                    );
                }
            }
        );
        this._spotlightAccelSigId = this._settings.connect(
            `changed::${SHORTCUT_SPOTLIGHT_KEY}`,
            syncSpotlightHint
        );
        this._dimBgSigId = this._settings.connect(
            `changed::${SPOTLIGHT_DIM_BG_KEY}`,
            () => {
                if (this._settings && this._spotlight) {
                    this._spotlight.setDimBackground(
                        this._settings.get_boolean(SPOTLIGHT_DIM_BG_KEY)
                    );
                }
            }
        );

        this._agent = new AgentClient({
            onStateChanged: running => {
                if (!running) {
                    this._catalog = [];
                    this._claims = [];
                    this._thinkingHolders = {};
                    this._pendingLaunch = null;
                    this._teardownQuickSessionLocal();
                }
                this._indicator?.setDaemonRunning(running);
                this._spotlight?.setDaemonRunning(running);
            },
            onStatusMetadata: meta => {
                this._thinkingHolders =
                    meta?.thinking_holders && typeof meta.thinking_holders === 'object'
                        ? meta.thinking_holders
                        : {};
                this._indicator?.setStatusMetadata(meta);
                this._spotlight?.setThinkingHolders(this._thinkingHolders);
            },
            onCatalogChanged: (catalog, claims) => {
                this._catalog = catalog;
                this._claims = claims;
                this._indicator?.setCatalog(catalog, claims);
                this._spotlight?.setCatalog(catalog, claims);
                this._reconcileQuickSessionWithCatalog(catalog, claims);
            },
            onDetachedChanged: sessions => {
                this._indicator?.setDetachedSessions(sessions);
            },
            onTasksChanged: tasks => {
                this._indicator?.setPendingTasks(tasks);
            },
        });

        this._devWatcher = new DevAgentWatcher(instances => {
            this._indicator?.setDevInstances(instances);
        });

        this._agent.start();
        this._devWatcher.start();
        this._setupShortcuts();
    }

    disable() {
        this._teardownShortcuts();
        this._pendingLaunch = null;
        this._claimEpoch++;

        if (this._autoExpandSigId && this._settings) {
            this._settings.disconnect(this._autoExpandSigId);
            this._autoExpandSigId = 0;
        }
        if (this._spotlightAccelSigId && this._settings) {
            this._settings.disconnect(this._spotlightAccelSigId);
            this._spotlightAccelSigId = 0;
        }
        if (this._dimBgSigId && this._settings) {
            this._settings.disconnect(this._dimBgSigId);
            this._dimBgSigId = 0;
        }

        if (this._quickSession) {
            const {holderId, surfaceOwner, unsubscribe} = this._quickSession;
            this._quickSession = null;
            unsubscribe?.();
            if (surfaceOwner === 'companion')
                this._agent?.parkCompanionHolderBestEffort(holderId);
        }

        this._spotlight?.destroy();
        this._spotlight = null;

        this._devWatcher?.destroy();
        this._devWatcher = null;

        this._agent?.destroy();
        this._agent = null;

        this._indicator?.destroy();
        this._indicator = null;

        this._avatarCache?.invalidate();
        this._avatarCache = null;

        this._catalog = [];
        this._claims = [];
        this._thinkingHolders = {};
        this._settings = null;
    }

    _setupShortcuts() {
        Main.wm.addKeybinding(
            SHORTCUT_SPOTLIGHT_KEY,
            this._settings,
            Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.ALL,
            () => void this._toggleGlobalSpotlight()
        );

        for (let i = 1; i <= SHORTCUT_SLOTS; i++) {
            Main.wm.addKeybinding(
                `shortcut-${i}`,
                this._settings,
                Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.ALL,
                () => void this._handleShortcut(i)
            );
        }
    }

    _teardownShortcuts() {
        Main.wm.removeKeybinding(SHORTCUT_SPOTLIGHT_KEY);
        for (let i = 1; i <= SHORTCUT_SLOTS; i++)
            Main.wm.removeKeybinding(`shortcut-${i}`);
    }

    async _toggleGlobalSpotlight() {
        if (this._spotlight?.isOpen) {
            this._spotlight.close();
            await this._handleSpotlightDismissed();
            return;
        }
        await this._summonSpotlight('');
    }

    _resolveDefaultSpotlightTarget(preferredKey = '') {
        let target = preferredKey ? this._findCharacter(preferredKey) : null;

        // If a background turn is actively running right now, surface it first.
        if (!target && this._quickSession?.thinking && this._quickSession.characterId)
            target = this._findCharacter(this._quickSession.characterId);

        // Honor explicit Default Spotlight Character preference if configured.
        if (!target && this._settings) {
            const defaultChar = (this._settings.get_string(DEFAULT_SPOTLIGHT_CHAR_KEY) || '').trim();
            if (defaultChar)
                target = this._findCharacter(defaultChar);
        }

        // Otherwise fall back to the active/last-used character, then the first available character.
        if (!target && this._quickSession?.characterId)
            target = this._findCharacter(this._quickSession.characterId);

        if (!target && this._settings) {
            const savedLast = this._settings.get_string(LAST_SPOTLIGHT_CHAR_KEY);
            target = this._findCharacter(savedLast);
        }

        if (!target) {
            target =
                this._catalog.find(c => !isCharacterActive(c)) ||
                this._catalog[0] ||
                null;
        }

        return target;
    }

    _isCharacterInUse(charInfo) {
        const charId = charInfo?.config?.id;
        if (!charId)
            return false;

        // Active in a Boxxy Terminal pane (or detached background pane).
        if (isCharacterActive(charInfo))
            return true;

        // Open in this extension's live session with conversation activity or an active turn.
        if (
            this._quickSession?.characterId === charId &&
            (this._quickSession.thinking || this._quickSession.items.length > 0)
        ) {
            return true;
        }

        // Open or parked in Boxxy Agent (`HolderKind::Pane` or `HolderKind::Companion`).
        // Once a companion session has conversation activity, it stays claimed until explicitly
        // exited via `CloseCompanionSession` / `Exit`.
        if ((this._claims || []).some(c => c.character_id === charId))
            return true;

        return false;
    }

    _shouldForceNewOnOpen(charInfo, targetSurface = 'spotlight') {
        if (!this._settings?.get_boolean(ALWAYS_NEW_CHAT_KEY))
            return false;

        const charId = charInfo?.config?.id;
        if (!charId)
            return false;

        // Clicking the already-open character pill while Spotlight / Quick Chat is visible
        // should never wipe the conversation currently on screen.
        const alreadyVisibleOnChar =
            this._quickSession?.characterId === charId &&
            this._quickSession.ready &&
            ((targetSurface === 'spotlight' && this._spotlight?.isOpen) ||
             (targetSurface === 'popup' && this._indicator?.isMenuOpen && this._quickSession.surface === 'popup'));
        if (alreadyVisibleOnChar)
            return false;

        return !this._isCharacterInUse(charInfo);
    }

    async _summonSpotlight(preferredKey = '') {
        this._indicator?.closeMenu();
        this._indicator?.clearUnreadBadge();

        if (!this._agent?.isRunning) {
            this._pendingLaunch = {
                slug: preferredKey,
                surface: 'spotlight',
            };
            startAgentDaemon();
            this._spotlight?.presentSession(null, null);
            this._spotlight?.open();
            return;
        }

        void this._agent.fetchStatus();
        const target = this._resolveDefaultSpotlightTarget(preferredKey);

        if (!target) {
            this._spotlight?.presentSession(null, null);
            this._spotlight?.open();
            return;
        }

        await this._openSpotlightForCharacter(target);
    }

    async _openSpotlightForCharacter(charInfo) {
        if (!charInfo)
            return;

        const forceNew = this._shouldForceNewOnOpen(charInfo, 'spotlight');
        this._rememberSpotlightCharacter(charInfo);
        this._indicator?.closeMenu();
        this._indicator?.clearUnreadBadge();

        await this._openCompanionChat(charInfo, 'spotlight', forceNew);
    }

    async _startNewConversation() {
        const charInfo = this._quickSession?.charInfo
            ? (this._findCharacter(this._quickSession.characterId) || this._quickSession.charInfo)
            : null;
        if (!charInfo)
            return;

        const surface = this._quickSession?.surface || 'spotlight';
        await this._openCompanionChat(charInfo, surface, true);
    }

    _rememberSpotlightCharacter(charInfo) {
        if (!this._settings || !charInfo?.config)
            return;
        const slug = charInfo.config.name || charInfo.config.id || '';
        if (slug)
            this._settings.set_string(LAST_SPOTLIGHT_CHAR_KEY, slug);
    }

    async _promotePopupChatToSpotlight() {
        if (!this._quickSession) {
            await this._summonSpotlight('');
            return;
        }

        const charInfo =
            this._findCharacter(this._quickSession.characterId) ||
            this._quickSession.charInfo;
        if (!charInfo)
            return;

        this._rememberSpotlightCharacter(charInfo);
        this._quickSession.surface = 'spotlight';
        this._indicator?.hideQuickChat();
        this._spotlight?.presentSession(charInfo, this._quickSession);
        this._spotlight?.open();
    }

    async _handleSpotlightDismissed() {
        if (!this._quickSession)
            return;

        // If a turn is actively running when Spotlight is dismissed, keep the D-Bus
        // event subscription alive in the background so the top-bar badge notifies
        // the user when the answer completes.
        if (this._quickSession.thinking) {
            this._quickSession.surface = 'popup';
            const charInfo =
                this._findCharacter(this._quickSession.characterId) ||
                this._quickSession.charInfo;
            if (charInfo)
                this._indicator?.showQuickChat(charInfo, this._quickSession);
            return;
        }

        await this._parkCurrentSession(true);
    }

    async _handleShortcut(index) {
        if (!this._settings)
            return;

        const slugs = this._settings.get_strv('shortcut-slugs');
        const slug = (slugs[index - 1] || '').trim();
        if (!slug)
            return;

        const action = this._settings.get_string('shortcut-action');

        if (!this._agent?.isRunning) {
            if (action === SHORTCUT_ACTION_SPOTLIGHT) {
                await this._summonSpotlight(slug);
                return;
            }
            if (action === SHORTCUT_ACTION_QUICK_CHAT) {
                this._pendingLaunch = {slug, surface: 'popup'};
                startAgentDaemon();
                this._indicator?.openMenu();
                return;
            }
            launchBoxxyTerminal();
            return;
        }

        const charInfo = this._findCharacter(slug);

        // Toggle closed if Spotlight is already open on this exact character
        if (
            action === SHORTCUT_ACTION_SPOTLIGHT &&
            this._spotlight?.isOpen &&
            charInfo &&
            this._spotlight.characterId === charInfo.config?.id
        ) {
            this._spotlight.close();
            await this._handleSpotlightDismissed();
            return;
        }

        if (action === SHORTCUT_ACTION_SPOTLIGHT) {
            if (charInfo)
                await this._openSpotlightForCharacter(charInfo);
            else
                await this._summonSpotlight(slug);
            return;
        }

        if (action === SHORTCUT_ACTION_QUICK_CHAT && charInfo) {
            if (this._spotlight?.isOpen)
                this._spotlight.close();
            const forceNew = this._shouldForceNewOnOpen(charInfo, 'popup');
            this._indicator?.openMenu();
            await this._openCompanionChat(charInfo, 'popup', forceNew);
            return;
        }

        if (this._spotlight?.isOpen)
            this._spotlight.close();

        if (charInfo && isCharacterActive(charInfo)) {
            const paneId = getActivePaneId(charInfo);
            if (paneId)
                await this._focusPane(paneId);
            return;
        }

        await this._spawnCharacter(charInfo?.config?.id || slug);
    }

    _findCharacter(key) {
        if (!key)
            return null;
        return this._catalog.find(
            c => c.config?.id === key || c.config?.name === key
        ) || null;
    }

    _reconcileQuickSessionWithCatalog(catalog, claims = []) {
        if (this._pendingLaunch && Array.isArray(catalog) && catalog.length > 0) {
            const pending = this._pendingLaunch;
            this._pendingLaunch = null;
            const info = this._resolveDefaultSpotlightTarget(pending.slug);

            if (pending.surface === 'spotlight') {
                if (info)
                    void this._openSpotlightForCharacter(info);
                return;
            }
            if (info) {
                const forceNew = this._shouldForceNewOnOpen(info, 'popup');
                void this._openCompanionChat(info, 'popup', forceNew);
                return;
            }
        }

        if (!this._quickSession)
            return;

        const currentInfo = (catalog || []).find(
            c => c.config?.id === this._quickSession.characterId
        );
        if (!currentInfo) {
            const wasSpotlight = this._quickSession.surface === 'spotlight';
            this._teardownQuickSessionLocal();
            this._indicator?.hideQuickChat();
            if (wasSpotlight && this._spotlight?.isOpen)
                this._spotlight.close();
            return;
        }

        this._quickSession.charInfo = currentInfo;

        const activeClaim = (claims || []).find(
            c => c.character_id === this._quickSession.characterId
        );

        // If Boxxy Terminal switched or resumed a different session_id on this character,
        // re-open cleanly so our ClawEvent subscription tracks the new live session!
        if (
            activeClaim?.session_id &&
            this._quickSession.ready &&
            activeClaim.session_id !== this._quickSession.sessionId
        ) {
            const surface = this._quickSession.surface;
            const anyVisible = Boolean(this._spotlight?.isOpen || this._indicator?.isMenuOpen);
            this._teardownQuickSessionLocal();
            if (anyVisible)
                void this._openCompanionChat(currentInfo, surface, false);
            else
                this._indicator?.hideQuickChat();
            return;
        }

        // Track live ownership transitions seamlessly (e.g. Terminal pane adopts Companion chat,
        // or Terminal pane closes while Companion overlay is open).
        const paneId = getActivePaneId(currentInfo);
        if (paneId) {
            this._quickSession.surfaceOwner = 'pane';
            this._quickSession.paneId = paneId;
            this._quickSession.holderId = paneId;
            this._syncActiveSurface();
        } else if (this._quickSession.surfaceOwner === 'pane') {
            // The Terminal pane closed — seamlessly re-open/resume under Companion ownership if visible!
            if (!activeClaim) {
                if (this._spotlight?.isOpen || this._indicator?.isMenuOpen) {
                    const surface = this._quickSession.surface;
                    this._teardownQuickSessionLocal();
                    void this._openCompanionChat(currentInfo, surface, false);
                } else {
                    this._teardownQuickSessionLocal();
                    this._indicator?.hideQuickChat();
                }
            }
        }
    }

    _teardownQuickSessionLocal() {
        this._claimEpoch++;
        if (!this._quickSession)
            return;
        const {unsubscribe} = this._quickSession;
        this._quickSession = null;
        unsubscribe?.();
    }

    _syncActiveSurface() {
        if (!this._quickSession)
            return;
        if (this._quickSession.surface === 'spotlight')
            this._spotlight?.syncSessionState(this._quickSession);
        else
            this._indicator?.syncQuickChat(this._quickSession);
    }

    _syncLocalThinkingHolder(statusText = '') {
        const holderId = this._quickSession?.holderId;
        if (!holderId)
            return;

        if (statusText)
            this._thinkingHolders = {...this._thinkingHolders, [holderId]: statusText};
        else if (this._thinkingHolders?.[holderId]) {
            const next = {...this._thinkingHolders};
            delete next[holderId];
            this._thinkingHolders = next;
        }
        this._spotlight?.setThinkingHolders(this._thinkingHolders);
    }

    async _openCompanionChat(charInfo, surface = 'spotlight', forceNew = false) {
        const charId = charInfo?.config?.id;
        if (!charId || !this._agent?.isRunning)
            return;

        // Already connected to this exact character and not forcing a new chat — just switch/focus!
        if (!forceNew && this._quickSession?.characterId === charId && this._quickSession.ready) {
            this._quickSession.charInfo = charInfo;
            this._quickSession.surface = surface;
            if (surface === 'spotlight') {
                this._indicator?.hideQuickChat();
                this._spotlight?.presentSession(charInfo, this._quickSession);
                this._spotlight?.open();
            } else {
                if (this._spotlight?.isOpen)
                    this._spotlight.close();
                this._indicator?.showQuickChat(charInfo, this._quickSession);
            }
            return;
        }

        if (this._quickSession) {
            if (this._quickSession.characterId !== charId)
                await this._parkCurrentSession(surface !== 'popup');
            else
                this._teardownQuickSessionLocal();
        }

        const epoch = ++this._claimEpoch;
        this._quickSession = {
            holderId: '',
            sessionId: '',
            characterId: charId,
            charInfo,
            surface,
            surfaceOwner: isCharacterActive(charInfo) ? 'pane' : 'companion',
            paneId: getActivePaneId(charInfo),
            ready: false,
            thinking: false,
            statusText: '',
            items: [],
            totalItems: 0,
            errorText: '',
            pendingLocalEcho: '',
            unsubscribe: null,
        };

        if (surface === 'spotlight') {
            this._indicator?.hideQuickChat();
            this._spotlight?.presentSession(charInfo, this._quickSession);
            this._spotlight?.open();
        } else {
            if (this._spotlight?.isOpen)
                this._spotlight.close();
            this._indicator?.showQuickChat(charInfo, this._quickSession);
        }

        const res = await this._agent.openCompanionSession(charId, forceNew);
        if (epoch !== this._claimEpoch || !this._quickSession)
            return;

        if (!res.ok || !res.snapshot?.session_id) {
            const errText = typeof res.error === 'string'
                ? res.error
                : 'Could not connect to character session.';
            this._quickSession.errorText = errText;
            this._syncActiveSurface();
            this._teardownQuickSessionLocal();
            return;
        }

        const snap = res.snapshot;
        this._quickSession.holderId = snap.holder_id || '';
        this._quickSession.sessionId = snap.session_id;
        this._quickSession.surfaceOwner = snap.surface_owner || 'companion';
        this._quickSession.paneId = snap.pane_id || null;
        this._quickSession.thinking = Boolean(snap.is_thinking);
        this._quickSession.statusText = snap.active_status || (snap.is_thinking ? 'Thinking…' : '');
        this._quickSession.items = Array.isArray(snap.items) ? snap.items : [];
        this._quickSession.totalItems = Number(snap.total_items || this._quickSession.items.length);
        this._quickSession.errorText = res.legacy
            ? 'Restart Boxxy Agent (↻ in top bar) to enable persistent shared sessions.'
            : '';
        this._quickSession.ready = true;
        this._syncLocalThinkingHolder(
            this._quickSession.thinking ? this._quickSession.statusText : ''
        );

        this._quickSession.unsubscribe = this._agent.subscribeSessionEvents(
            snap.session_id,
            event => this._handleQuickChatEvent(snap.session_id, event)
        );

        this._syncActiveSurface();
    }

    async _parkCurrentSession(restoreRoster = true) {
        this._claimEpoch++;
        const prev = this._quickSession;
        this._quickSession = null;
        prev?.unsubscribe?.();

        if (restoreRoster)
            this._indicator?.hideQuickChat();

        if (prev?.holderId && prev.surfaceOwner === 'companion') {
            // Unused 0-turn companion claims are torn down by `ParkCompanionHolder`; prune
            // optimistically so an immediate reopen never treats the empty claim as in-use.
            if (!prev.thinking && prev.items.length === 0) {
                const nextClaims = (this._claims || []).filter(
                    c => c.holder_id !== prev.holderId
                );
                if (nextClaims.length !== (this._claims || []).length) {
                    this._claims = nextClaims;
                    this._indicator?.setCatalog(this._catalog, this._claims);
                    this._spotlight?.setCatalog(this._catalog, this._claims);
                }
            }
            if (this._agent?.isRunning)
                await this._agent.parkCompanionHolder(prev.holderId);
        }
    }

    async _exitCompanionSession(targetCharInfo = null) {
        const charInfo = targetCharInfo || this._quickSession?.charInfo || null;
        const charId = charInfo?.config?.id || this._quickSession?.characterId || '';
        if (!charId)
            return;

        const matchingClaim = (this._claims || []).find(
            c => c.character_id === charId && c.holder_kind === 'Companion'
        );
        const holderId =
            (this._quickSession?.characterId === charId && this._quickSession.surfaceOwner === 'companion'
                ? this._quickSession.holderId
                : '') ||
            matchingClaim?.holder_id ||
            '';

        if (this._quickSession?.characterId === charId) {
            const wasSpotlight = this._quickSession.surface === 'spotlight';
            this._syncLocalThinkingHolder('');
            this._teardownQuickSessionLocal();
            this._indicator?.hideQuickChat();
            if (wasSpotlight && this._spotlight?.isOpen)
                this._spotlight.close();
        }

        if (holderId && this._thinkingHolders?.[holderId]) {
            const nextThinking = {...this._thinkingHolders};
            delete nextThinking[holderId];
            this._thinkingHolders = nextThinking;
            this._spotlight?.setThinkingHolders(this._thinkingHolders);
        }

        const nextClaims = (this._claims || []).filter(
            c => !(c.character_id === charId && c.holder_kind === 'Companion')
        );
        if (nextClaims.length !== (this._claims || []).length) {
            this._claims = nextClaims;
            this._indicator?.setCatalog(this._catalog, this._claims);
            this._spotlight?.setCatalog(this._catalog, this._claims);
        }

        if (this._agent?.isRunning)
            await this._agent.closeCompanionSession(charId, holderId);
    }

    async _continueQuickChatInApp() {
        const prev = this._quickSession;
        this._teardownQuickSessionLocal();
        this._indicator?.hideQuickChat();
        if (this._spotlight?.isOpen)
            this._spotlight.close();

        if (!prev)
            return;

        if (prev.surfaceOwner === 'pane' && prev.paneId) {
            await this._focusPane(prev.paneId);
            return;
        }

        const hasOpenWindow = focusBoxxyWindow();
        if (!this._agent?.isRunning) {
            if (!hasOpenWindow)
                launchBoxxyTerminal();
            return;
        }

        await this._agent.requestContinueSession(
            prev.holderId,
            prev.sessionId,
            prev.characterId,
            GLib.get_home_dir() || ''
        );
        if (!hasOpenWindow)
            launchBoxxyTerminal();
    }

    async _sendAndContinueInApp(query) {
        const sessionId = this._quickSession?.sessionId;
        if (!sessionId || !this._agent?.isRunning)
            return;

        const trimmed = (query || '').trim();
        if (trimmed) {
            await this._agent.sendQuickQuery(
                sessionId,
                trimmed,
                GLib.get_home_dir() || ''
            );
        }
        await this._continueQuickChatInApp();
    }

    _appendTranscriptItem(item) {
        if (!this._quickSession || !item)
            return;
        this._quickSession.items.push(item);
        this._quickSession.totalItems = Math.max(
            this._quickSession.totalItems + 1,
            this._quickSession.items.length
        );
        if (this._quickSession.items.length > MAX_COMPANION_UI_ITEMS) {
            this._quickSession.items.splice(
                0,
                this._quickSession.items.length - MAX_COMPANION_UI_ITEMS
            );
        }
    }

    async _sendQuickChatQuery(query) {
        const sessionId = this._quickSession?.sessionId;
        if (!sessionId || !this._agent?.isRunning)
            return;

        const trimmed = (query || '').trim();
        if (!trimmed)
            return;

        this._quickSession.pendingLocalEcho = trimmed;
        this._quickSession.errorText = '';
        this._quickSession.thinking = true;
        this._quickSession.statusText = 'Thinking…';
        this._appendTranscriptItem({
            role: 'user',
            content: trimmed,
            attachments: [],
        });
        this._syncActiveSurface();

        const sent = await this._agent.sendQuickQuery(
            sessionId,
            trimmed,
            GLib.get_home_dir() || ''
        );
        if (!sent && this._quickSession?.sessionId === sessionId) {
            this._quickSession.pendingLocalEcho = '';
            this._quickSession.thinking = false;
            this._quickSession.errorText = 'Failed to send message to Boxxy Agent.';
            this._syncActiveSurface();
        }
    }

    async _abortQuickChatTurn() {
        const sessionId = this._quickSession?.sessionId;
        if (!sessionId || !this._agent?.isRunning)
            return;

        await this._agent.abortQuickTurn(sessionId);
    }

    _handleQuickChatEvent(sessionId, event) {
        if (!this._quickSession || this._quickSession.sessionId !== sessionId || !event)
            return;

        const isSpotlight = this._quickSession.surface === 'spotlight';

        if ('UserMessage' in event) {
            const content = (event.UserMessage?.content || '').trim();
            if (content && content === this._quickSession.pendingLocalEcho) {
                this._quickSession.pendingLocalEcho = '';
                return;
            }
            this._quickSession.pendingLocalEcho = '';
            if (content) {
                const imgs = Array.isArray(event.UserMessage?.images)
                    ? event.UserMessage.images.length
                    : 0;
                const textAtts = Array.isArray(event.UserMessage?.text_attachments)
                    ? event.UserMessage.text_attachments
                    : [];
                const attachments = [];
                if (imgs > 0)
                    attachments.push(imgs === 1 ? '1 image' : `${imgs} images`);
                for (const label of textAtts) {
                    if (label)
                        attachments.push(String(label));
                }
                this._appendTranscriptItem({
                    role: 'user',
                    content,
                    attachments,
                });
                this._syncActiveSurface();
            }
            return;
        }

        if ('AgentThinking' in event) {
            const isThinking = Boolean(event.AgentThinking?.is_thinking);
            this._quickSession.thinking = isThinking;
            this._quickSession.statusText = isThinking ? 'Thinking…' : '';
            this._syncLocalThinkingHolder(isThinking ? 'Thinking…' : '');
            this._syncActiveSurface();
            return;
        }

        if ('TurnTraceProgress' in event) {
            const status = summarizeTraceStatus(event.TurnTraceProgress);
            this._quickSession.statusText = status;
            if (this._quickSession.thinking)
                this._syncLocalThinkingHolder(status);
            if (isSpotlight)
                this._spotlight?.setStatusText(status);
            else
                this._indicator?.setQuickChatStatus(status);
            return;
        }

        if ('AssistantTextDelta' in event) {
            if (this._quickSession.thinking && this._quickSession.statusText === 'Thinking…') {
                const status = 'Replying…';
                this._quickSession.statusText = status;
                this._syncLocalThinkingHolder(status);
                if (isSpotlight)
                    this._spotlight?.setStatusText(status);
                else
                    this._indicator?.setQuickChatStatus(status);
            }
            return;
        }

        if (
            ('ProposeFileWrite' in event && !event.ProposeFileWrite?.auto_approve) ||
            'ProposeFileDelete' in event ||
            'ProposeKillProcess' in event ||
            'ProposeBackgroundCommand' in event ||
            'ProposeGetClipboard' in event ||
            'ProposeSetClipboard' in event ||
            ('ProposeTerminalCommand' in event && !event.ProposeTerminalCommand?.auto_approve)
        ) {
            const status = 'Awaiting approval in Boxxy…';
            this._quickSession.thinking = true;
            this._quickSession.statusText = status;
            this._syncLocalThinkingHolder(status);
            this._syncActiveSurface();
            return;
        }

        if ('ProposalResolved' in event) {
            const approved = Boolean(event.ProposalResolved?.approved);
            this._quickSession.thinking = approved;
            this._quickSession.statusText = approved ? 'Working…' : '';
            this._syncLocalThinkingHolder(this._quickSession.statusText);
            this._syncActiveSurface();
            return;
        }

        if (event === 'DismissDrawer' || ('DismissDrawer' in Object(event))) {
            this._quickSession.thinking = false;
            this._quickSession.statusText = '';
            this._syncLocalThinkingHolder('');
            this._syncActiveSurface();
            return;
        }

        if ('DiagnosisComplete' in event) {
            const rawDiag = event.DiagnosisComplete?.diagnosis || '';
            const {text: cleanText, imageCount} = stripMarkdownImages(rawDiag);
            const artifacts = summarizeLiveTraceArtifacts(event.DiagnosisComplete?.trace);
            if (imageCount > 0) {
                artifacts.push({
                    kind: 'image',
                    label: imageCount === 1 ? 'Generated image' : `${imageCount} generated images`,
                });
            }

            this._quickSession.thinking = false;
            this._quickSession.statusText = '';
            this._quickSession.errorText = '';
            this._syncLocalThinkingHolder('');
            if (cleanText || artifacts.length > 0) {
                this._appendTranscriptItem({
                    role: 'assistant',
                    agent_name: event.DiagnosisComplete?.agent_name || '',
                    character_id: event.DiagnosisComplete?.character_id || '',
                    content: cleanText,
                    suggested_command: null,
                    artifacts,
                });
            }
            this._syncActiveSurface();

            const anyVisible = Boolean(this._spotlight?.isOpen || this._indicator?.isMenuOpen);
            if (!anyVisible && (cleanText || artifacts.length > 0))
                this._indicator?.markUnreadReply();
            return;
        }

        if ('InjectCommand' in event) {
            const rawDiag = event.InjectCommand?.diagnosis || '';
            const cmd = (event.InjectCommand?.command || '').trim();
            const {text: cleanText} = stripMarkdownImages(rawDiag);
            const artifacts = summarizeLiveTraceArtifacts(event.InjectCommand?.trace);

            this._quickSession.thinking = false;
            this._quickSession.statusText = '';
            this._quickSession.errorText = '';
            this._syncLocalThinkingHolder('');
            this._appendTranscriptItem({
                role: 'assistant',
                agent_name: event.InjectCommand?.agent_name || '',
                character_id: event.InjectCommand?.character_id || '',
                content: cleanText,
                suggested_command: cmd || null,
                artifacts,
            });
            this._syncActiveSurface();
            return;
        }

        if ('SystemMessage' in event) {
            const text = event.SystemMessage?.text || '';
            if (isInternalSystemBanner(text))
                return;
            this._quickSession.thinking = false;
            this._quickSession.statusText = '';
            this._quickSession.errorText = text.trim();
            this._syncLocalThinkingHolder('');
            this._syncActiveSurface();
            return;
        }

        if (event === 'Evicted' || ('Evicted' in Object(event))) {
            this._teardownQuickSessionLocal();
            this._indicator?.hideQuickChat();
            if (this._spotlight?.isOpen)
                this._spotlight.close();
        }
    }

    async _focusPane(paneId) {
        const hasOpenWindow = focusBoxxyWindow();
        const ok = await this._agent?.requestFocusPane(paneId);
        if (ok && !hasOpenWindow)
            launchBoxxyTerminal();
    }

    async _spawnCharacter(charKey) {
        if (this._quickSession?.characterId === charKey) {
            await this._continueQuickChatInApp();
            return;
        }

        const hasOpenWindow = focusBoxxyWindow();
        if (!this._agent?.isRunning) {
            if (!hasOpenWindow)
                launchBoxxyTerminal();
            return;
        }

        await this._agent.requestSpawnCharacter(charKey, '');
        if (!hasOpenWindow)
            launchBoxxyTerminal();
    }

    async _restoreDetached(pid) {
        const hasOpenWindow = focusBoxxyWindow();
        const ok = await this._agent?.restoreDetachedSession(pid);
        if (ok && !hasOpenWindow)
            launchBoxxyTerminal();
    }
}
