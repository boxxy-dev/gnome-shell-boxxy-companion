# Boxxy Companion — Developer Context

This extension provides a GNOME Shell 51+ panel indicator and center-screen **Character Spotlight** modal to monitor and control `boxxy-agent` (plus `--dev` instances), restore or terminate detached background shells, inspect pending reminders, chat directly with available AI characters either inline in the top bar or center-screen (recording the full multi-turn session in Boxxy for 1-click continuation), and focus or spawn AI characters.

## Architecture & Module Layout
- **`extension/extension.js`:** Entry point (`BoxxyExtension extends Extension`). Wires lifecycle, `AgentClient`, `DevAgentWatcher`, `BoxxyIndicator`, `CharacterSpotlight`, persistent shared `CompanionSessionSnapshot` sessions (`OpenCompanionSession` / `ParkCompanionHolder` / `CloseCompanionSession` / `PostClawMessage` / `RequestContinueSession` across both top-bar popup, center-screen Spotlight, and live Boxxy Terminal panes), `always-new-conversation` (enabled by default) & `default-spotlight-character` & `spotlight-dim-background` preferences, the global `shortcut-spotlight` (`Super+/`) keybinding, and 10 direct character keybindings (`Main.wm.addKeybinding`).
- **`extension/prefs.js`:** Libadwaita preferences UI (`Adw.PreferencesWindow` `680×720`) featuring a global **Character Spotlight** shortcut row (`Super+/`), **Default Character** selector (`Last Used Character` or any character in Boxxy's exact `characters.json` order), **Always Start New Conversation** switch (enabled by default; keeps any open session alive until explicitly exited), **Distraction-Free Background** switch (off by default), a non-truncating 3-mode **Character Shortcut Behavior** radio switcher (`Character Spotlight`, `Top-Bar Quick Chat`, `Boxxy Terminal Tab`), character-first **Direct Character Shortcuts** rows with async circular `Adw.Avatar` portraits (`AVATAR.png` / `custom_avatar.png`) ordered identically to Boxxy Terminal and auto-mapped onto `shortcut-1..10`, and an `auto-expand-characters` menu switch. Disconnects all `Gio.Settings` signals and cancels async I/O on `close-request`.
- **`extension/lib/` (Pure GI / D-Bus helpers — zero Shell/GTK imports, safe to share across processes):**
  - `constants.js`: D-Bus bus names, paths, method/signal names, `HOLDER_KIND_COMPANION = 1`, `SHORTCUT_SPOTLIGHT_KEY`, shortcut actions (`spotlight`, `quick-chat`, `open-terminal`), and sizing constants.
  - `dbus.js`:
    - `AgentClient`: Uses `Gio.bus_watch_name` + direct async `Gio.DBus.session.call` (`NO_AUTO_START`) with `Gio.Cancellable` abort on daemon vanish / `disable()`, monotonic `snapshot.revision` filtering, and broker-filtered (`arg0 = sessionId`) `ClawEvent` subscriptions for active Quick Chat / Spotlight sessions.
    - `DevAgentWatcher`: Subscribes to `org.freedesktop.DBus.NameOwnerChanged` with `MATCH_ARG0_NAMESPACE` (`dev.boxxy.BoxxyAgent.Devel`) + initial `ListNames` seed to detect both `--dev` and `--instance <slug>` daemons with zero polling.
  - `launcher.js`: Binary/Flatpak path resolution via `Gio.Subprocess` (`--background` for daemon start, `--present` for terminal launch).
  - `format.js`: Pure formatting helpers for countdowns, CWDs, character names/slugs, accelerator hints (`formatAcceleratorHint`), deterministic greetings (`pickCharacterGreeting`), safe Markdown-to-Pango conversion (`markdownToPango` with styled inline/block `<span background="...">` code tags), live trace summaries, hex color sanitization (`sanitizeHexColor`), and detached processes.
- **`extension/ui/` (GNOME Shell St / Clutter / PopupMenu / ModalDialog views):**
  - `avatarCache.js`: Path-traversal-safe `<configDir>::<kind>::<slug>::<rel>` `file://` URI cache for both square avatars (`avatar_rel_path` / `custom_avatar.png` / `AVATAR.png`) and widescreen `16:9` character portraits (`portrait_rel_path` / `portrait.webp`), plus circular `St.Bin` portrait/monogram builder.
  - `windowFocus.js`: `focusBoxxyWindow` & `focusOrLaunchBoxxyWindow` (matches strictly by stable GTK app ID / `WM_CLASS` rather than window titles, skipping `.Devel` windows).
  - `chatTranscript.js`: `ChatTranscriptView` — shared bounded (`<= 12` items) `St` conversation stream rendering user bubbles, Pango prose blocks, dedicated `.boxxy-code-card` blocks (folding long snippets with a 1-click "View in Boxxy" jump), and compact terminal artifact chips (`diff`, `command`, `image`, `trace`).
  - `spotlightDialog.js`: `CharacterSpotlight` (`ModalDialog.ModalDialog` `680px` center-screen GNOME Shell modal, non-dimmed floating card by default with optional distraction-free Lightbox backdrop, opting out of `.modal-dialog` / Blur My Shell outer surfaces) displaying a widescreen `16:9` `portrait.webp` hero banner with vertical scrim gradient, character switcher pills (`Ctrl+Tab` / `Alt+1..9`, highlighting thinking companions), `+ New` (`Ctrl+N`) fresh-chat control, `Exit` (`Ctrl+W`) session close control, live `● Live in Terminal` sync badge, `ChatTranscriptView`, `Enter` inline chat, and `Ctrl+Enter` send-and-continue handoff into Boxxy Terminal.
  - `indicator.js`: `BoxxyIndicator` (`PanelMenu.Button`, panel badge + unread reply indicator, compact status header with Start/Reload/Stop controls, dynamic `DEV` agent rows, dirty-flagged lazy menu rendering while closed, inline Quick Chat view switching, and footer actions including `Character Spotlight` with live shortcut badge).
  - `sections/charactersSection.js`: Renders `Active` characters directly (`Focus ↗` → focus pane) and Available characters inside a `PopupSubMenuMenuItem` (auto-expanded when `<= 5` characters and `auto-expand-characters` is enabled; clicking a character opens inline Quick Chat; trailing terminal icon spawns directly in Boxxy Terminal via `RequestSpawnCharacter`; active Companion sessions display an `Active` badge + per-row `×` exit button).
  - `sections/quickChatSection.js`: Persistent inline Quick Chat card (`St.Entry` composer with character-colored focus ring, `Thinking…` / tool progress + `Stop`, `ChatTranscriptView`, `←` Back / `Alt+Left` park, `+` New / `Ctrl+N`, `Exit` / `Ctrl+W` session close, `⤢` expand-to-Spotlight button, and `Continue ↗` / `Ctrl+Enter` handoff into Boxxy Terminal).
  - `sections/detachedSection.js`: Renders `Background Shells (N)` with `Restore All` / `Kill All` and per-shell controls.
  - `sections/tasksSection.js`: Renders `Pending Reminders (N)` and manages the menu-open 1s `GLib.timeout_add_seconds` countdown timer.

## D-Bus Contract (Session Bus)
- **Stable Service:** `dev.boxxy.BoxxyAgent`
- **Dev Services:** `dev.boxxy.BoxxyAgent.Devel` and `dev.boxxy.BoxxyAgent.Devel.i_<slug>`
- **Object Path:** `/dev/boxxy/Agent`
- **Interface:** `dev.boxxy.BoxxyTerminal.Agent`

Full public D-Bus API documentation lives in `boxxy-website` at `content/desktop-integrations.md` (`https://boxxy.dev/desktop-integrations`).

## Packaging & EGO Review Checks
- `make pack`: Uses `gnome-extensions pack` to create `boxxy@boxxy.dev.shell-extension.zip` with root `metadata.json` and without `gschemas.compiled`.
- `make check`: Runs GNOME's `shexli` static review analyzer (`DEV/.venv/bin/shexli`) against both `extension/` and `boxxy@boxxy.dev.shell-extension.zip`.

## GNOME Shell 51+ & GJS Gotchas
- **No `call_sync` or sync file reads on the Shell main thread:** Always use async `Gio.DBus.session.call` / async `Gio.File` APIs with a `Gio.Cancellable` cancelled in `disable()` / `close-request`.
- **Synchronous `disable()`:** GNOME Shell 51 throws an error if `disable()` is `async`.
- **BoxLayout Orientation:** Use `orientation: Clutter.Orientation.VERTICAL` (`vertical` property was removed in GNOME Shell 51).
- **Menu Sections:** Use `PopupMenu.PopupMenuSection` (`section.removeAll()`) rather than manual root-menu index arithmetic.
- **Keybindings & Signals:** Every `Gio.bus_watch_name`, `signal_subscribe`, `GLib.timeout_add_seconds`, and `Main.wm.addKeybinding` registered in `enable()` MUST be cleaned up in `disable()` (which runs on every screen lock).
- **Styling:** Prefix all CSS classes with `boxxy-` and validate dynamic hex colors via `sanitizeHexColor` before inline `style` use.
