import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    AGENT_IFACE,
    AGENT_PATH,
    DBUS_SERVICE_DEVEL,
    DBUS_SERVICE_DEVEL_INSTANCE_PREFIX,
    DBUS_SERVICE_STABLE,
    FDO_DBUS_IFACE,
    FDO_DBUS_NAME,
    FDO_DBUS_PATH,
    HOLDER_KIND_COMPANION,
    METHOD_CANCEL_PENDING_TASK,
    METHOD_CLOSE_COMPANION_SESSION,
    METHOD_GET_CONFIG_DIR,
    METHOD_GET_DAEMON_STATUS,
    METHOD_GET_DETACHED,
    METHOD_GET_PENDING_TASKS,
    METHOD_GET_PROMPT_HISTORY,
    METHOD_GET_SNAPSHOT,
    METHOD_GET_VERSION,
    METHOD_OPEN_COMPANION_SESSION,
    METHOD_PARK_COMPANION_HOLDER,
    METHOD_POST_CLAW_MESSAGE,
    METHOD_RELEASE_HOLDER,
    METHOD_REQUEST_CONTINUE_SESSION,
    METHOD_REQUEST_FOCUS,
    METHOD_REQUEST_RELOAD,
    METHOD_REQUEST_SPAWN_CHARACTER,
    METHOD_REQUEST_STOP,
    METHOD_RESTORE_DETACHED,
    METHOD_TERMINATE_DETACHED,
    METHOD_TRY_CLAIM_CHARACTER,
    PROMPT_HISTORY_LIMIT,
    SIGNAL_CLAIMS_CHANGED,
    SIGNAL_CLAW_EVENT,
    SIGNAL_DETACHED_CHANGED,
    SIGNAL_PENDING_TASKS_CHANGED,
} from './constants.js';
import {formatDevInstanceLabel} from './format.js';
import {spawnAgentSubcommand} from './launcher.js';

function isExpectedDisconnect(error) {
    if (!(error instanceof GLib.Error))
        return false;

    return (
        error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) ||
        error.matches(Gio.DBusError, Gio.DBusError.SERVICE_UNKNOWN) ||
        error.matches(Gio.DBusError, Gio.DBusError.NAME_HAS_NO_OWNER) ||
        error.matches(Gio.DBusError, Gio.DBusError.NO_REPLY)
    );
}

function isUnknownMethod(error) {
    if (error instanceof GLib.Error && error.matches(Gio.DBusError, Gio.DBusError.UNKNOWN_METHOD))
        return true;

    const msg = error?.message || '';
    return msg.includes('UnknownMethod');
}

function reportDbusError(context, error) {
    if (isExpectedDisconnect(error))
        return;

    console.error(`[boxxy] ${context}:`, error);
}

function callSessionBus(busName, objectPath, ifaceName, methodName, params, replyType, cancellable) {
    return new Promise((resolve, reject) => {
        Gio.DBus.session.call(
            busName,
            objectPath,
            ifaceName,
            methodName,
            params,
            replyType,
            Gio.DBusCallFlags.NO_AUTO_START,
            5000,
            cancellable,
            (conn, result) => {
                try {
                    resolve(conn.call_finish(result));
                } catch (e) {
                    reject(e);
                }
            }
        );
    });
}

/**
 * Reactive session-bus client for the primary `dev.boxxy.BoxxyAgent` daemon.
 * Uses `Gio.bus_watch_name` + direct async D-Bus calls and cancels all in-flight
 * calls cleanly on daemon stop or extension `disable()`.
 */
export class AgentClient {
    constructor(callbacks) {
        this._callbacks = callbacks;
        this._running = false;
        this._watchId = 0;
        this._signalIds = [];
        this._cancellable = null;
        this._lastRevision = -1;
    }

    get isRunning() {
        return this._running;
    }

    start() {
        if (this._watchId)
            return;

        this._watchId = Gio.bus_watch_name(
            Gio.BusType.SESSION,
            DBUS_SERVICE_STABLE,
            Gio.BusNameWatcherFlags.NONE,
            () => this._onNameAppeared(),
            () => this._onNameVanished()
        );
    }

    destroy() {
        if (this._watchId) {
            Gio.bus_unwatch_name(this._watchId);
            this._watchId = 0;
        }
        this._teardownSession();
        this._running = false;
    }

