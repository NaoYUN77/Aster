//! Desktop glue for the shared `aster-easytier` crate: start the --no-tun client
//! from a pasted `aster://pair` link, persist the link, and expose the loopback
//! HTTP origin the webview and SSE daemon should use.

use std::sync::Mutex;

use aster_easytier::{
    pick_loopback_port, NoTunClient, PairParams, DEFAULT_LOCAL_PORT,
};
use serde::Serialize;
use tauri::{AppHandle, State};
use tauri_plugin_store::StoreExt;

const STORE_FILE: &str = "settings.json";
pub const PAIR_LINK_KEY: &str = "pairLink";
pub const SERVER_URL_KEY: &str = "serverUrl";

pub struct NetState {
    client: Mutex<Option<NoTunClient>>,
}

impl NetState {
    pub fn new() -> Self {
        Self {
            client: Mutex::new(None),
        }
    }
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ConnectResult {
    pub local_url: String,
    pub local_port: u16,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct EasyTierStatus {
    pub running: bool,
    pub local_url: Option<String>,
}

fn write_store(app: &AppHandle, key: &str, value: &str) {
    if let Ok(store) = app.store(STORE_FILE) {
        store.set(key, serde_json::json!(value));
        let _ = store.save();
    }
}

fn read_store(app: &AppHandle, key: &str) -> Option<String> {
    let store = app.store(STORE_FILE).ok()?;
    store.get(key).and_then(|v| v.as_str().map(String::from))
}

fn connect_params(state: &NetState, params: &PairParams) -> Result<ConnectResult, String> {
    // Drop any previous node first so the preferred loopback port can be reused.
    if let Ok(mut guard) = state.client.lock() {
        *guard = None;
    }
    let local_addr = pick_loopback_port(DEFAULT_LOCAL_PORT).map_err(|err| format!("无法分配本地端口：{err}"))?;
    let client = NoTunClient::start(params, local_addr).map_err(|err| err.to_string())?;
    if !client.is_running() {
        return Err(client
            .latest_error()
            .unwrap_or_else(|| "EasyTier 未能保持运行".to_string()));
    }
    let result = ConnectResult {
        local_url: params.local_http_url(local_addr),
        local_port: local_addr.port(),
    };
    if let Ok(mut guard) = state.client.lock() {
        *guard = Some(client);
    }
    Ok(result)
}

/// Start (or restart) the embedded EasyTier client from a pairing link and persist it.
#[tauri::command]
pub fn connect_pair_link(
    app: AppHandle,
    state: State<'_, NetState>,
    link: String,
) -> Result<ConnectResult, String> {
    let params = aster_easytier::parse_pair_link(&link).map_err(|err| err.to_string())?;
    let result = connect_params(&state, &params)?;
    // Store the canonical extracted token so a restart can rejoin without the surrounding paste.
    let stored = aster_easytier::extract_pair_link(&link).unwrap_or(link.as_str());
    write_store(&app, PAIR_LINK_KEY, stored);
    write_store(&app, SERVER_URL_KEY, &result.local_url);
    set_tray_status(&app, "组网已连接");
    Ok(result)
}

#[tauri::command]
pub fn easytier_status(state: State<'_, NetState>) -> EasyTierStatus {
    let running = state
        .client
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|c| c.is_running()))
        .unwrap_or(false);
    let local_url = state
        .client
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|c| format!("http://{}", c.local_addr())));
    EasyTierStatus {
        running,
        local_url,
    }
}

#[tauri::command]
pub fn disconnect_easytier(state: State<'_, NetState>) {
    if let Ok(mut guard) = state.client.lock() {
        *guard = None;
    }
}

/// Rejoin the last saved pairing network during app setup, before the SSE daemon starts.
pub fn restore_from_store(app: &AppHandle, state: &NetState) {
    let Some(link) = read_store(app, PAIR_LINK_KEY).filter(|s| !s.is_empty()) else {
        return;
    };
    let params = match aster_easytier::parse_pair_link(&link) {
        Ok(params) => params,
        Err(err) => {
            log::warn!("[easytier] stored pair link is unusable: {err}");
            return;
        }
    };
    match connect_params(state, &params) {
        Ok(result) => {
            write_store(app, SERVER_URL_KEY, &result.local_url);
            set_tray_status(app, "组网已连接");
            log::info!("[easytier] restored pairing tunnel on {}", result.local_url);
        }
        Err(err) => {
            log::warn!("[easytier] failed to restore pairing tunnel: {err}");
            set_tray_status(app, "组网未连接");
        }
    }
}

fn set_tray_status(app: &AppHandle, status: &str) {
    if let Some(tray) = app.tray_by_id("main-tray") {
        let _ = tray.set_tooltip(Some(&format!("Aster — {status}")));
    }
}
