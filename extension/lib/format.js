import GLib from 'gi://GLib';
import {
    DBUS_SERVICE_DEVEL_INSTANCE_PREFIX,
    DEFAULT_ACCENT_HEX,
    MAX_INLINE_CODE_LINES,
    PREVIEW_CODE_LINES,
} from './constants.js';

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;

export function sanitizeHexColor(raw, fallback = DEFAULT_ACCENT_HEX) {
    if (typeof raw !== 'string')
        return fallback;
    const trimmed = raw.trim();
    return HEX_COLOR_RE.test(trimmed) ? trimmed.slice(0, 7) : fallback;
}

export function hexToRgba(rawHex, alpha = 0.2) {
    const hex = sanitizeHexColor(rawHex);
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    const a = Math.max(0, Math.min(1, Number(alpha)));
    return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export function formatShortCwd(cwd) {
    if (!cwd)
        return '~';
    const homeDir = GLib.get_home_dir();
    if (homeDir && (cwd === homeDir || cwd.startsWith(`${homeDir}/`)))
        return `~${cwd.slice(homeDir.length)}`;
    return cwd;
}

export function formatIdleDuration(rawSecs) {
    const secs = Math.max(0, Number(rawSecs || 0));
    if (secs < 60)
        return `${secs}s idle`;
    if (secs < 3600)
        return `${Math.floor(secs / 60)}m idle`;
    return `${Math.floor(secs / 3600)}h idle`;
}

export function formatTaskCountdown(dueAtUnix, fallbackRemainingSecs) {
    const nowSec = Math.floor(GLib.get_real_time() / 1_000_000);
    const rem = dueAtUnix > 0
        ? Math.max(0, dueAtUnix - nowSec)
        : Math.max(0, Number(fallbackRemainingSecs || 0));

    if (rem <= 0)
        return 'due now';
    if (rem < 60)
        return `in ${rem}s`;
    if (rem < 3600) {
        const m = Math.floor(rem / 60);
        const s = rem % 60;
        return s > 0 ? `in ${m}m ${s}s` : `in ${m}m`;
    }
    const h = Math.floor(rem / 3600);
    const m = Math.floor((rem % 3600) / 60);
    return m > 0 ? `in ${h}h ${m}m` : `in ${h}h`;
}

export function formatTaskTypeLabel(taskType) {
    if (taskType === 'Command')
        return 'Command';
    if (taskType === 'Query')
        return 'Query';
    return 'Reminder';
}

export function formatCharacterName(raw) {
    if (!raw || typeof raw !== 'string')
        return '';
    return raw
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map(w => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ');
}

export function prettifyCharacterSlug(raw) {
    if (!raw || typeof raw !== 'string')
        return '';
    return raw
        .trim()
        .split(/[\s_-]+/)
        .filter(Boolean)
        .map(w => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ');
}

export function formatCharacterDuty(raw) {
    if (!raw || typeof raw !== 'string')
        return '';
    const firstLine = raw
        .split(/\r?\n/)
        .map(line => line.trim())
        .find(Boolean);
    return firstLine || '';
}

export function formatDetachedProcessName(session) {
    const raw = (session?.foreground_process || '').trim();
    if (!raw) {
        const charName = formatCharacterName(session?.character_name);
        return charName ? `${charName} (AI Agent)` : 'Background Process';
    }
    const colonIdx = raw.indexOf(':');
    if (colonIdx > 0) {
        const prefix = raw.slice(0, colonIdx).trim();
        let rest = raw.slice(colonIdx + 1).trim();
        rest = rest.replace(/^"(.+)"(\s*\(\+\d+\s+more\))?$/, '$1$2');
        return `${formatCharacterName(prefix)}: ${rest}`;
    }
    if (session?.character_name && raw.toLowerCase().startsWith(session.character_name.toLowerCase())) {
        const charName = formatCharacterName(session.character_name);
        return charName + raw.slice(session.character_name.length);
    }
    return raw;
}

export function formatDevInstanceLabel(busName) {
    if (busName.startsWith(DBUS_SERVICE_DEVEL_INSTANCE_PREFIX)) {
        const slug = busName.slice(DBUS_SERVICE_DEVEL_INSTANCE_PREFIX.length);
        return slug ? `Dev Agent (${slug})` : 'Dev Agent';
    }
    return 'Dev Agent';
}

export function isCharacterActive(charInfo) {
    return Boolean(
        charInfo &&
        typeof charInfo.status === 'object' &&
        charInfo.status !== null &&
        'Active' in charInfo.status
    );
}

export function getActivePaneId(charInfo) {
    return isCharacterActive(charInfo) ? charInfo.status.Active.pane_id : null;
}

export function pickCharacterGreeting(charInfo, seed = '') {
    const greetings = Array.isArray(charInfo?.config?.greetings)
        ? charInfo.config.greetings.map(g => (typeof g === 'string' ? g.trim() : '')).filter(Boolean)
        : [];
    if (greetings.length === 0)
        return '';

    const key = `${seed}::${charInfo?.config?.id || charInfo?.config?.name || ''}`;
    let hash = 2166136261;
    for (let i = 0; i < key.length; i++) {
        hash ^= key.charCodeAt(i);
        hash = Math.imul(hash, 16777619) >>> 0;
    }
    return greetings[hash % greetings.length];
}

function formatInlineMarkdownToPango(line) {
    const parts = line.split(/(`[^`]+`)/g);
    return parts.map(part => {
        if (part.length >= 2 && part.startsWith('`') && part.endsWith('`')) {
            const code = GLib.markup_escape_text(part.slice(1, -1), -1);
            return `<span background="#14141a" foreground="#e9d5ff"><tt> ${code} </tt></span>`;
        }

        let escaped = GLib.markup_escape_text(part, -1);
        escaped = escaped.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
        escaped = escaped.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1<i>$2</i>');
        return escaped;
    }).join('');
}

/**
 * Safely converts common LLM Markdown into Pango markup for `St.Label`.
 * Escapes all raw XML entities via `GLib.markup_escape_text` before applying
 * balanced Pango tags (`<b>`, `<i>`, `<tt>`, `<span>`).
 */
export function markdownToPango(raw) {
    if (!raw || typeof raw !== 'string')
        return '';

    const normalized = raw.replace(/\r\n/g, '\n').trim();
    if (!normalized)
        return '';

    const segments = normalized.split(/(```[\s\S]*?```)/g);
    const out = [];

    for (const seg of segments) {
        if (!seg)
            continue;

        if (seg.startsWith('```') && seg.endsWith('```') && seg.length >= 6) {
            let inner = seg.slice(3, -3);
            let langLabel = '';
            const firstNewline = inner.indexOf('\n');
            if (firstNewline !== -1) {
                const maybeLang = inner.slice(0, firstNewline).trim();
                if (/^[a-zA-Z0-9_+-]*$/.test(maybeLang)) {
                    langLabel = maybeLang;
                    inner = inner.slice(firstNewline + 1);
                }
            }
            const trimmedCode = inner.replace(/\n+$/, '');
            if (trimmedCode) {
                const escapedCode = GLib.markup_escape_text(trimmedCode, -1);
                const header = langLabel
                    ? `<span size="small" foreground="#9a9996"><b>${GLib.markup_escape_text(langLabel, -1)}</b></span>\n`
                    : '';
                out.push(
                    `${header}<span background="#111116" foreground="#f6f5f4"><tt>${escapedCode}</tt></span>`
                );
            }
            continue;
        }

        const proseLines = seg.split('\n').map(line => {
            const headingMatch = line.match(/^\s*#{1,6}\s+(.+)$/);
            if (headingMatch)
                return `<b>${formatInlineMarkdownToPango(headingMatch[1].trim())}</b>`;

            const bulletMatch = line.match(/^(\s*)[-*]\s+(.+)$/);
            if (bulletMatch)
                return `${bulletMatch[1]}• ${formatInlineMarkdownToPango(bulletMatch[2])}`;

            return formatInlineMarkdownToPango(line);
        });

        out.push(proseLines.join('\n'));
    }

    return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function formatAcceleratorHint(accel) {
    if (!accel || typeof accel !== 'string')
        return '';
    const raw = accel.trim();
    if (!raw)
        return '';

    const mods = [];
    let rest = raw.replace(/<([^>]+)>/g, (_m, mod) => {
        const lower = mod.toLowerCase();
        if (lower === 'super' || lower === 'meta')
            mods.push('Super');
        else if (lower === 'primary' || lower === 'control' || lower === 'ctrl')
            mods.push('Ctrl');
        else if (lower === 'alt' || lower === 'mod1')
            mods.push('Alt');
        else if (lower === 'shift')
            mods.push('Shift');
        else
            mods.push(mod.charAt(0).toUpperCase() + mod.slice(1));
        return '';
    });

    rest = rest.trim();
    if (rest) {
        const keyMap = {
            space: 'Space',
            return: 'Enter',
            kp_enter: 'Enter',
            escape: 'Esc',
            tab: 'Tab',
            grave: '`',
            slash: '/',
            period: '.',
            comma: ',',
            minus: '-',
            equal: '=',
        };
        const mapped = keyMap[rest.toLowerCase()];
        mods.push(
            mapped ||
            (rest.length === 1 ? rest.toUpperCase() : rest.charAt(0).toUpperCase() + rest.slice(1))
        );
    }

    return mods.join('+');
}

export function isInternalSystemBanner(rawText) {
    if (!rawText || typeof rawText !== 'string')
        return true;
    const t = rawText.trim();
    return (
        !t ||
        t.startsWith('Claw:') ||
        t.startsWith('🎭') ||
        t.startsWith('🕵️') ||
        t.startsWith('Character Switch:')
    );
}

export function stripMarkdownImages(raw) {
    if (!raw || typeof raw !== 'string')
        return {text: '', imageCount: 0};
    if (!raw.includes('!['))
        return {text: raw.trim(), imageCount: 0};

    let count = 0;
    const cleaned = raw.replace(/!\[[^\]]*\]\([^)]+\)/g, () => {
        count++;
        return '';
    });
    return {
        text: cleaned.replace(/\n{3,}/g, '\n\n').trim(),
        imageCount: count,
    };
}