    _onNameAppeared() {
        this._teardownSession();
        this._running = true;
        this._lastRevision = -1;
        this._cancellable = new Gio.Cancellable();

        this._subscribeSignals();
        this._callbacks.onStateChanged(true);

        this.refreshAll();
    }

    _onNameVanished() {
        const wasRunning = this._running;
        this._teardownSession();
        this._running = false;
        this._lastRevision = -1;
        if (wasRunning || this._watchId)
            this._callbacks.onStateChanged(false);
    }

    _teardownSession() {
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        for (const id of this._signalIds)
            Gio.DBus.session.signal_unsubscribe(id);
        this._signalIds = [];
    }

    _subscribeSignals() {
        const subscribe = (signalName, handler) => {
            const id = Gio.DBus.session.signal_subscribe(
                DBUS_SERVICE_STABLE,
                AGENT_IFACE,
                signalName,
                AGENT_PATH,
                null,
                Gio.DBusSignalFlags.NONE,
                (_conn, _sender, _path, _iface, _signal, params) => {
                    try {
                        const [json] = params.deepUnpack();
                        handler(json);
                    } catch (e) {
                        reportDbusError(`signal ${signalName}`, e);
                    }
                }
            );
            this._signalIds.push(id);
        };

        subscribe(SIGNAL_CLAIMS_CHANGED, json => {
            if (!json)
                return;
            this._handleSnapshot(JSON.parse(json));
        });

        subscribe(SIGNAL_DETACHED_CHANGED, json => {
            const list = JSON.parse(json || '[]');
            this._callbacks.onDetachedChanged(Array.isArray(list) ? list : []);
        });

        subscribe(SIGNAL_PENDING_TASKS_CHANGED, json => {
            const list = JSON.parse(json || '[]');
            this._callbacks.onTasksChanged(Array.isArray(list) ? list : []);
        });
    }

    _handleSnapshot(snapshot) {
        if (!snapshot || typeof snapshot !== 'object')
            return;
        const rev = typeof snapshot.revision === 'number' ? snapshot.revision : -1;
        if (rev >= 0 && rev < this._lastRevision)
            return;
        if (rev >= 0)
            this._lastRevision = rev;

        this._callbacks.onCatalogChanged(
            Array.isArray(snapshot.catalog) ? snapshot.catalog : [],
            Array.isArray(snapshot.claims) ? snapshot.claims : [],
            rev
        );
    }

    /**
     * Subscribes to `ClawEvent(session_id, event_json)` with broker-level `arg0` filtering
     * so GNOME Shell wakes only for events emitted by `sessionId`.
     */
    subscribeSessionEvents(sessionId, onEvent) {
        if (!sessionId)
            return () => {};

        let subId = Gio.DBus.session.signal_subscribe(
            DBUS_SERVICE_STABLE,
            AGENT_IFACE,
            SIGNAL_CLAW_EVENT,
            AGENT_PATH,
            String(sessionId),
            Gio.DBusSignalFlags.NONE,
            (_conn, _sender, _path, _iface, _signal, params) => {
                try {
                    const [sid, eventJson] = params.deepUnpack();
                    if (sid !== sessionId || !eventJson)
                        return;
                    onEvent(JSON.parse(eventJson));
                } catch (e) {
                    reportDbusError('signal ClawEvent', e);
                }
            }
        );
        this._signalIds.push(subId);

        return () => {
            if (!subId)
                return;
            const idx = this._signalIds.indexOf(subId);
            if (idx !== -1)
                this._signalIds.splice(idx, 1);
            Gio.DBus.session.signal_unsubscribe(subId);
            subId = 0;
        };
    }

    async _call(methodName, params = null, replyType = null) {
        if (!this._running || !this._cancellable)
            return null;
        return callSessionBus(
            DBUS_SERVICE_STABLE,
            AGENT_PATH,
            AGENT_IFACE,
            methodName,
            params,
            replyType,
            this._cancellable
        );
    }

    refreshAll() {
        if (!this._running)
            return;
        void this.fetchStatus();
        void this.fetchRegistry();
        void this.fetchDetachedSessions();
        void this.fetchPendingTasks();
    }

    refreshVolatile() {
        if (!this._running)
            return;
        void this.fetchStatus();
        void this.fetchDetachedSessions();
        void this.fetchPendingTasks();
    }

