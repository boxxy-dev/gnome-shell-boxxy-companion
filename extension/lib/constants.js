export const DBUS_SERVICE_STABLE = 'dev.boxxy.BoxxyAgent';
export const DBUS_SERVICE_DEVEL = 'dev.boxxy.BoxxyAgent.Devel';
export const DBUS_SERVICE_DEVEL_INSTANCE_PREFIX = 'dev.boxxy.BoxxyAgent.Devel.i_';

export const AGENT_IFACE = 'dev.boxxy.BoxxyTerminal.Agent';
export const AGENT_PATH = '/dev/boxxy/Agent';

export const FDO_DBUS_NAME = 'org.freedesktop.DBus';
export const FDO_DBUS_PATH = '/org/freedesktop/DBus';
export const FDO_DBUS_IFACE = 'org.freedesktop.DBus';

export const AGENT_BINARY = 'boxxy-agent';
export const TERMINAL_BINARY = 'boxxy-terminal';

// D-Bus methods (zbus converts Rust snake_case to PascalCase on the wire)
export const METHOD_GET_VERSION = 'GetVersion';
export const METHOD_GET_CONFIG_DIR = 'GetConfigDir';
export const METHOD_GET_DAEMON_STATUS = 'GetDaemonStatus';
export const METHOD_REQUEST_RELOAD = 'RequestReload';
export const METHOD_REQUEST_STOP = 'RequestStop';
export const METHOD_GET_SNAPSHOT = 'GetRegistrySnapshot';
export const METHOD_GET_PROMPT_HISTORY = 'GetPromptHistory';
export const METHOD_TRY_CLAIM_CHARACTER = 'TryClaimCharacter';
export const METHOD_OPEN_COMPANION_SESSION = 'OpenCompanionSession';
export const METHOD_PARK_COMPANION_HOLDER = 'ParkCompanionHolder';
export const METHOD_CLOSE_COMPANION_SESSION = 'CloseCompanionSession';
export const METHOD_RELEASE_HOLDER = 'ReleaseHolder';
export const METHOD_POST_CLAW_MESSAGE = 'PostClawMessage';
export const METHOD_REQUEST_FOCUS = 'RequestFocusPane';
export const METHOD_REQUEST_SPAWN_CHARACTER = 'RequestSpawnCharacter';
export const METHOD_REQUEST_CONTINUE_SESSION = 'RequestContinueSession';
export const METHOD_GET_DETACHED = 'GetDetachedSessions';
export const METHOD_RESTORE_DETACHED = 'RequestRestoreDetached';
export const METHOD_TERMINATE_DETACHED = 'TerminateDetachedSession';
export const METHOD_GET_PENDING_TASKS = 'GetPendingTasks';
export const METHOD_CANCEL_PENDING_TASK = 'CancelPendingTask';

// D-Bus signals
export const SIGNAL_CLAW_EVENT = 'ClawEvent';
export const SIGNAL_CLAIMS_CHANGED = 'ClaimsChanged';
export const SIGNAL_DETACHED_CHANGED = 'DetachedSessionsChanged';
export const SIGNAL_PENDING_TASKS_CHANGED = 'PendingTasksChanged';

// Protocol constants
export const HOLDER_KIND_COMPANION = 1;
export const SHORTCUT_SPOTLIGHT_KEY = 'shortcut-spotlight';
export const SHORTCUT_ACTION_SPOTLIGHT = 'spotlight';
export const SHORTCUT_ACTION_OPEN_TERMINAL = 'open-terminal';
export const AUTO_EXPAND_CHARS_KEY = 'auto-expand-characters';
export const LAST_SPOTLIGHT_CHAR_KEY = 'last-spotlight-character';
export const DEFAULT_SPOTLIGHT_CHAR_KEY = 'default-spotlight-character';
export const SPOTLIGHT_DIM_BG_KEY = 'spotlight-dim-background';
export const ALWAYS_NEW_CHAT_KEY = 'always-new-conversation';

// UI sizing
export const SPOTLIGHT_AVATAR_SIZE = 46;
export const AVATAR_SIZE = 36;
export const ROW_AVATAR_SIZE = 32;
export const SHORTCUT_SLOTS = 10;
export const AUTO_EXPAND_MAX_CHARS = 5;
export const MAX_COMPANION_UI_ITEMS = 12;
export const PROMPT_HISTORY_LIMIT = 50;
export const MAX_INLINE_CODE_LINES = 16;
export const PREVIEW_CODE_LINES = 8;
export const DEFAULT_ACCENT_HEX = '#a855f7';
