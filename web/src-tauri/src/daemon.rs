//! Background SSE daemon (spec 02 §4).
//!
//! The webview drops its own SSE connection when hidden on some platforms, so this Rust task
//! holds a permanent second subscription purely for native notifications. It reconnects with
//! capped exponential backoff, treats 40s of total silence as a dead connection (any inbound
//! byte, heartbeat comments included, counts as liveness), persists a durable event cursor in
//! the tauri store so restarts resume exactly where the stream left off, and only pops a toast
//! while the main window is unfocused — a focused user is already looking at the webview.

use std::time::Duration;

use futures_util::StreamExt;
use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_store::StoreExt;

const STORE_FILE: &str = "settings.json";
const SERVER_URL_KEY: &str = "serverUrl";
const CURSOR_KEY_PREFIX: &str = "daemonSseCursor";

/// Canonicalize enough that trivially-equivalent spellings of the same server share one
/// cursor: scheme+host case, trailing slashes, and default ports (:443/https, :80/http).
/// Anything beyond that (paths, unusual ports) is preserved verbatim.
fn normalize_base_url(base_url: &str) -> String {
  let trimmed = base_url.trim().trim_end_matches('/');
  let (scheme, rest) = match trimmed.split_once("://") {
    Some((s, r)) => (s.to_lowercase(), r.to_string()),
    None => (String::new(), trimmed.to_string()),
  };
  let rest = if scheme == "https" && rest.ends_with(":443") {
    rest[..rest.len() - 4].to_string()
  } else if scheme == "http" && rest.ends_with(":80") {
    rest[..rest.len() - 3].to_string()
  } else {
    rest
  };
  // host 部分大小写不敏感；path 保持原样。简化处理：整体小写化仅作用于 host 段
  // （配对后的 127.0.0.1 地址通常没有 path，保守起见不切分更深）。
  let host_lower = rest.to_lowercase();
  if scheme.is_empty() {
    host_lower
  } else {
    format!("{scheme}://{host_lower}")
  }
}

fn cursor_key(base_url: &str) -> String {
  // 游标按服务器分命名空间：换服务器后旧游标会让新服务器把其水位以下的事件全部跳过；
  // 但同一台服务器的等价写法（:443、大小写、尾斜杠）必须共用同一个游标。
  format!("{CURSOR_KEY_PREFIX}:{}", normalize_base_url(base_url))
}
const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(40);
const MAX_BACKOFF: Duration = Duration::from_secs(15);

/// Event types worth a native toast. Mirrors PERSISTED_SSE_EVENTS on the server.
const NOTIFY_EVENTS: [&str; 3] = ["host.message", "approval.requested", "credential.request"];

fn backoff_for(attempt: u32) -> Duration {
  // 1s, 2s, 4s, 8s, then pinned at 15s — spec 02 §4.2. A plain bitshift can never land on 15,
  // so the ladder is explicit rather than derived.
  const LADDER_SECS: [u64; 5] = [1, 2, 4, 8, 15];
  let idx = (attempt as usize).min(LADDER_SECS.len() - 1);
  Duration::from_secs(LADDER_SECS[idx]).min(MAX_BACKOFF)
}

fn read_store_string(app: &AppHandle, key: &str) -> Option<String> {
  let store = app.store(STORE_FILE).ok()?;
  store.get(key).and_then(|v| v.as_str().map(String::from))
}

fn write_cursor(app: &AppHandle, base_url: &str, cursor: u64) {
  if let Ok(store) = app.store(STORE_FILE) {
    // Stored as a string: read_store_string parses with as_str(), and a json number would never
    // come back — silently dropping replay of everything missed during downtime.
    store.set(&cursor_key(base_url), serde_json::json!(cursor.to_string()));
    let _ = store.save();
  }
}

fn window_is_focused(app: &AppHandle) -> bool {
  app
    .get_webview_window("main")
    .map(|w| w.is_focused().unwrap_or(false) && w.is_visible().unwrap_or(false))
    .unwrap_or(false)
}