function formatProseSegmentToPango(rawProse) {
    const trimmed = rawProse.replace(/\r\n/g, '\n').trim();
    if (!trimmed)
        return '';

    const lines = trimmed.split('\n').map(line => {
        const headingMatch = line.match(/^\s*#{1,6}\s+(.+)$/);
        if (headingMatch)
            return `<b>${formatInlineMarkdownToPango(headingMatch[1].trim())}</b>`;

        const bulletMatch = line.match(/^(\s*)[-*]\s+(.+)$/);
        if (bulletMatch)
            return `${bulletMatch[1]}• ${formatInlineMarkdownToPango(bulletMatch[2])}`;

        return formatInlineMarkdownToPango(line);
    });

    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Splits an assistant Markdown reply into structured prose and fenced code-card blocks
 * so `ChatTranscriptView` can render dedicated `.boxxy-code-card` containers and fold
 * long code blocks cleanly instead of overflowing GNOME Shell overlays.
 */
export function parseAssistantBlocks(raw) {
    if (!raw || typeof raw !== 'string')
        return [];

    const normalized = raw.replace(/\r\n/g, '\n').trim();
    if (!normalized)
        return [];

    const segments = normalized.split(/(```[\s\S]*?```)/g);
    const blocks = [];

    for (const seg of segments) {
        if (!seg)
            continue;

        if (seg.startsWith('```') && seg.endsWith('```') && seg.length >= 6) {
            let inner = seg.slice(3, -3);
            let lang = '';
            const firstNewline = inner.indexOf('\n');
            if (firstNewline !== -1) {
                const maybeLang = inner.slice(0, firstNewline).trim();
                if (/^[a-zA-Z0-9_+-]*$/.test(maybeLang)) {
                    lang = maybeLang;
                    inner = inner.slice(firstNewline + 1);
                }
            }
            const code = inner.replace(/\n+$/, '');
            if (code) {
                const lines = code.split('\n');
                const lineCount = lines.length;
                const truncated = lineCount > MAX_INLINE_CODE_LINES;
                const preview = truncated
                    ? lines.slice(0, PREVIEW_CODE_LINES).join('\n')
                    : code;
                blocks.push({
                    type: 'code',
                    lang: lang || 'code',
                    code,
                    preview,
                    lineCount,
                    truncated,
                });
            }
            continue;
        }

        const pango = formatProseSegmentToPango(seg);
        if (pango)
            blocks.push({type: 'prose', pango});
    }

    return blocks;
}

export function summarizeLiveTraceArtifacts(traceArray) {
    if (!Array.isArray(traceArray) || traceArray.length === 0)
        return [];

    let commands = 0;
    let edits = 0;
    let thoughts = 0;
    let reads = 0;
    let tools = 0;

    for (const item of traceArray) {
        if (!item || typeof item !== 'object')
            continue;
        const kind = item.kind;
        if (kind === 'thought') {
            if (item.content && String(item.content).trim())
                thoughts++;
        } else if (kind === 'edit') {
            edits++;
        } else if (kind === 'tool') {
            const cat = item.category;
            if (cat === 'command')
                commands++;
            else if (cat === 'edit')
                edits++;
            else if (cat === 'read')
                reads++;
            else
                tools++;
        }
    }

    const parts = [];
    const pushCount = (n, singular) => {
        if (n > 0)
            parts.push(n === 1 ? `1 ${singular}` : `${n} ${singular}s`);
    };
    pushCount(commands, 'command');
    pushCount(edits, 'edit');
    pushCount(thoughts, 'thought');
    pushCount(reads, 'read');
    pushCount(tools, 'tool');

    if (parts.length === 0)
        return [];

    return [{kind: 'trace', label: parts.join(', ')}];
}

export function summarizeTraceStatus(traceEvent) {
    if (!traceEvent || typeof traceEvent !== 'object')
        return 'Thinking…';

    if (typeof traceEvent.active_status === 'string' && traceEvent.active_status.trim())
        return traceEvent.active_status.trim();

    const item = traceEvent.item;
    if (item && typeof item === 'object') {
        if (item.kind === 'tool' && item.label)
            return `${item.label}…`;
        if (item.kind === 'skill' && item.name)
            return `Using ${item.name}…`;
        if (item.kind === 'thought' && item.summary)
            return item.summary;
        if (item.Tool?.label)
            return `${item.Tool.label}…`;
        if (item.Skill?.name)
            return `Using ${item.Skill.name}…`;
        if (item.Thought?.summary)
            return item.Thought.summary;
    }

    return 'Thinking…';
}