    async fetchStatus() {
        try {
            const reply = await this._call(
                METHOD_GET_DAEMON_STATUS,
                null,
                new GLib.VariantType('(s)')
            );
            if (!reply)
                return;
            const [json] = reply.deepUnpack();
            const parsed = JSON.parse(json || '{}');
            this._callbacks.onStatusMetadata(parsed);
            return;
        } catch (e) {
            if (isExpectedDisconnect(e))
                return;
            if (!isUnknownMethod(e)) {
                console.debug('[boxxy] GetDaemonStatus failed:', e.message);
                return;
            }
        }

        // Fallback for older boxxy-agent binaries prior to GetDaemonStatus
        try {
            const [verReply, cfgReply] = await Promise.all([
                this._call(METHOD_GET_VERSION, null, new GLib.VariantType('(s)')),
                this._call(METHOD_GET_CONFIG_DIR, null, new GLib.VariantType('(s)')),
            ]);
            if (!verReply)
                return;
            const [rawVersion] = verReply.deepUnpack();
            const [configDir] = cfgReply ? cfgReply.deepUnpack() : [''];
            const isStale = rawVersion.endsWith('-stale');
            const version = isStale ? rawVersion.slice(0, -'-stale'.length) : rawVersion;
            this._callbacks.onStatusMetadata({
                version,
                is_stale_binary: isStale,
                config_dir: configDir,
            });
        } catch (e) {
            if (!isExpectedDisconnect(e))
                console.debug('[boxxy] fallback version fetch failed:', e.message);
        }
    }

    async fetchRegistry() {
        try {
            const reply = await this._call(
                METHOD_GET_SNAPSHOT,
                null,
                new GLib.VariantType('(s)')
            );
            if (!reply)
                return;
            const [json] = reply.deepUnpack();
            this._handleSnapshot(JSON.parse(json || '{}'));
        } catch (e) {
            reportDbusError('GetRegistrySnapshot failed', e);
        }
    }

    async fetchDetachedSessions() {
        try {
            const reply = await this._call(
                METHOD_GET_DETACHED,
                null,
                new GLib.VariantType('(s)')
            );
            if (!reply)
                return;
            const [json] = reply.deepUnpack();
            const list = JSON.parse(json || '[]');
            this._callbacks.onDetachedChanged(Array.isArray(list) ? list : []);
        } catch (e) {
            reportDbusError('GetDetachedSessions failed', e);
        }
    }

    async fetchPendingTasks() {
        try {
            const reply = await this._call(
                METHOD_GET_PENDING_TASKS,
                null,
                new GLib.VariantType('(s)')
            );
            if (!reply)
                return;
            const [json] = reply.deepUnpack();
            const list = JSON.parse(json || '[]');
            this._callbacks.onTasksChanged(Array.isArray(list) ? list : []);
        } catch (e) {
            reportDbusError('GetPendingTasks failed', e);
        }
    }

    async requestFocusPane(paneId) {
        try {
            await this._call(
                METHOD_REQUEST_FOCUS,
                new GLib.Variant('(s)', [String(paneId)])
            );
            void this.fetchDetachedSessions();
            return true;
        } catch (e) {
            reportDbusError('RequestFocusPane failed', e);
            return false;
        }
    }

    async requestSpawnCharacter(character, cwd = '') {
        try {
            await this._call(
                METHOD_REQUEST_SPAWN_CHARACTER,
                new GLib.Variant('(ss)', [String(character), String(cwd || '')])
            );
            return true;
        } catch (e) {
            if (isUnknownMethod(e)) {
                console.debug('[boxxy] RequestSpawnCharacter not supported by running daemon');
                return false;
            }
            reportDbusError('RequestSpawnCharacter failed', e);
            return false;
        }
    }

    async getPromptHistory(limit = PROMPT_HISTORY_LIMIT) {
        if (!this._running || !this._cancellable)
            return null;

        try {
            const reply = await this._call(
                METHOD_GET_PROMPT_HISTORY,
                new GLib.Variant('(u)', [Math.max(1, Math.min(100, Number(limit) || PROMPT_HISTORY_LIMIT))]),
                '(s)'
            );
            const [json] = reply.deepUnpack();
            const parsed = JSON.parse(json || '[]');
            return Array.isArray(parsed)
                ? parsed.filter(item => typeof item === 'string' && item.trim())
                : [];
        } catch (_e) {
            return null;
        }
    }