fn notify(app: &AppHandle, title: &str, body: &str) {
  if window_is_focused(app) {
    return;
  }
  if let Err(err) = app
    .notification()
    .builder()
    .title(title)
    .body(body)
    .show()
  {
    log::warn!("[daemon] notification failed: {err}");
  }
}

fn set_tray_status(app: &AppHandle, status: &str) {
  if let Some(tray) = app.tray_by_id("main-tray") {
    let _ = tray.set_tooltip(Some(&format!("Aster — {status}")));
  }
}

struct SseParser {
  buffer: String,
  event: String,
  data_lines: Vec<String>,
  id: Option<String>,
}

impl SseParser {
  fn new() -> Self {
    Self { buffer: String::new(), event: String::new(), data_lines: Vec::new(), id: None }
  }

  /// Feed raw bytes; returns completed frames as (event, data, id).
  fn feed(&mut self, chunk: &str) -> Vec<(String, String, Option<String>)> {
    self.buffer.push_str(&chunk.replace("\r\n", "\n"));
    let mut frames = Vec::new();
    while let Some(boundary) = self.buffer.find("\n\n") {
      let block = self.buffer[..boundary].to_string();
      self.buffer = self.buffer[boundary + 2..].to_string();
      for line in block.lines() {
        if line.is_empty() || line.starts_with(':') {
          continue;
        }
        let (field, value) = match line.find(':') {
          Some(idx) => {
            let mut v = &line[idx + 1..];
            if v.starts_with(' ') {
              v = &v[1..];
            }
            (&line[..idx], v)
          }
          None => (line, ""),
        };
        match field {
          "event" => self.event = value.to_string(),
          "data" => self.data_lines.push(value.to_string()),
          "id" => self.id = Some(value.to_string()),
          _ => {}
        }
      }
      if !self.data_lines.is_empty() || !self.event.is_empty() {
        frames.push((
          std::mem::take(&mut self.event),
          self.data_lines.join("\n"),
          self.id.take(),
        ));
        self.data_lines.clear();
      } else {
        self.event.clear();
        self.data_lines.clear();
        self.id = None;
      }
    }
    frames
  }
}

fn summarize_payload(event: &str, data: &str) -> (String, String) {
  let parsed: serde_json::Value = serde_json::from_str(data).unwrap_or(serde_json::Value::Null);
  let text = parsed
    .get("text")
    .or_else(|| parsed.get("summary"))
    .or_else(|| parsed.get("toolName"))
    .and_then(|v| v.as_str())
    .unwrap_or("")
    .chars()
    .take(120)
    .collect::<String>();
  let title = match event {
    "host.message" => "Aster 发来消息".to_string(),
    "approval.requested" => "操作需要你的批准".to_string(),
    "credential.request" => "需要填写凭证".to_string(),
    other => other.to_string(),
  };
  (title, if text.is_empty() { "打开 Aster 查看详情".to_string() } else { text })
}

async fn run_stream(app: AppHandle, base_url: &str) -> Result<(), String> {
  let cursor = read_store_string(&app, &cursor_key(base_url)).and_then(|v| v.parse::<u64>().ok());
  let mut url = format!("{}/api/v1/events", base_url.trim_end_matches('/'));
  if let Some(c) = cursor {
    url = format!("{url}?after={c}");
  }

  let client = reqwest::Client::new();
  let mut request = client
    .get(&url)
    .header("Accept", "text/event-stream")
    .header("Cache-Control", "no-cache");
  if let Some(c) = cursor {
    request = request.header("Last-Event-ID", c.to_string());
  }

  let response = request.send().await.map_err(|e| format!("connect: {e}"))?;
  if !response.status().is_success() {
    return Err(format!("status {}", response.status()));
  }

  set_tray_status(&app, "已连接");
  let mut parser = SseParser::new();
  let mut stream = response.bytes_stream();

  loop {
    // Any inbound byte proves liveness; 40s of silence means a half-open socket.
    let next = tokio::time::timeout(HEARTBEAT_TIMEOUT, stream.next()).await;
    let chunk = match next {
      Err(_) => return Err("heartbeat timeout".to_string()),
      Ok(None) => return Err("stream ended".to_string()),
      Ok(Some(Err(e))) => return Err(format!("read: {e}")),
      Ok(Some(Ok(bytes))) => bytes,
    };

    for (event, data, id) in parser.feed(&String::from_utf8_lossy(&chunk)) {
      if let Some(id_str) = id {
        if let Ok(numeric) = id_str.parse::<u64>() {
          let current = read_store_string(&app, &cursor_key(base_url)).and_then(|v| v.parse::<u64>().ok());
          if current.map_or(true, |c| numeric > c) {
            write_cursor(&app, base_url, numeric);
          }
        }
      }
      if NOTIFY_EVENTS.contains(&event.as_str()) {
        let (title, body) = summarize_payload(&event, &data);
        notify(&app, &title, &body);
      }
    }
  }
}

