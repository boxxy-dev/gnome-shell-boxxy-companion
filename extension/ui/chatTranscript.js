import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {
    formatCharacterName,
    hexToRgba,
    parseAssistantBlocks,
    pickCharacterGreeting,
    sanitizeHexColor,
} from '../lib/format.js';

function artifactPrefix(kind) {
    if (kind === 'diff')
        return '✏️';
    if (kind === 'command')
        return '⚡';
    if (kind === 'image')
        return '🖼️';
    return '🔧';
}

/**
 * Shared bounded `St` conversation transcript renderer for Character Spotlight
 * and Top-Bar Quick Chat.
 *
 * Renders up to `MAX_COMPANION_UI_ITEMS` recent turns using native `St` user bubbles,
 * Pango prose blocks, dedicated `.boxxy-code-card` containers (folding long snippets
 * with a 1-click "View in Boxxy" jump), and compact terminal artifact chips.
 */
export class ChatTranscriptView {
    constructor({
        variant = 'spotlight', // 'spotlight' | 'popup'
        onOpenInApp,
        onAbortTurn,
    }) {
        this._variant = variant;
        this._onOpenInApp = onOpenInApp;
        this._onAbortTurn = onAbortTurn;

        this._scrollIdleId = 0;
        this._pulseDot = null;
        this._thinkingLabel = null;

        this.actor = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: variant === 'spotlight'
                ? 'boxxy-transcript-root boxxy-transcript-spotlight'
                : 'boxxy-transcript-root boxxy-transcript-popup',
        });

        this._greetingBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'boxxy-spotlight-greeting-box',
            visible: false,
        });
        this._greetingLabel = new St.Label({
            text: '',
            x_expand: true,
            style_class: 'boxxy-spotlight-greeting-label',
        });
        this._greetingLabel.clutter_text.line_wrap = true;
        this._greetingLabel.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        this._greetingLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._greetingBox.add_child(this._greetingLabel);
        this.actor.add_child(this._greetingBox);

        this._scrollView = new St.ScrollView({
            style_class: variant === 'spotlight'
                ? 'boxxy-transcript-scroll-spotlight'
                : 'boxxy-transcript-scroll-popup',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            x_expand: true,
            visible: false,
        });

        this._listBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'boxxy-transcript-list',
        });
        this._scrollView.set_child(this._listBox);
        this.actor.add_child(this._scrollView);
    }

    destroy() {
        this.clear();
    }

    clear() {
        if (this._scrollIdleId) {
            GLib.Source.remove(this._scrollIdleId);
            this._scrollIdleId = 0;
        }
        this._stopPulse();
        this._listBox?.destroy_all_children();
        this._pulseDot = null;
        this._thinkingLabel = null;
    }

    setStatusText(statusText) {
        if (this._thinkingLabel)
            this._thinkingLabel.set_text(statusText || 'Thinking…');
    }

    _stopPulse() {
        if (this._pulseDot) {
            this._pulseDot.remove_all_transitions();
            this._pulseDot.opacity = 255;
        }
    }

    _startPulse(dot, safeColor) {
        dot.style = `background-color: ${safeColor};`;
        dot.remove_all_transitions();
        dot.opacity = 255;
        dot.ease({
            opacity: 70,
            duration: 680,
            mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
            repeatCount: -1,
            autoReverse: true,
        });
    }

    scrollToBottom() {
        if (!this._scrollView)
            return;
        if (this._scrollIdleId) {
            GLib.Source.remove(this._scrollIdleId);
            this._scrollIdleId = 0;
        }
        this._scrollIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._scrollIdleId = 0;
            const vadj = this._scrollView?.vadjustment;
            if (vadj) {
                const target = Math.max(0, vadj.upper - vadj.page_size);
                vadj.set_value(target);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    render({
        charInfo,
        seed = '',
        items = [],
        totalItems = 0,
        thinking = false,
        statusText = 'Thinking…',
        errorText = '',
    }) {
        this._stopPulse();
        this._pulseDot = null;
        this._thinkingLabel = null;
        this._listBox.destroy_all_children();

        const cfg = charInfo?.config || {};
        const safeColor = sanitizeHexColor(cfg.color);
        const name = formatCharacterName(cfg.display_name || cfg.name) || 'Character';
        const list = Array.isArray(items) ? items : [];
        const hasStreamContent = list.length > 0 || thinking || Boolean(errorText);

        if (!hasStreamContent) {
            this._scrollView.visible = false;
            this._greetingBox.visible = true;
            this._greetingBox.style = `border-color: ${safeColor};`;
            const greeting = pickCharacterGreeting(charInfo, seed);
            this._greetingLabel.set_text(
                greeting
                    ? `“${greeting}”`
                    : `Ask ${name} anything — your conversation persists seamlessly between here and Boxxy Terminal.`
            );
            return;
        }

        this._greetingBox.visible = false;
        this._scrollView.visible = true;

        const omitted = Math.max(0, Number(totalItems || 0) - list.length);
        if (omitted > 0) {
            const olderBtn = new St.Button({
                label: omitted === 1
                    ? '↑ 1 earlier message in Boxxy ↗'
                    : `↑ ${omitted} earlier messages in Boxxy ↗`,
                style_class: 'boxxy-transcript-older-btn',
                reactive: true,
                can_focus: true,
                track_hover: true,
                x_align: Clutter.ActorAlign.CENTER,
            });
            olderBtn.connect('clicked', () => this._onOpenInApp?.());
            this._listBox.add_child(olderBtn);
        }

        for (const item of list) {
            if (!item || typeof item !== 'object')
                continue;
            if (item.role === 'user')
                this._listBox.add_child(this._buildUserItem(item, safeColor));
            else if (item.role === 'assistant')
                this._listBox.add_child(this._buildAssistantItem(item, safeColor));
        }

        if (errorText) {
            const errBox = new St.BoxLayout({
                orientation: Clutter.Orientation.HORIZONTAL,
                x_expand: true,
                style_class: 'boxxy-transcript-error-box',
            });
            const errLabel = new St.Label({
                text: errorText,
                x_expand: true,
                style_class: 'boxxy-quickchat-error',
            });
            errLabel.clutter_text.line_wrap = true;
            errLabel.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
            errBox.add_child(errLabel);
            this._listBox.add_child(errBox);
        }

        if (thinking) {
            const thinkingRow = new St.BoxLayout({
                orientation: Clutter.Orientation.HORIZONTAL,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'boxxy-transcript-thinking-row',
            });

            const dot = new St.Bin({
                style_class: 'boxxy-spotlight-pulse-dot',
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._pulseDot = dot;
            this._startPulse(dot, safeColor);
            thinkingRow.add_child(dot);

            const label = new St.Label({
                text: statusText || 'Thinking…',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'boxxy-spotlight-thinking-label',
            });
            label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            this._thinkingLabel = label;
            thinkingRow.add_child(label);

            const stopBtn = new St.Button({
                label: 'Stop',
                style_class: 'boxxy-pill-btn boxxy-kill-btn boxxy-spotlight-stop-btn',
                reactive: true,
                can_focus: true,
                track_hover: true,
                accessible_name: 'Stop Response',
                y_align: Clutter.ActorAlign.CENTER,
            });
            stopBtn.connect('clicked', () => this._onAbortTurn?.());
            thinkingRow.add_child(stopBtn);

            this._listBox.add_child(thinkingRow);
        }

        this.scrollToBottom();
    }

    _buildUserItem(item, safeColor) {
        const row = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            x_align: Clutter.ActorAlign.END,
            style_class: 'boxxy-chat-user-row',
        });

        const bubble = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'boxxy-chat-user-bubble',
            style: `background-color: ${hexToRgba(safeColor, 0.24)}; border-color: ${hexToRgba(safeColor, 0.44)};`,
        });

        if (Array.isArray(item.attachments) && item.attachments.length > 0) {
            const attachLabel = new St.Label({
                text: `📎 ${item.attachments.join(' · ')}`,
                style_class: 'boxxy-chat-attachment-label',
            });
            attachLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            bubble.add_child(attachLabel);
        }

        if (item.content) {
            const textLabel = new St.Label({
                text: item.content,
                reactive: true,
                style_class: 'boxxy-chat-user-text',
            });
            textLabel.clutter_text.line_wrap = true;
            textLabel.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
            textLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            textLabel.clutter_text.selectable = true;
            bubble.add_child(textLabel);
        }

        row.add_child(bubble);
        return row;
    }

    _buildAssistantItem(item, safeColor) {
        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'boxxy-chat-assistant-row',
        });

        if (Array.isArray(item.artifacts) && item.artifacts.length > 0) {
            const chipsRow = new St.BoxLayout({
                orientation: Clutter.Orientation.HORIZONTAL,
                x_expand: true,
                style_class: 'boxxy-chat-artifacts-row',
            });

            for (const art of item.artifacts.slice(0, 3)) {
                if (!art?.label)
                    continue;
                const isInteractive = art.kind === 'image' || art.kind === 'diff';
                const chipText = `${artifactPrefix(art.kind)} ${art.label}${isInteractive ? ' ↗' : ''}`;
                if (isInteractive) {
                    const chipBtn = new St.Button({
                        label: chipText,
                        style_class: 'boxxy-chat-artifact-chip boxxy-chat-artifact-chip-link',
                        reactive: true,
                        can_focus: true,
                        track_hover: true,
                    });
                    chipBtn.connect('clicked', () => this._onOpenInApp?.());
                    chipsRow.add_child(chipBtn);
                } else {
                    const chipLbl = new St.Label({
                        text: chipText,
                        style_class: 'boxxy-chat-artifact-chip',
                    });
                    chipLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                    chipsRow.add_child(chipLbl);
                }
            }
            box.add_child(chipsRow);
        }

        const blocks = parseAssistantBlocks(item.content || '');
        for (const block of blocks) {
            if (block.type === 'prose') {
                const label = new St.Label({
                    text: '',
                    reactive: true,
                    x_expand: true,
                    style_class: 'boxxy-chat-assistant-prose',
                });
                label.clutter_text.line_wrap = true;
                label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
                label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
                label.clutter_text.selectable = true;
                try {
                    label.clutter_text.set_markup(block.pango);
                } catch (_e) {
                    label.set_text(item.content || '');
                }
                box.add_child(label);
            } else if (block.type === 'code') {
                box.add_child(this._buildCodeCard(block, safeColor));
            }
        }

        if (item.suggested_command) {
            box.add_child(this._buildCodeCard({
                lang: 'shell',
                preview: item.suggested_command,
                lineCount: item.suggested_command.split('\n').length,
                truncated: false,
                isSuggestedCommand: true,
            }, safeColor));
        }

        return box;
    }

    _buildCodeCard(block, safeColor) {
        const card = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'boxxy-code-card',
        });

        const header = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'boxxy-code-card-header',
        });

        header.add_child(new St.Label({
            text: block.lang || 'code',
            x_expand: true,
            style_class: 'boxxy-code-card-lang',
        }));

        header.add_child(new St.Label({
            text: block.lineCount === 1 ? '1 line' : `${block.lineCount} lines`,
            style_class: 'boxxy-code-card-meta',
        }));
        card.add_child(header);

        const codeLabel = new St.Label({
            text: block.preview,
            reactive: true,
            x_expand: true,
            style_class: 'boxxy-code-card-body',
        });
        codeLabel.clutter_text.line_wrap = true;
        codeLabel.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        codeLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        codeLabel.clutter_text.selectable = true;
        card.add_child(codeLabel);

        if (block.truncated || block.isSuggestedCommand) {
            const actionBtn = new St.Button({
                label: block.isSuggestedCommand
                    ? 'Run in Boxxy Terminal ↗'
                    : `View full ${block.lineCount}-line snippet in Boxxy ↗`,
                style_class: 'boxxy-code-card-more-btn',
                style: `color: ${safeColor};`,
                reactive: true,
                can_focus: true,
                track_hover: true,
                x_align: Clutter.ActorAlign.START,
            });
            actionBtn.connect('clicked', () => this._onOpenInApp?.());
            card.add_child(actionBtn);
        }

        return card;
    }
}