    async openCompanionSession(characterId, forceNew = false) {
        try {
            const reply = await this._call(
                METHOD_OPEN_COMPANION_SESSION,
                new GLib.Variant('(sb)', [String(characterId), Boolean(forceNew)]),
                new GLib.VariantType('(s)')
            );
            if (!reply)
                return {ok: false, error: 'Agent disconnected'};

            const [json] = reply.deepUnpack();
            const parsed = JSON.parse(json || '{}');
            if (parsed?.Ok)
                return {ok: true, snapshot: parsed.Ok};
            if (typeof parsed?.Err === 'string' && parsed.Err)
                return {ok: false, error: parsed.Err};
            return {ok: false, error: 'Could not open character session.'};
        } catch (e) {
            if (isUnknownMethod(e)) {
                // Graceful fallback if the running boxxy-agent binary has not been restarted yet
                const holderId = `companion:${GLib.uuid_string_random()}`;
                const claimRes = await this.tryClaimCompanion(holderId, characterId);
                if (!claimRes.ok || !claimRes.session?.session_id)
                    return claimRes;
                const sessionId = claimRes.session.session_id;
                await this.postClawMessage(sessionId, 'Initialize');
                return {
                    ok: true,
                    legacy: true,
                    snapshot: {
                        holder_id: holderId,
                        session_id: sessionId,
                        character_id: String(characterId),
                        surface_owner: 'companion',
                        pane_id: null,
                        is_thinking: false,
                        active_status: null,
                        total_items: 0,
                        items: [],
                    },
                };
            }
            reportDbusError('OpenCompanionSession failed', e);
            return {ok: false, error: e?.message || 'D-Bus error'};
        }
    }

    async parkCompanionHolder(holderId) {
        if (!holderId)
            return;
        try {
            await this._call(
                METHOD_PARK_COMPANION_HOLDER,
                new GLib.Variant('(s)', [String(holderId)])
            );
        } catch (e) {
            if (isUnknownMethod(e)) {
                await this.releaseHolder(holderId);
                return;
            }
            reportDbusError('ParkCompanionHolder failed', e);
        }
    }

    async closeCompanionSession(target, fallbackHolderId = '') {
        const key = String(target || fallbackHolderId || '').trim();
        if (!key)
            return false;
        try {
            const reply = await this._call(
                METHOD_CLOSE_COMPANION_SESSION,
                new GLib.Variant('(s)', [key]),
                new GLib.VariantType('(b)')
            );
            if (!reply)
                return false;
            const [closed] = reply.deepUnpack();
            return Boolean(closed);
        } catch (e) {
            if (isUnknownMethod(e)) {
                const holder = String(fallbackHolderId || target || '').trim();
                if (holder)
                    await this.releaseHolder(holder);
                return Boolean(holder);
            }
            reportDbusError('CloseCompanionSession failed', e);
            return false;
        }
    }