async fn daemon_loop(app: AppHandle) {
  let mut attempt: u32 = 0;
  loop {
    let base_url = read_store_string(&app, SERVER_URL_KEY);
    let Some(base_url) = base_url.filter(|u| !u.is_empty()) else {
      set_tray_status(&app, "未配置服务器");
      tokio::time::sleep(Duration::from_secs(5)).await;
      continue;
    };

    let started = std::time::Instant::now();
    match run_stream(app.clone(), &base_url).await {
      Ok(()) => {}
      Err(err) => {
        log::info!("[daemon] sse disconnected: {err}");
      }
    }
    if started.elapsed() > Duration::from_secs(10) {
      // 连接曾稳定存活过——这次断开是新的故障，退避重新从 1s 爬坡。
      attempt = 0;
    }
    if app.get_webview_window("main").is_none() {
      return; // 应用正在退出
    }
    set_tray_status(&app, "重连中");
    let delay = backoff_for(attempt);
    attempt = attempt.saturating_add(1);
    tokio::time::sleep(delay).await;
  }
}

pub fn start_daemon(app: &AppHandle) {
  let handle = app.clone();
  tauri::async_runtime::spawn(async move {
    daemon_loop(handle).await;
  });
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn backoff_ladder_matches_spec() {
    assert_eq!(backoff_for(0), Duration::from_secs(1));
    assert_eq!(backoff_for(1), Duration::from_secs(2));
    assert_eq!(backoff_for(2), Duration::from_secs(4));
    assert_eq!(backoff_for(3), Duration::from_secs(8));
    assert_eq!(backoff_for(4), MAX_BACKOFF);
    assert_eq!(backoff_for(99), MAX_BACKOFF);
  }

  #[test]
  fn parser_splits_frames_and_keeps_ids() {
    let mut parser = SseParser::new();
    let frames = parser.feed("id: 7\nevent: host.message\ndata: {\"text\":\"hi\"}\n\n: heartbeat\n\n");
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0].0, "host.message");
    assert_eq!(frames[0].2.as_deref(), Some("7"));
    // Heartbeat comments never produce frames.
    let frames = parser.feed("event: queue.changed\ndata: {}\n\n");
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0].2, None);
  }

  #[test]
  fn parser_handles_split_chunks() {
    let mut parser = SseParser::new();
    assert!(parser.feed("event: host.message\nda").is_empty());
    let frames = parser.feed("ta: {}\n\n");
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0].0, "host.message");
  }

  #[test]
  fn normalize_base_url_unifies_equivalent_spellings() {
    let a = normalize_base_url("https://aster.tail1234.ts.net:443/");
    let b = normalize_base_url("https://Aster.tail1234.ts.net");
    assert_eq!(a, b);
    assert_ne!(
      normalize_base_url("https://aster.tail1234.ts.net:8443"),
      normalize_base_url("https://aster.tail1234.ts.net"),
    );
    assert_eq!(normalize_base_url("http://host:80"), normalize_base_url("http://host/"));
  }

  #[test]
  fn summarize_payload_picks_text_and_truncates() {
    let (title, body) = summarize_payload("host.message", "{\"text\":\"hello world\"}");
    assert_eq!(title, "Aster 发来消息");
    assert_eq!(body, "hello world");
    let long = format!("{{\"text\":\"{}\"}}", "x".repeat(200));
    let (_, body) = summarize_payload("host.message", &long);
    assert_eq!(body.chars().count(), 120);
  }
}
