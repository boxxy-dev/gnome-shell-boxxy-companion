import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {AUTO_EXPAND_MAX_CHARS, AVATAR_SIZE} from '../../lib/constants.js';
import {
    formatCharacterDuty,
    formatCharacterName,
    getActivePaneId,
    hexToRgba,
    isCharacterActive,
    sanitizeHexColor,
} from '../../lib/format.js';

/**
 * Renders Active ("In Terminal") characters as spacious cards at the top (allowing
 * either Character Spotlight chat or 1-click pane focus) and Available characters
 * inside a collapsible submenu (auto-expanded when small) with active-chat indicators.
 */
export class CharactersSection {
    constructor({
        avatarCache,
        onFocusCharacter,
        onOpenSpotlightCharacter,
        onSpawnCharacter,
        onExitCompanionCharacter,
    }) {
        this._avatarCache = avatarCache;
        this._onFocusCharacter = onFocusCharacter;
        this._onOpenSpotlightCharacter = onOpenSpotlightCharacter;
        this._onSpawnCharacter = onSpawnCharacter;
        this._onExitCompanionCharacter = onExitCompanionCharacter;
        this._autoExpand = true;

        this.section = new PopupMenu.PopupMenuSection();
    }

    setAutoExpand(enabled) {
        this._autoExpand = Boolean(enabled);
    }

    clear() {
        this.section.removeAll();
    }

    render(catalog, claims = [], thinkingHolders = {}) {
        this.section.removeAll();

        const list = Array.isArray(catalog) ? catalog : [];
        const claimList = Array.isArray(claims) ? claims : [];
        const thinkingMap =
            thinkingHolders && typeof thinkingHolders === 'object' ? thinkingHolders : {};
        if (list.length === 0)
            return;

        const activeChars = [];
        const availableChars = [];
        for (const info of list) {
            if (isCharacterActive(info))
                activeChars.push(info);
            else
                availableChars.push(info);
        }

        this.section.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        if (activeChars.length > 0) {
            const header = new PopupMenu.PopupBaseMenuItem({
                reactive: false,
                can_focus: false,
                style_class: 'boxxy-section-header-item',
            });
            header.setOrnament(PopupMenu.Ornament.HIDDEN);
            header.add_child(new St.Label({
                text: `Active in Terminal (${activeChars.length})`,
                style_class: 'boxxy-section-header',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            this.section.addMenuItem(header);

            for (const info of activeChars) {
                const paneId = getActivePaneId(info);
                const liveStatus = paneId ? (thinkingMap[paneId] || '') : '';
                this.section.addMenuItem(this._createActiveCharacterRow(info, liveStatus));
            }
        }

        if (availableChars.length > 0) {
            const dropdownTitle = activeChars.length > 0
                ? `Available Characters (${availableChars.length})`
                : `Characters (${availableChars.length} Available)`;

            const subMenu = new PopupMenu.PopupSubMenuMenuItem(dropdownTitle, false);
            subMenu.setOrnament(PopupMenu.Ornament.HIDDEN);
            subMenu.add_style_class_name('boxxy-available-submenu-header');
            subMenu.menu.box.add_style_class_name('boxxy-available-submenu-box');

            for (const info of availableChars) {
                const compClaim = claimList.find(
                    c => c.character_id === info.config?.id && c.holder_kind === 'Companion'
                );
                const hasParkedChat = Boolean(compClaim);
                const liveStatus = compClaim?.holder_id
                    ? (thinkingMap[compClaim.holder_id] || '')
                    : '';
                subMenu.menu.addMenuItem(
                    this._createAvailableCharacterRow(info, hasParkedChat, liveStatus)
                );
            }

            this.section.addMenuItem(subMenu);

            if (this._autoExpand && availableChars.length <= AUTO_EXPAND_MAX_CHARS)
                subMenu.setSubmenuShown(true);
        }
    }

    _buildIdentityContent(info, liveStatus = '') {
        const cfg = info.config || {};
        const name = formatCharacterName(cfg.display_name || cfg.name) || 'Character';
        const duty = liveStatus || formatCharacterDuty(cfg.duties);
        const safeColor = sanitizeHexColor(cfg.color);

        const rowBox = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'boxxy-char-identity-box',
        });

        rowBox.add_child(this._avatarCache.createAvatar(info, name, safeColor, AVATAR_SIZE));

        const textBox = new St.BoxLayout({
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

        const accentDot = new St.Bin({
            style_class: 'boxxy-char-accent-dot',
            style: `background-color: ${liveStatus ? '#f8e45c' : safeColor};`,
            y_align: Clutter.ActorAlign.CENTER,
        });
        nameRow.add_child(accentDot);

        textBox.add_child(nameRow);

        if (duty) {
            const dutyLabel = new St.Label({
                text: duty,
                style_class: liveStatus
                    ? 'boxxy-char-duty boxxy-char-duty-thinking'
                    : 'boxxy-char-duty',
            });
            dutyLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            textBox.add_child(dutyLabel);
        }

        rowBox.add_child(textBox);
        return rowBox;
    }

    _createActiveCharacterRow(info, liveStatus = '') {
        const cfg = info.config || {};
        const name = formatCharacterName(cfg.display_name || cfg.name) || 'Character';
        const paneId = getActivePaneId(info);

        const item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'boxxy-char-item',
        });
        item.setOrnament(PopupMenu.Ornament.HIDDEN);

        const chatBtn = new St.Button({
            style_class: 'boxxy-char-spotlight-btn',
            reactive: true,
            can_focus: true,
            track_hover: true,
            x_expand: true,
            accessible_name: `Open ${name} in Spotlight`,
            child: this._buildIdentityContent(info, liveStatus),
        });
        chatBtn.connect('clicked', () => {
            this._onOpenSpotlightCharacter(info);
        });
        item.add_child(chatBtn);

        const focusBtn = new St.Button({
            label: 'Focus ↗',
            style_class: 'boxxy-char-pill-active',
            reactive: Boolean(paneId),
            can_focus: Boolean(paneId),
            track_hover: Boolean(paneId),
            y_align: Clutter.ActorAlign.CENTER,
        });
        if (paneId)
            focusBtn.connect('clicked', () => this._onFocusCharacter(paneId));
        item.add_child(focusBtn);

        return item;
    }

    _createAvailableCharacterRow(info, hasParkedChat = false, liveStatus = '') {
        const cfg = info.config || {};
        const name = formatCharacterName(cfg.display_name || cfg.name) || 'Character';
        const safeColor = sanitizeHexColor(cfg.color);

        const item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'boxxy-char-subitem-row',
        });
        item.setOrnament(PopupMenu.Ornament.HIDDEN);

