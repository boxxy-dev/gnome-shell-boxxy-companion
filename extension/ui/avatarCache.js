import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {AVATAR_SIZE} from '../lib/constants.js';
import {hexToRgba, sanitizeHexColor} from '../lib/format.js';

const AVATAR_FALLBACKS = [
    'custom_avatar.png',
    'custom_avatar.webp',
    'AVATAR.png',
    'avatar.png',
    'AVATAR.webp',
    'avatar.webp',
];

const PORTRAIT_FALLBACKS = [
    'custom_portrait.webp',
    'custom_portrait.png',
    'portrait.webp',
    'portrait.png',
];

function sanitizeRelativeAssetPath(relPath) {
    if (!relPath || typeof relPath !== 'string')
        return null;
    const trimmed = relPath.trim();
    if (!trimmed || trimmed.startsWith('/') || trimmed.includes('\\'))
        return null;
    const parts = trimmed.split('/');
    if (parts.some(p => !p || p === '.' || p === '..'))
        return null;
    return trimmed;
}

/**
 * Caches character avatar & widescreen `16:9` portrait `file://` URIs keyed by
 * `<configDir>::<kind>::<slug>::<rel>` and renders circular portraits via `St.Bin`.
 */
export class AvatarCache {
    constructor() {
        this._defaultConfigDir = GLib.build_filenamev([
            GLib.get_home_dir(),
            '.config',
            'boxxy-terminal',
        ]);
        this._configDir = this._defaultConfigDir;
        this._uris = new Map();
    }

    setConfigDir(configDir) {
        const next = (configDir && typeof configDir === 'string' && configDir.trim())
            ? configDir.trim()
            : this._defaultConfigDir;
        if (next !== this._configDir) {
            this._configDir = next;
            this._uris.clear();
        }
    }

    invalidate() {
        this._uris.clear();
    }

    _resolveAssetUri(kind, slug, preferredRelPath, fallbacks) {
        if (!slug || typeof slug !== 'string')
            return null;

        const safeRel = sanitizeRelativeAssetPath(preferredRelPath) || '';
        const cacheKey = `${this._configDir}::${kind}::${slug}::${safeRel}`;
        if (this._uris.has(cacheKey))
            return this._uris.get(cacheKey);

        const candidates = safeRel ? [safeRel, ...fallbacks] : fallbacks;
        let uri = null;
        for (const rel of candidates) {
            const fullPath = GLib.build_filenamev([
                this._configDir,
                'boxxyclaw',
                'characters',
                slug,
                rel,
            ]);
            if (GLib.file_test(fullPath, GLib.FileTest.EXISTS)) {
                uri = Gio.File.new_for_path(fullPath)
                    .get_uri()
                    .replace(/["()\\]/g, '');
                break;
            }
        }

        this._uris.set(cacheKey, uri);
        return uri;
    }

    getAvatarUri(slugOrInfo) {
        if (!slugOrInfo)
            return null;

        if (typeof slugOrInfo === 'object') {
            if (slugOrInfo.has_avatar === false)
                return null;
            const slug = slugOrInfo.config?.name || '';
            return this._resolveAssetUri(
                'avatar',
                slug,
                slugOrInfo.avatar_rel_path,
                AVATAR_FALLBACKS
            );
        }

        return this._resolveAssetUri('avatar', slugOrInfo, null, AVATAR_FALLBACKS);
    }

    getPortraitUri(charInfo) {
        if (!charInfo || typeof charInfo !== 'object')
            return null;
        if (charInfo.has_portrait === false)
            return null;

        const slug = charInfo.config?.name || '';
        return this._resolveAssetUri(
            'portrait',
            slug,
            charInfo.portrait_rel_path,
            PORTRAIT_FALLBACKS
        );
    }

    createAvatar(slugOrInfo, displayName, hexColor, size = AVATAR_SIZE) {
        const safeColor = sanitizeHexColor(hexColor);
        const uri = slugOrInfo ? this.getAvatarUri(slugOrInfo) : null;
        const fallbackSlug = typeof slugOrInfo === 'object'
            ? (slugOrInfo?.config?.name || '')
            : (slugOrInfo || '');

        if (uri) {
            return new St.Bin({
                style_class: 'boxxy-char-avatar',
                style: `background-image: url("${uri}"); background-size: cover; border-color: ${safeColor};`,
                width: size,
                height: size,
                y_align: Clutter.ActorAlign.CENTER,
            });
        }

        const initial = (displayName || fallbackSlug || '?').trim().charAt(0).toUpperCase() || '?';
        return new St.Bin({
            style_class: 'boxxy-char-avatar boxxy-char-monogram',
            style: `background-color: ${hexToRgba(safeColor, 0.24)}; border-color: ${safeColor};`,
            width: size,
            height: size,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Label({
                text: initial,
                style_class: 'boxxy-char-monogram-label',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            }),
        });
    }
}