    parkCompanionHolderBestEffort(holderId) {
        if (!holderId || !this._running)
            return;
        Gio.DBus.session.call(
            DBUS_SERVICE_STABLE,
            AGENT_PATH,
            AGENT_IFACE,
            METHOD_PARK_COMPANION_HOLDER,
            new GLib.Variant('(s)', [String(holderId)]),
            null,
            Gio.DBusCallFlags.NO_AUTO_START,
            2000,
            null,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (_e) {
                    // Best-effort park during synchronous extension teardown
                }
            }
        );
    }

    async tryClaimCompanion(holderId, characterId) {
        try {
            const reply = await this._call(
                METHOD_TRY_CLAIM_CHARACTER,
                new GLib.Variant('(sys)', [
                    String(holderId),
                    HOLDER_KIND_COMPANION,
                    String(characterId),
                ]),
                new GLib.VariantType('(s)')
            );
            if (!reply)
                return {ok: false, error: 'Agent disconnected'};
            const [json] = reply.deepUnpack();
            const parsed = JSON.parse(json || '{}');
            if (parsed?.Ok)
                return {ok: true, session: parsed.Ok};
            if (parsed?.Err && typeof parsed.Err === 'object') {
                if ('UnknownCharacter' in parsed.Err) {
                    return {
                        ok: false,
                        error: 'Running Boxxy Agent is outdated — rebuild/install Boxxy and click Restart (↻) above.',
                    };
                }
                if ('AlreadyTaken' in parsed.Err) {
                    const holder = parsed.Err.AlreadyTaken?.holder_display_name || 'another pane';
                    return {ok: false, error: `Already active in ${holder}.`};
                }
            }
            return {ok: false, error: 'Could not claim character.'};
        } catch (e) {
            reportDbusError('TryClaimCharacter failed', e);
            return {ok: false, error: e?.message || 'D-Bus error'};
        }
    }

    async releaseHolder(holderId) {
        if (!holderId)
            return;
        try {
            await this._call(
                METHOD_RELEASE_HOLDER,
                new GLib.Variant('(s)', [String(holderId)])
            );
        } catch (e) {
            reportDbusError('ReleaseHolder failed', e);
        }
    }

    releaseHolderBestEffort(holderId) {
        if (!holderId || !this._running)
            return;
        Gio.DBus.session.call(
            DBUS_SERVICE_STABLE,
            AGENT_PATH,
            AGENT_IFACE,
            METHOD_RELEASE_HOLDER,
            new GLib.Variant('(s)', [String(holderId)]),
            null,
            Gio.DBusCallFlags.NO_AUTO_START,
            2000,
            null,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (_e) {
                    // Best-effort release during synchronous extension teardown
                }
            }
        );
    }

    async postClawMessage(sessionId, messagePayload) {
        if (!sessionId)
            return false;
        try {
            await this._call(
                METHOD_POST_CLAW_MESSAGE,
                new GLib.Variant('(ss)', [
                    String(sessionId),
                    JSON.stringify(messagePayload),
                ])
            );
            return true;
        } catch (e) {
            reportDbusError('PostClawMessage failed', e);
            return false;
        }
    }

    async sendQuickQuery(sessionId, query, cwd = '') {
        const resolvedCwd = cwd || GLib.get_home_dir() || '';
        return this.postClawMessage(sessionId, {
            ClawQuery: {
                query: String(query),
                snapshot: '',
                cwd: resolvedCwd,
                image_attachments: [],
                from_companion: true,
            },
        });
    }

    async abortQuickTurn(sessionId) {
        return this.postClawMessage(sessionId, 'Abort');
    }

    async requestContinueSession(holderId, sessionId, characterId, cwd = '') {
        const resolvedCwd = cwd || GLib.get_home_dir() || '';
        try {
            await this._call(
                METHOD_REQUEST_CONTINUE_SESSION,
                new GLib.Variant('(ssss)', [
                    String(holderId || ''),
                    String(sessionId || ''),
                    String(characterId || ''),
                    String(resolvedCwd),
                ])
            );
            return true;
        } catch (e) {
            if (isUnknownMethod(e)) {
                await this.releaseHolder(holderId);
                return this.requestSpawnCharacter(characterId, resolvedCwd);
            }
            reportDbusError('RequestContinueSession failed', e);
            return false;
        }
    }

    async restoreDetachedSession(pid) {
        try {
            await this._call(
                METHOD_RESTORE_DETACHED,
                new GLib.Variant('(u)', [Number(pid) >>> 0])
            );
            void this.fetchDetachedSessions();
            return true;
        } catch (e) {
            reportDbusError('RequestRestoreDetached failed', e);
            return false;
        }
    }

    async terminateDetachedSession(pid) {
        try {
            await this._call(
                METHOD_TERMINATE_DETACHED,
                new GLib.Variant('(u)', [Number(pid) >>> 0])
            );
            void this.fetchDetachedSessions();
            void this.fetchPendingTasks();
        } catch (e) {
            reportDbusError('TerminateDetachedSession failed', e);
        }
    }

    async cancelPendingTask(paneId, taskId) {
        try {
            await this._call(
                METHOD_CANCEL_PENDING_TASK,
                new GLib.Variant('(ss)', [String(paneId), String(taskId)])
            );
            void this.fetchPendingTasks();
            void this.fetchDetachedSessions();
        } catch (e) {
            reportDbusError('CancelPendingTask failed', e);
        }
    }

    async requestReload() {
        try {
            await this._call(METHOD_REQUEST_RELOAD);
        } catch (e) {
            if (isUnknownMethod(e)) {
                spawnAgentSubcommand('restart');
                return;
            }
            reportDbusError('RequestReload failed', e);
        }
    }

    async requestStop() {
        try {
            await this._call(METHOD_REQUEST_STOP);
        } catch (e) {
            if (isUnknownMethod(e)) {
                spawnAgentSubcommand('stop');
                return;
            }
            reportDbusError('RequestStop failed', e);
        }
    }
}

function isDevAgentBusName(name) {
    return (
        name === DBUS_SERVICE_DEVEL ||
        name.startsWith(DBUS_SERVICE_DEVEL_INSTANCE_PREFIX)
    );
}