        const chatContent = this._buildIdentityContent(info, liveStatus);

        if (hasParkedChat) {
            chatContent.add_child(new St.Label({
                text: 'Active',
                style_class: 'boxxy-char-pill-companion',
                style: `background-color: ${hexToRgba(safeColor, 0.24)}; color: #ffffff;`,
                y_align: Clutter.ActorAlign.CENTER,
            }));
        } else {
            chatContent.add_child(new St.Icon({
                icon_name: 'user-available-symbolic',
                icon_size: 15,
                style_class: 'boxxy-char-chat-hint-icon',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }

        const chatBtn = new St.Button({
            style_class: 'boxxy-char-spotlight-btn',
            reactive: true,
            can_focus: true,
            track_hover: true,
            x_expand: true,
            accessible_name: `Open ${name} in Spotlight`,
            child: chatContent,
        });
        chatBtn.connect('clicked', () => {
            this._onOpenSpotlightCharacter(info);
        });
        item.add_child(chatBtn);

        const openTermBtn = new St.Button({
            style_class: 'boxxy-circle-btn boxxy-char-open-term-btn',
            reactive: true,
            can_focus: true,
            track_hover: true,
            accessible_name: `Open ${name} in Boxxy Terminal`,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                icon_name: 'utilities-terminal-symbolic',
                icon_size: 14,
            }),
        });
        openTermBtn.connect('clicked', () => {
            this._onSpawnCharacter(cfg.id || cfg.name);
        });
        item.add_child(openTermBtn);

        if (hasParkedChat && this._onExitCompanionCharacter) {
            const exitBtn = new St.Button({
                style_class: 'boxxy-circle-btn boxxy-circle-btn-danger boxxy-char-open-term-btn',
                reactive: true,
                can_focus: true,
                track_hover: true,
                accessible_name: `Exit ${name} Session`,
                y_align: Clutter.ActorAlign.CENTER,
                child: new St.Icon({
                    icon_name: 'window-close-symbolic',
                    icon_size: 14,
                }),
            });
            exitBtn.connect('clicked', () => {
                this._onExitCompanionCharacter(info);
            });
            item.add_child(exitBtn);
        }

        return item;
    }
}
