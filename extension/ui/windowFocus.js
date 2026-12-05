import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {launchBoxxyTerminal} from '../lib/launcher.js';

const CANDIDATE_APP_IDS = [
    'dev.boxxy.BoxxyTerminal.desktop',
    'dev.boxxy.BoxxyTerminal',
    'boxxy-terminal.desktop',
    'boxxy-terminal',
    'com.github.queer.boxxy.desktop',
    'com.github.queer.boxxy',
    'com.github.queer.BoxxyTerminal.desktop',
    'com.github.queer.BoxxyTerminal',
];

const EXACT_STABLE_IDS = new Set([
    'dev.boxxy.boxxyterminal',
    'boxxy-terminal',
    'com.github.queer.boxxy',
    'com.github.queer.boxxyterminal',
]);

function isDevelWindow(win) {
    const gtkAppId = (win.get_gtk_application_id?.() ?? '').toLowerCase();
    const wmClass = (win.get_wm_class?.() ?? '').toLowerCase();
    return (
        gtkAppId.startsWith('dev.boxxy.boxxyterminal.devel') ||
        wmClass.startsWith('dev.boxxy.boxxyterminal.devel')
    );
}

export function focusBoxxyWindow() {
    const appSystem = Shell.AppSystem.get_default();

    for (const id of CANDIDATE_APP_IDS) {
        const app = appSystem.lookup_app(id);
        if (app) {
            const windows = app.get_windows().filter(w => !isDevelWindow(w));
            if (windows.length > 0) {
                Main.activateWindow(windows[0]);
                return true;
            }
        }
    }

    // Match strictly by GTK application ID or WM_CLASS (never window title, which
    // would false-match browsers, editors, or other terminals mentioning "boxxy").
    const allWindows = global.display.get_tab_list(Meta.TabList.NORMAL, null);
    for (const win of allWindows) {
        if (isDevelWindow(win))
            continue;

        const gtkAppId = (win.get_gtk_application_id?.() ?? '').toLowerCase();
        const wmClass = (win.get_wm_class?.() ?? '').toLowerCase();
        const wmInstance = (win.get_wm_class_instance?.() ?? '').toLowerCase();

        if (
            EXACT_STABLE_IDS.has(gtkAppId) ||
            EXACT_STABLE_IDS.has(wmClass) ||
            EXACT_STABLE_IDS.has(wmInstance)
        ) {
            Main.activateWindow(win);
            return true;
        }
    }

    return false;
}

export function focusOrLaunchBoxxyWindow() {
    if (!focusBoxxyWindow())
        launchBoxxyTerminal();
}
