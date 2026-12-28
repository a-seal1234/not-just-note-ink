#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

//! Native macOS application menu bar (`NSApp.mainMenu`) integration via Tauri 2 `tauri::menu`.
//!
//! Only activated on macOS (`#[cfg(target_os = "macos")]`). Windows and Linux keep the
//! in-window React `MenuBar` untouched.
//!
//! The pure payload types, accelerator normalization, and menu tree construction are compiled
//! on all desktop targets so `cargo check` and `cargo test` verify every Tauri menu API call
//! even when developing on Windows or Linux.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::Mutex;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu};
use tauri::{Emitter, Manager, Runtime};

/// Event emitted to the `main` webview whenever a custom native macOS menu item is activated.
pub const EVENT_MACOS_MENU_ACTION: &str = "macos-menu://action";

pub const MAC_APP_ABOUT_ID: &str = "mac-app-about";
pub const MAC_APP_SETTINGS_ID: &str = "mac-app-settings";
pub const MAC_APP_QUIT_ID: &str = "mac-app-quit";
pub const MAC_WINDOW_MINIMIZE_ID: &str = "mac-window-minimize";
pub const MAC_WINDOW_ZOOM_ID: &str = "mac-window-zoom";
pub const MAC_WINDOW_FULLSCREEN_ID: &str = "mac-window-fullscreen";
pub const HELP_CHECK_UPDATES_ID: &str = "help-check-updates";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MacMenuItemPayload {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub shortcut: Option<String>,
    #[serde(default)]
    pub disabled: bool,
    #[serde(default)]
    pub divider: bool,
    #[serde(default)]
    pub checked: Option<bool>,
    #[serde(default)]
    pub submenu: Option<Vec<MacMenuItemPayload>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MacMenuSectionPayload {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub items: Vec<MacMenuItemPayload>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MacAppMenuLabels {
    pub about: String,
    pub check_for_updates: Option<String>,
    pub settings: String,
    pub services: String,
    pub hide: String,
    pub hide_others: String,
    pub show_all: String,
    pub quit: String,
    pub minimize: String,
    pub zoom: String,
    pub fullscreen: String,
}

impl Default for MacAppMenuLabels {
    fn default() -> Self {
        Self {
            about: "About Ink Studio".to_string(),
            check_for_updates: None,
            settings: "Preferences...".to_string(),
            services: "Services".to_string(),
            hide: "Hide Ink Studio".to_string(),
            hide_others: "Hide Others".to_string(),
            show_all: "Show All".to_string(),
            quit: "Quit Ink Studio".to_string(),
            minimize: "Minimize".to_string(),
            zoom: "Zoom".to_string(),
            fullscreen: "Toggle Full Screen".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MacMenuSyncPayload {
    pub sections: Vec<MacMenuSectionPayload>,
    #[serde(default)]
    pub app_labels: MacAppMenuLabels,
    /// When `true`, an `<input>`, `<textarea>`, or `contentEditable` element currently has focus:
    /// standard clipboard / undo / select-all items switch to AppKit `PredefinedMenuItem` First
    /// Responder actions so native text editing (`Cmd+C/V/X/A/Z`) works seamlessly in WKWebView.
    #[serde(default)]
    pub text_input_focused: bool,
    /// When `true` (e.g. recording a custom shortcut in Settings), omit custom menu accelerators
    /// so `WKWebView` receives every `Cmd+...` keydown directly.
    #[serde(default)]
    pub suppress_custom_accelerators: bool,
}

/// Converts a frontend shortcut hint (e.g. `"Cmd+Shift+S"`, `"Ctrl+Alt+0"`, `"Cmd++"`) into a
/// validated Tauri/muda macOS accelerator string (e.g. `"Cmd+Shift+S"`, `"Cmd+Alt+0"`,
/// `"Cmd+Equal"`).
///
/// Only shortcuts that include `Cmd` (or `Ctrl` mapped to `Cmd`) are exposed as native macOS
/// menu accelerators. Bare keys (`Tab`, `Delete`, `B`) and `Shift+Key` combos (`Shift+H`) are
/// intentionally skipped so AppKit never hijacks typing inside text inputs.
pub fn normalize_macos_accelerator(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    // Handle trailing literal `+` (e.g. `"Cmd++"` or `"Ctrl++"`).
    let (prefix, trailing_plus) = if let Some(stripped) = trimmed.strip_suffix("++") {
        (stripped, true)
    } else {
        (trimmed, false)
    };

    let mut has_cmd = false;
    let mut has_shift = false;
    let mut has_alt = false;
    let mut key_token: Option<String> = if trailing_plus {
        Some("Equal".to_string())
    } else {
        None
    };

    for part in prefix.split('+') {
        let token = part.trim();
        if token.is_empty() {
            continue;
        }
        match token.to_ascii_lowercase().as_str() {
            "cmd" | "command" | "super" | "meta" | "os" | "ctrl" | "control" => {
                has_cmd = true;
            }
            "shift" => {
                has_shift = true;
            }
            "alt" | "opt" | "option" => {
                has_alt = true;
            }
            _ => {
                if !trailing_plus {
                    key_token = normalize_accelerator_key(token);
                }
            }
        }
    }

    if !has_cmd {
        return None;
    }
    let key = key_token?;

    let mut parts = Vec::with_capacity(4);
    parts.push("Cmd".to_string());
    if has_shift {
        parts.push("Shift".to_string());
    }
    if has_alt {
        parts.push("Alt".to_string());
    }
    parts.push(key);
    Some(parts.join("+"))
}

fn normalize_accelerator_key(token: &str) -> Option<String> {
    if token.len() == 1 {
        let ch = token.chars().next()?;
        if ch.is_ascii_alphabetic() {
            return Some(ch.to_ascii_uppercase().to_string());
        }
        if ch.is_ascii_digit() {
            return Some(ch.to_string());
        }
    }
    let mapped = match token {
        "=" | "+" => "Equal",
        "-" => "Minus",
        "," => "Comma",
        "." => "Period",
        "/" => "Slash",
        "\\" => "Backslash",
        ";" => "Semicolon",
        "'" => "Quote",
        "[" => "BracketLeft",
        "]" => "BracketRight",
        "`" => "Backquote",
        "Space" | " " => "Space",
        "Enter" | "Return" => "Enter",
        "Tab" => "Tab",
        "Escape" | "Esc" => "Escape",
        "Backspace" | "Bksp" => "Backspace",
        "Delete" | "Del" => "Delete",
        "ArrowUp" | "Up" | "↑" => "ArrowUp",
        "ArrowDown" | "Down" | "↓" => "ArrowDown",
        "ArrowLeft" | "Left" | "←" => "ArrowLeft",
        "ArrowRight" | "Right" | "→" => "ArrowRight",
        "Home" => "Home",
        "End" => "End",
        "PageUp" => "PageUp",
        "PageDown" => "PageDown",
        _ => {
            // Allow F1..F24
            let upper = token.to_ascii_uppercase();
            if let Some(num) = upper.strip_prefix('F') {
                if let Ok(n) = num.parse::<u8>() {
                    if (1..=24).contains(&n) {
                        return Some(upper);
                    }
                }
            }
            return None;
        }
    };
    Some(mapped.to_string())
}

/// Removes leading, trailing, and consecutive divider items so native menus never render
/// awkward double separators.
fn clean_dividers(items: &[MacMenuItemPayload]) -> Vec<&MacMenuItemPayload> {
    let mut out: Vec<&MacMenuItemPayload> = Vec::with_capacity(items.len());
    for item in items {
        if item.divider {
            if out.is_empty() || out.last().map(|prev| prev.divider).unwrap_or(false) {
                continue;
            }
        }
        out.push(item);
    }
    while out.last().map(|last| last.divider).unwrap_or(false) {
        out.pop();
    }
    out
}

/// Which AppKit action a predefined item runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PredefinedAction {
    Services,
    Hide,
    HideOthers,
    ShowAll,
    Undo,
    Redo,
    Cut,
    Copy,
    Paste,
    SelectAll,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum MenuNodeKind {
    Item,
    Check(bool),
    Separator,
    Predefined(PredefinedAction),
    Submenu(Vec<MenuNode>),
}

/// One fully resolved native menu entry. The whole menu bar is planned as a tree of these first,
/// so an update can be compared with what is already installed.
#[derive(Debug, Clone, PartialEq, Eq)]
struct MenuNode {
    id: String,
    label: String,
    enabled: bool,
    accel: Option<String>,
    kind: MenuNodeKind,
}

impl MenuNode {
    fn item(id: &str, label: &str, accel: Option<&str>) -> Self {
        Self {
            id: id.to_string(),
            label: label.to_string(),
            enabled: true,
            accel: accel.map(str::to_string),
            kind: MenuNodeKind::Item,
        }
    }

    fn separator() -> Self {
        Self {
            id: String::new(),
            label: String::new(),
            enabled: true,
            accel: None,
            kind: MenuNodeKind::Separator,
        }
    }

    fn predefined(action: PredefinedAction, label: &str) -> Self {
        Self {
            id: String::new(),
            label: label.to_string(),
            enabled: true,
            accel: None,
            kind: MenuNodeKind::Predefined(action),
        }
    }

    fn submenu(id: &str, label: &str, enabled: bool, children: Vec<MenuNode>) -> Self {
        Self {
            id: id.to_string(),
            label: label.to_string(),
            enabled,
            accel: None,
            kind: MenuNodeKind::Submenu(children),
        }
    }

    /// Whether the native item built for `self` can become `next` by changing only its text,
    /// enabled and checked state. A different accelerator needs a new item: muda cannot clear the
    /// key equivalent of an existing one on macOS.
    fn can_become(&self, next: &MenuNode) -> bool {
        let same_kind = match (&self.kind, &next.kind) {
            (MenuNodeKind::Item, MenuNodeKind::Item)
            | (MenuNodeKind::Check(_), MenuNodeKind::Check(_))
            | (MenuNodeKind::Separator, MenuNodeKind::Separator)
            | (MenuNodeKind::Submenu(_), MenuNodeKind::Submenu(_)) => true,
            (MenuNodeKind::Predefined(a), MenuNodeKind::Predefined(b)) => a == b,
            _ => false,
        };
        same_kind && self.id == next.id && self.accel == next.accel
    }
}

/// How to turn one installed list of siblings into the next one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SiblingDiff {
    /// Leading entries that stay in place.
    prefix: usize,
    /// Entries removed right after the prefix.
    removed: usize,
    /// Entries inserted right after the prefix. What follows stays in place.
    inserted: usize,
}

fn diff_siblings(old: &[&MenuNode], next: &[MenuNode]) -> SiblingDiff {
    let shared = old.len().min(next.len());
    let prefix = (0..shared)
        .take_while(|&i| old[i].can_become(&next[i]))
        .count();
    let suffix = (0..shared - prefix)
        .take_while(|&i| old[old.len() - 1 - i].can_become(&next[next.len() - 1 - i]))
        .count();
    SiblingDiff {
        prefix,
        removed: old.len() - prefix - suffix,
        inserted: next.len() - prefix - suffix,
    }
}

/// Resolves the frontend payload into the complete menu bar tree.
fn plan_menu(payload: &MacMenuSyncPayload) -> Vec<MenuNode> {
    let labels = &payload.app_labels;
    // Reserve standard macOS system/app accelerators so custom items never collide with them.
    let mut used_accelerators: HashSet<String> = ["Cmd+Q", "Cmd+H", "Cmd+Alt+H", "Cmd+M"]
        .into_iter()
        .map(str::to_string)
        .collect();
    if !payload.suppress_custom_accelerators {
        used_accelerators.insert("Cmd+Comma".to_string());
    }

    // 1. Standard macOS Application Menu (first submenu becomes the bold "Ink Studio" menu).
    let mut app_items = vec![MenuNode::item(MAC_APP_ABOUT_ID, &labels.about, None)];
    if let Some(label) = labels.check_for_updates.as_deref().filter(|l| !l.is_empty()) {
        app_items.push(MenuNode::item(HELP_CHECK_UPDATES_ID, label, None));
    }
    let settings_accel = (!payload.suppress_custom_accelerators).then_some("Cmd+Comma");
    app_items.extend([
        MenuNode::separator(),
        MenuNode::item(MAC_APP_SETTINGS_ID, &labels.settings, settings_accel),
        MenuNode::separator(),
        MenuNode::predefined(PredefinedAction::Services, &labels.services),
        MenuNode::separator(),
        MenuNode::predefined(PredefinedAction::Hide, &labels.hide),
        MenuNode::predefined(PredefinedAction::HideOthers, &labels.hide_others),
        MenuNode::predefined(PredefinedAction::ShowAll, &labels.show_all),
        MenuNode::separator(),
        MenuNode::item(MAC_APP_QUIT_ID, &labels.quit, Some("Cmd+Q")),
    ]);
    let mut menus = vec![MenuNode::submenu("mac-app", "Ink Studio", true, app_items)];

    // 2. Dynamic application sections (File, Edit, Animation, Layer, Select, Filter, View, Window, Help).
    for section in &payload.sections {
        let mut items = plan_items(
            &section.items,
            payload.text_input_focused,
            payload.suppress_custom_accelerators,
            &mut used_accelerators,
        );
        if section.id == "window" {
            if !items.is_empty() {
                items.push(MenuNode::separator());
            }
            // Not AppKit's own items: `performMiniaturize:` and `performZoom:` press the title
            // bar buttons, and the main window has no title bar.
            items.extend([
                MenuNode::item(MAC_WINDOW_MINIMIZE_ID, &labels.minimize, Some("Cmd+M")),
                MenuNode::item(MAC_WINDOW_ZOOM_ID, &labels.zoom, None),
                MenuNode::item(MAC_WINDOW_FULLSCREEN_ID, &labels.fullscreen, Some("Ctrl+Cmd+F")),
            ]);
        }
        menus.push(MenuNode::submenu(&section.id, &section.label, true, items));
    }
    menus
}

fn plan_items(
    items: &[MacMenuItemPayload],
    text_input_focused: bool,
    suppress_custom_accelerators: bool,
    used_accelerators: &mut HashSet<String>,
) -> Vec<MenuNode> {
    let mut out = Vec::with_capacity(items.len());
    for item in clean_dividers(items) {
        if item.divider {
            out.push(MenuNode::separator());
            continue;
        }

        // While a text field has focus, delegate standard clipboard/undo/select-all items to
        // AppKit's First Responder so native text editing works in every modal and input.
        if text_input_focused && !suppress_custom_accelerators {
            let action = match item.id.as_str() {
                "edit-undo" => Some(PredefinedAction::Undo),
                "edit-redo" => Some(PredefinedAction::Redo),
                "edit-cut" => Some(PredefinedAction::Cut),
                "edit-copy" => Some(PredefinedAction::Copy),
                "edit-paste" => Some(PredefinedAction::Paste),
                "select-all" => Some(PredefinedAction::SelectAll),
                _ => None,
            };
            if let Some(action) = action {
                out.push(MenuNode::predefined(action, &item.label));
                continue;
            }
        }

        if let Some(children) = item.submenu.as_ref().filter(|c| !c.is_empty()) {
            let children = plan_items(
                children,
                text_input_focused,
                suppress_custom_accelerators,
                used_accelerators,
            );
            out.push(MenuNode::submenu(&item.id, &item.label, !item.disabled, children));
            continue;
        }

        let accel = if suppress_custom_accelerators {
            None
        } else {
            item.shortcut
                .as_deref()
                .and_then(normalize_macos_accelerator)
                .filter(|acc| used_accelerators.insert(acc.clone()))
        };
        out.push(MenuNode {
            id: item.id.clone(),
            label: item.label.clone(),
            enabled: !item.disabled,
            accel,
            kind: item.checked.map_or(MenuNodeKind::Item, MenuNodeKind::Check),
        });
    }
    out
}

/// A native menu entry together with the node it currently shows. The children of a submenu live
/// in `children`; the list inside its `node.kind` is left empty.
struct InstalledNode<R: Runtime> {
    node: MenuNode,
    handle: MenuItemKind<R>,
    children: Vec<InstalledNode<R>>,
}

struct InstalledMenu<R: Runtime> {
    root: Menu<R>,
    nodes: Vec<InstalledNode<R>>,
}

/// The menu bar currently shown by AppKit. Only touched on the main thread.
pub struct MacMenuState<R: Runtime>(Mutex<Option<InstalledMenu<R>>>);

impl<R: Runtime> Default for MacMenuState<R> {
    fn default() -> Self {
        Self(Mutex::new(None))
    }
}

enum MenuParent<'a, R: Runtime> {
    Bar(&'a Menu<R>),
    Submenu(&'a Submenu<R>),
}

impl<R: Runtime> MenuParent<'_, R> {
    fn insert(&self, item: &MenuItemKind<R>, position: usize) -> tauri::Result<()> {
        match self {
            Self::Bar(menu) => menu.insert(item, position),
            Self::Submenu(menu) => menu.insert(item, position),
        }
    }

    fn remove_at(&self, position: usize) -> tauri::Result<()> {
        match self {
            Self::Bar(menu) => menu.remove_at(position).map(|_| ()),
            Self::Submenu(menu) => menu.remove_at(position).map(|_| ()),
        }
    }
}

fn create_node<R: Runtime>(
    app: &tauri::AppHandle<R>,
    mut node: MenuNode,
) -> tauri::Result<InstalledNode<R>> {
    let mut children = Vec::new();
    let label = node.label.as_str();
    let accel = node.accel.as_deref();
    let handle = match &mut node.kind {
        MenuNodeKind::Item => MenuItemKind::MenuItem(
            MenuItem::with_id(app, &node.id, label, node.enabled, accel)
                // An accelerator muda cannot parse must not cost the user the menu item.
                .or_else(|_| MenuItem::with_id(app, &node.id, label, node.enabled, None::<&str>))?,
        ),
        MenuNodeKind::Check(checked) => MenuItemKind::Check(
            CheckMenuItem::with_id(app, &node.id, label, node.enabled, *checked, accel).or_else(
                |_| {
                    CheckMenuItem::with_id(app, &node.id, label, node.enabled, *checked, None::<&str>)
                },
            )?,
        ),
        MenuNodeKind::Separator => MenuItemKind::Predefined(PredefinedMenuItem::separator(app)?),
        MenuNodeKind::Predefined(action) => MenuItemKind::Predefined(match action {
            PredefinedAction::Services => PredefinedMenuItem::services(app, Some(label)),
            PredefinedAction::Hide => PredefinedMenuItem::hide(app, Some(label)),
            PredefinedAction::HideOthers => PredefinedMenuItem::hide_others(app, Some(label)),
            PredefinedAction::ShowAll => PredefinedMenuItem::show_all(app, Some(label)),
            PredefinedAction::Undo => PredefinedMenuItem::undo(app, Some(label)),
            PredefinedAction::Redo => PredefinedMenuItem::redo(app, Some(label)),
            PredefinedAction::Cut => PredefinedMenuItem::cut(app, Some(label)),
            PredefinedAction::Copy => PredefinedMenuItem::copy(app, Some(label)),
            PredefinedAction::Paste => PredefinedMenuItem::paste(app, Some(label)),
            PredefinedAction::SelectAll => PredefinedMenuItem::select_all(app, Some(label)),
        }?),
        MenuNodeKind::Submenu(planned) => {
            let submenu = Submenu::new(app, label, node.enabled)?;
            for child in std::mem::take(planned) {
                let child = create_node(app, child)?;
                submenu.append(&child.handle)?;
                children.push(child);
            }
            MenuItemKind::Submenu(submenu)
        }
    };
    Ok(InstalledNode {
        node,
        handle,
        children,
    })
}

/// Brings one installed entry up to date without replacing its native item.
fn update_node<R: Runtime>(
    app: &tauri::AppHandle<R>,
    installed: &mut InstalledNode<R>,
    mut next: MenuNode,
) -> tauri::Result<()> {
    let text_changed = installed.node.label != next.label;
    let enabled_changed = installed.node.enabled != next.enabled;
    match &installed.handle {
        MenuItemKind::MenuItem(item) => {
            if text_changed {
                item.set_text(&next.label)?;
            }
            if enabled_changed {
                item.set_enabled(next.enabled)?;
            }
        }
        MenuItemKind::Check(item) => {
            if text_changed {
                item.set_text(&next.label)?;
            }
            if enabled_changed {
                item.set_enabled(next.enabled)?;
            }
            if installed.node.kind != next.kind {
                item.set_checked(next.kind == MenuNodeKind::Check(true))?;
            }
        }
        MenuItemKind::Predefined(item) => {
            if text_changed {
                item.set_text(&next.label)?;
            }
        }
        MenuItemKind::Submenu(submenu) => {
            if text_changed {
                submenu.set_text(&next.label)?;
            }
            if enabled_changed {
                submenu.set_enabled(next.enabled)?;
            }
            if let MenuNodeKind::Submenu(planned) = &mut next.kind {
                let planned = std::mem::take(planned);
                reconcile(
                    app,
                    &MenuParent::Submenu(submenu),
                    &mut installed.children,
                    planned,
                )?;
            }
        }
        MenuItemKind::Icon(_) => {}
    }
    installed.node = next;
    Ok(())
}

fn reconcile<R: Runtime>(
    app: &tauri::AppHandle<R>,
    parent: &MenuParent<'_, R>,
    installed: &mut Vec<InstalledNode<R>>,
    next: Vec<MenuNode>,
) -> tauri::Result<()> {
    let old: Vec<&MenuNode> = installed.iter().map(|entry| &entry.node).collect();
    let diff = diff_siblings(&old, &next);

    for _ in 0..diff.removed {
        parent.remove_at(diff.prefix)?;
        installed.remove(diff.prefix);
    }
    let inserted = diff.prefix..diff.prefix + diff.inserted;
    for (index, node) in next.into_iter().enumerate() {
        if inserted.contains(&index) {
            let entry = create_node(app, node)?;
            parent.insert(&entry.handle, index)?;
            installed.insert(index, entry);
        } else {
            update_node(app, &mut installed[index], node)?;
        }
    }
    Ok(())
}

/// Shows `payload` in the menu bar. The first call installs the menu; later calls change only the
/// entries that differ. Replacing the whole `NSApp.mainMenu` makes the menu bar blink, and the
/// payload changes with almost every command (Undo becoming available is enough).
fn apply_macos_menu<R: Runtime>(
    app: &tauri::AppHandle<R>,
    payload: &MacMenuSyncPayload,
) -> tauri::Result<()> {
    let state = app.state::<MacMenuState<R>>();
    let mut slot = state.0.lock().unwrap_or_else(|e| e.into_inner());
    let plan = plan_menu(payload);

    // Taken out while it changes: after a failed update it no longer matches what is on screen.
    if let Some(mut menu) = slot.take() {
        let bar = MenuParent::Bar(&menu.root);
        match reconcile(app, &bar, &mut menu.nodes, plan.clone()) {
            Ok(()) => {
                *slot = Some(menu);
                return Ok(());
            }
            Err(err) => eprintln!("[macos_menu] in-place update failed, rebuilding: {err}"),
        }
    }

    let root = Menu::new(app)?;
    let mut nodes = Vec::with_capacity(plan.len());
    for node in plan {
        let entry = create_node(app, node)?;
        root.append(&entry.handle)?;
        nodes.push(entry);
    }
    app.set_menu(root.clone())?;
    *slot = Some(InstalledMenu { root, nodes });
    Ok(())
}

/// AppKit flips a check item by itself when it is clicked. Put back the state the app last asked
/// for: if the click changed something, the next sync shows it, and if it did not (choosing the
/// workspace that is already active), no sync comes and the check mark would stay wrong.
fn restore_check_state<R: Runtime>(nodes: &[InstalledNode<R>], id: &str) -> bool {
    nodes.iter().any(|entry| {
        if let (MenuItemKind::Check(item), MenuNodeKind::Check(checked)) =
            (&entry.handle, &entry.node.kind)
        {
            if entry.node.id == id {
                let _ = item.set_checked(*checked);
                return true;
            }
        }
        restore_check_state(&entry.children, id)
    })
}

/// Runs a menu bar click: window commands right here, everything else in the frontend.
pub fn handle_macos_menu_event<R: Runtime>(app: &tauri::AppHandle<R>, id: &str) {
    if let Some(state) = app.try_state::<MacMenuState<R>>() {
        let slot = state.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(menu) = slot.as_ref() {
            restore_check_state(&menu.nodes, id);
        }
    }

    let window = app.get_webview_window(crate::MAIN_WINDOW_LABEL);
    let result = match (id, window) {
        // Closing the window goes through the unsaved-work prompt; AppKit's `terminate:` skips it.
        (MAC_APP_QUIT_ID, Some(window)) => window.close(),
        (MAC_APP_QUIT_ID, None) => {
            app.exit(0);
            Ok(())
        }
        (MAC_WINDOW_MINIMIZE_ID, Some(window)) => window.minimize(),
        (MAC_WINDOW_ZOOM_ID, Some(window)) => window.is_maximized().and_then(|maximized| {
            if maximized {
                window.unmaximize()
            } else {
                window.maximize()
            }
        }),
        (MAC_WINDOW_FULLSCREEN_ID, Some(window)) => window
            .is_fullscreen()
            .and_then(|fullscreen| window.set_fullscreen(!fullscreen)),
        _ => app.emit_to(crate::MAIN_WINDOW_LABEL, EVENT_MACOS_MENU_ACTION, id),
    };
    if let Err(err) = result {
        eprintln!("[macos_menu] '{id}' failed: {err}");
    }
}

/// Installs a minimal startup native menu on macOS before the React frontend finishes hydrating,
/// so the menu bar immediately shows `Ink Studio` with working Hide / Quit actions.
#[cfg(target_os = "macos")]
pub fn install_initial_macos_menu<R: Runtime>(app: &tauri::AppHandle<R>) {
    app.manage(MacMenuState::<R>::default());
    let payload = MacMenuSyncPayload {
        sections: Vec::new(),
        app_labels: MacAppMenuLabels::default(),
        text_input_focused: false,
        suppress_custom_accelerators: false,
    };
    if let Err(err) = apply_macos_menu(app, &payload) {
        eprintln!("[macos_menu] Failed to install the application menu: {err}");
    }
}

/// Brings the native macOS application menu bar up to date with the frontend menu state.
/// On Windows and Linux this is an intentional no-op.
#[tauri::command]
pub fn sync_macos_menu(app: tauri::AppHandle, payload: MacMenuSyncPayload) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let app_handle = app.clone();
        app.run_on_main_thread(move || {
            if let Err(err) = apply_macos_menu(&app_handle, &payload) {
                eprintln!("[macos_menu] menu update failed: {err}");
            }
        })
        .map_err(|e| format!("Failed to schedule macOS menu update: {e}"))?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, payload);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_cmd_and_ctrl_shortcuts_to_macos_accelerators() {
        assert_eq!(
            normalize_macos_accelerator("Cmd+Z"),
            Some("Cmd+Z".to_string())
        );
        assert_eq!(
            normalize_macos_accelerator("Ctrl+Shift+S"),
            Some("Cmd+Shift+S".to_string())
        );
        assert_eq!(
            normalize_macos_accelerator("Cmd+Alt+0"),
            Some("Cmd+Alt+0".to_string())
        );
        assert_eq!(
            normalize_macos_accelerator("Cmd++"),
            Some("Cmd+Equal".to_string())
        );
        assert_eq!(
            normalize_macos_accelerator("Cmd+-"),
            Some("Cmd+Minus".to_string())
        );
        assert_eq!(
            normalize_macos_accelerator("Cmd+,"),
            Some("Cmd+Comma".to_string())
        );
        assert_eq!(
            normalize_macos_accelerator("Ctrl+Opt+["),
            Some("Cmd+Alt+BracketLeft".to_string())
        );
    }

    #[test]
    fn rejects_non_cmd_shortcuts_to_avoid_hijacking_text_inputs() {
        assert_eq!(normalize_macos_accelerator("Tab"), None);
        assert_eq!(normalize_macos_accelerator("Delete"), None);
        assert_eq!(normalize_macos_accelerator("Shift+H"), None);
        assert_eq!(normalize_macos_accelerator("B"), None);
        assert_eq!(normalize_macos_accelerator(""), None);
    }

    #[test]
    fn cleans_leading_trailing_and_consecutive_dividers() {
        let div = || MacMenuItemPayload {
            id: "d".into(),
            label: String::new(),
            shortcut: None,
            disabled: false,
            divider: true,
            checked: None,
            submenu: None,
        };
        let item = |id: &str| MacMenuItemPayload {
            id: id.into(),
            label: id.into(),
            shortcut: None,
            disabled: false,
            divider: false,
            checked: None,
            submenu: None,
        };

        let raw = vec![div(), item("a"), div(), div(), item("b"), div()];
        let cleaned = clean_dividers(&raw);
        assert_eq!(cleaned.len(), 3);
        assert_eq!(cleaned[0].id, "a");
        assert!(cleaned[1].divider);
        assert_eq!(cleaned[2].id, "b");
    }

    fn entry(id: &str, shortcut: Option<&str>) -> MacMenuItemPayload {
        MacMenuItemPayload {
            id: id.into(),
            label: id.into(),
            shortcut: shortcut.map(str::to_string),
            disabled: false,
            divider: false,
            checked: None,
            submenu: None,
        }
    }

    fn payload(sections: Vec<(&str, Vec<MacMenuItemPayload>)>) -> MacMenuSyncPayload {
        MacMenuSyncPayload {
            sections: sections
                .into_iter()
                .map(|(id, items)| MacMenuSectionPayload {
                    id: id.into(),
                    label: id.into(),
                    items,
                })
                .collect(),
            app_labels: MacAppMenuLabels::default(),
            text_input_focused: false,
            suppress_custom_accelerators: false,
        }
    }

    fn children(node: &MenuNode) -> &[MenuNode] {
        match &node.kind {
            MenuNodeKind::Submenu(children) => children,
            other => panic!("not a submenu: {other:?}"),
        }
    }

    fn diff(old: &[MenuNode], next: &[MenuNode]) -> SiblingDiff {
        diff_siblings(&old.iter().collect::<Vec<_>>(), next)
    }

    fn unchanged(len: usize) -> SiblingDiff {
        SiblingDiff { prefix: len, removed: 0, inserted: 0 }
    }

    #[test]
    fn state_changes_never_replace_a_native_item() {
        let mut undo = entry("edit-undo", Some("Cmd+Z"));
        undo.disabled = true;
        let mut grid = entry("view-grid", None);
        grid.checked = Some(false);
        let before = plan_menu(&payload(vec![("edit", vec![undo.clone()]), ("view", vec![grid.clone()])]));

        undo.disabled = false;
        undo.label = "Undo Brush Stroke".into();
        grid.checked = Some(true);
        let after = plan_menu(&payload(vec![("edit", vec![undo]), ("view", vec![grid])]));

        assert_ne!(before, after);
        assert_eq!(diff(&before, &after), unchanged(3));
        for (old, new) in before.iter().zip(&after) {
            let (old, new) = (children(old), children(new));
            assert_eq!(diff(old, new), unchanged(new.len()));
        }
    }

    #[test]
    fn text_focus_swaps_items_inside_edit_but_keeps_the_bar() {
        let sections = || {
            payload(vec![(
                "edit",
                vec![entry("edit-undo", Some("Cmd+Z")), entry("edit-fill", None), entry("edit-paste", Some("Cmd+V")), entry("edit-clear", None)],
            )])
        };
        let before = plan_menu(&sections());
        let mut focused = sections();
        focused.text_input_focused = true;
        let after = plan_menu(&focused);

        assert_eq!(diff(&before, &after), unchanged(2));
        assert_eq!(
            diff(children(&before[1]), children(&after[1])),
            SiblingDiff { prefix: 0, removed: 3, inserted: 3 }
        );
    }

    #[test]
    fn diff_covers_growing_shrinking_and_changed_accelerators() {
        let node = |id: &str| MenuNode::item(id, id, None);
        let abc = [node("a"), node("b"), node("c")];
        let ac = [node("a"), node("c")];
        assert_eq!(diff(&ac, &abc), SiblingDiff { prefix: 1, removed: 0, inserted: 1 });
        assert_eq!(diff(&abc, &ac), SiblingDiff { prefix: 1, removed: 1, inserted: 0 });
        assert_eq!(diff(&[], &abc), SiblingDiff { prefix: 0, removed: 0, inserted: 3 });
        assert_eq!(diff(&abc, &[]), SiblingDiff { prefix: 0, removed: 3, inserted: 0 });
        // Repeated entries must not be counted in both the prefix and the suffix.
        let aa = [node("a"), node("a")];
        assert_eq!(diff(&aa, &aa[..1]), SiblingDiff { prefix: 1, removed: 1, inserted: 0 });

        let rebound = [node("a"), MenuNode::item("b", "b", Some("Cmd+B")), node("c")];
        assert_eq!(diff(&abc, &rebound), SiblingDiff { prefix: 1, removed: 1, inserted: 1 });
    }

    #[test]
    fn quit_and_minimize_own_their_shortcuts() {
        let menus = plan_menu(&payload(vec![(
            "window",
            vec![entry("custom-m", Some("Cmd+M")), entry("custom-q", Some("Ctrl+Q"))],
        )]));
        let quit = children(&menus[0]).iter().find(|n| n.id == MAC_APP_QUIT_ID).unwrap();
        assert_eq!(quit.accel.as_deref(), Some("Cmd+Q"));

        let window = children(&menus[1]);
        let accel = |id: &str| window.iter().find(|n| n.id == id).unwrap().accel.clone();
        assert_eq!(accel(MAC_WINDOW_MINIMIZE_ID).as_deref(), Some("Cmd+M"));
        assert_eq!(accel("custom-m"), None);
        assert_eq!(accel("custom-q"), None);
    }
}