/**
 * Zero-polling watcher for isolated development daemons (`dev.boxxy.BoxxyAgent.Devel`
 * and `dev.boxxy.BoxxyAgent.Devel.i_<slug>`). Uses D-Bus `arg0namespace` matching
 * so GNOME Shell is only notified when a Boxxy dev daemon starts or exits.
 */
export class DevAgentWatcher {
    constructor(onChanged) {
        this._onChanged = onChanged;
        this._instances = new Map();
        this._signalId = 0;
        this._cancellable = null;
    }

    get instances() {
        return Array.from(this._instances.values());
    }

    start() {
        if (this._signalId)
            return;

        this._cancellable = new Gio.Cancellable();
        this._signalId = Gio.DBus.session.signal_subscribe(
            FDO_DBUS_NAME,
            FDO_DBUS_IFACE,
            'NameOwnerChanged',
            FDO_DBUS_PATH,
            DBUS_SERVICE_DEVEL,
            Gio.DBusSignalFlags.MATCH_ARG0_NAMESPACE,
            (_conn, _sender, _path, _iface, _signal, params) => {
                const [name, _oldOwner, newOwner] = params.deepUnpack();
                if (!isDevAgentBusName(name))
                    return;
                if (newOwner)
                    this._addInstance(name);
                else
                    this._removeInstance(name);
            }
        );

        void this._seedExistingInstances();
    }

    destroy() {
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        if (this._signalId) {
            Gio.DBus.session.signal_unsubscribe(this._signalId);
            this._signalId = 0;
        }
        this._instances.clear();
    }

    async _seedExistingInstances() {
        try {
            const reply = await callSessionBus(
                FDO_DBUS_NAME,
                FDO_DBUS_PATH,
                FDO_DBUS_IFACE,
                'ListNames',
                null,
                new GLib.VariantType('(as)'),
                this._cancellable
            );
            if (!reply)
                return;
            const [names] = reply.deepUnpack();
            let changed = false;
            for (const name of names) {
                if (isDevAgentBusName(name) && !this._instances.has(name)) {
                    this._instances.set(name, {
                        busName: name,
                        label: formatDevInstanceLabel(name),
                        version: '',
                    });
                    changed = true;
                    void this._fetchInstanceVersion(name);
                }
            }
            if (changed)
                this._emitChanged();
        } catch (e) {
            if (!isExpectedDisconnect(e))
                console.debug('[boxxy] DevAgentWatcher ListNames failed:', e.message);
        }
    }

    _addInstance(busName) {
        this._instances.set(busName, {
            busName,
            label: formatDevInstanceLabel(busName),
            version: '',
        });
        this._emitChanged();
        void this._fetchInstanceVersion(busName);
    }

    _removeInstance(busName) {
        if (this._instances.delete(busName))
            this._emitChanged();
    }

    async _fetchInstanceVersion(busName) {
        try {
            const reply = await callSessionBus(
                busName,
                AGENT_PATH,
                AGENT_IFACE,
                METHOD_GET_VERSION,
                null,
                new GLib.VariantType('(s)'),
                this._cancellable
            );
            if (!reply)
                return;
            const [version] = reply.deepUnpack();
            const entry = this._instances.get(busName);
            if (entry && entry.version !== version) {
                entry.version = version;
                this._emitChanged();
            }
        } catch (e) {
            if (!isExpectedDisconnect(e))
                console.debug(`[boxxy] dev-agent GetVersion(${busName}) failed:`, e.message);
        }
    }

    _emitChanged() {
        const sorted = Array.from(this._instances.values()).sort((a, b) =>
            a.busName.localeCompare(b.busName)
        );
        this._onChanged(sorted);
    }

    async stopInstance(busName) {
        try {
            await callSessionBus(
                busName,
                AGENT_PATH,
                AGENT_IFACE,
                METHOD_REQUEST_STOP,
                null,
                null,
                this._cancellable
            );
        } catch (e) {
            reportDbusError(`RequestStop(${busName}) failed`, e);
        }
    }

    async reloadInstance(busName) {
        try {
            await callSessionBus(
                busName,
                AGENT_PATH,
                AGENT_IFACE,
                METHOD_REQUEST_RELOAD,
                null,
                null,
                this._cancellable
            );
        } catch (e) {
            reportDbusError(`RequestReload(${busName}) failed`, e);
        }
    }
}
