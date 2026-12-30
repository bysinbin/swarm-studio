use crate::brain::{find_app_data_dirs, home_dir};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

#[derive(Debug, Clone)]
struct BridgeTarget {
    base_url: String,
    host_port: String,
    token: String,
    auto_connected: bool,
    bridge_kind: String,
}

#[derive(Clone, Default)]
pub struct BridgeClient {
    inner: Arc<RwLock<Option<BridgeTarget>>>,
    user_disconnected: Arc<AtomicBool>,
}

fn local_bridge_file() -> Option<PathBuf> {
    find_app_data_dirs()
        .first()
        .map(|d| d.join("sidecar_data").join("swarm-studio").join("local_bridge.json"))
}

fn is_desktop_bridge_installed() -> bool {
    home_dir()
        .join(".gemini")
        .join("config")
        .join("plugins")
        .join("swarm-studio")
        .join("sidecars")
        .join("desktop_bridge")
        .join("sidecar.json")
        .is_file()
}

fn read_local_bridge_entry() -> Option<(String, String)> {
    let file = local_bridge_file()?;
    let raw = fs::read_to_string(&file).ok()?;
    let clean = raw.trim_start_matches('\u{feff}');
    let v = serde_json::from_str::<Value>(clean).ok()?;
    let url = v.get("url").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
    if !(url.starts_with("http://127.0.0.1:") || url.starts_with("http://localhost:")) {
        return None;
    }
    let kind = v
        .get("kind")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    Some((url, kind))
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(v) = u8::from_str_radix(hex, 16) {
                    out.push(v);
                    i += 3;
                    continue;
                }
            }
        }
        if bytes[i] == b'+' {
            out.push(b' ');
        } else {
            out.push(bytes[i]);
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_bridge_url(raw: &str) -> Result<BridgeTarget, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Bridge URL is required (e.g. http://127.0.0.1:4790).".into());
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("Bridge URL must not contain whitespace or control characters.".into());
    }
    let rest = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("HTTP://"))
        .ok_or_else(|| "Bridge URL must start with http:// (local or LAN Sidecar bridge).".to_string())?;
    if rest.contains('@') {
        return Err("Bridge URL must not contain embedded user credentials.".into());
    }

    let (authority_and_path, query) = match rest.split_once('?') {
        Some((a, q)) => (a, q),
        None => (rest, ""),
    };
    let authority = authority_and_path.split('/').next().unwrap_or("").trim();
    if authority.is_empty() {
        return Err("Bridge URL is missing host:port.".into());
    }

    // Validate host and optional port (supports IPv4, hostname, and bracketed IPv6).
    let (host_str, port_num): (&str, u16) = if authority.starts_with('[') {
        let close = authority.find(']').ok_or_else(|| "Invalid IPv6 host in bridge URL.".to_string())?;
        let host = &authority[..=close];
        let after = &authority[close + 1..];
        if after.is_empty() {
            (host, 80)
        } else if let Some(p_str) = after.strip_prefix(':') {
            let p: u16 = p_str.parse().map_err(|_| "Invalid port in bridge URL.".to_string())?;
            if p == 0 {
                return Err("Port must be between 1 and 65535.".into());
            }
            (host, p)
        } else {
            return Err("Invalid host:port syntax in bridge URL.".into());
        }
    } else if let Some((h, p_str)) = authority.rsplit_once(':') {
        let p: u16 = p_str.parse().map_err(|_| "Invalid port in bridge URL.".to_string())?;
        if p == 0 {
            return Err("Port must be between 1 and 65535.".into());
        }
        (h, p)
    } else {
        (authority, 80)
    };

    if host_str.is_empty() {
        return Err("Bridge URL host cannot be empty.".into());
    }

    let mut token = String::new();
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == "access" || k == "token" {
                let decoded = percent_decode(v);
                if !decoded.is_empty() {
                    token = decoded;
                    break;
                }
            }
        }
    }

    let host_port = format!("{}:{}", host_str, port_num);
    let base_url = format!("http://{}", host_port);
    Ok(BridgeTarget { base_url, host_port, token, auto_connected: false, bridge_kind: String::new() })
}

fn decode_chunked(mut src: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(src.len());
    loop {
        let Some(crlf_pos) = src.windows(2).position(|w| w == b"\r\n") else {
            break;
        };
        let size_line = String::from_utf8_lossy(&src[..crlf_pos]);
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let Ok(chunk_len) = usize::from_str_radix(size_hex, 16) else {
            break;
        };
        src = &src[crlf_pos + 2..];
        if chunk_len == 0 {
            break;
        }
        if src.len() < chunk_len {
            out.extend_from_slice(src);
            break;
        }
        out.extend_from_slice(&src[..chunk_len]);
        src = &src[chunk_len..];
        if src.starts_with(b"\r\n") {
            src = &src[2..];
        }
    }
    out
}

async fn http_json_request(
    host_port: &str,
    method: &str,
    path: &str,
    token: &str,
    body_opt: Option<&str>,
) -> Result<(u16, Value), String> {
    let fut = async {
        let mut stream = TcpStream::connect(host_port)
            .await
            .map_err(|e| format!("Could not connect to {}: {}", host_port, e))?;

        let mut req = format!(
            "{} {} HTTP/1.1\r\nHost: {}\r\nAccept: application/json\r\nConnection: close\r\n",
            method, path, host_port
        );
        if !token.is_empty() {
            req.push_str(&format!("x-swarm-token: {}\r\n", token));
        }
        if let Some(body) = body_opt {
            req.push_str(&format!(
                "Content-Type: application/json\r\nContent-Length: {}\r\n",
                body.len()
            ));
            req.push_str("\r\n");
            req.push_str(body);
        } else {
            req.push_str("\r\n");
        }

        stream.write_all(req.as_bytes()).await.map_err(|e| e.to_string())?;
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).await.map_err(|e| e.to_string())?;

        let split_pos = raw
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .ok_or_else(|| "Malformed HTTP response from bridge.".to_string())?;
        let head_str = String::from_utf8_lossy(&raw[..split_pos]);
        let mut body_bytes = &raw[split_pos + 4..];

        let status_code = head_str
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(502);

        let is_chunked = head_str.lines().any(|l| {
            let lower = l.to_ascii_lowercase();
            lower.starts_with("transfer-encoding:") && lower.contains("chunked")
        });

        let owned_body;
        if is_chunked {
            owned_body = decode_chunked(body_bytes);
            body_bytes = &owned_body;
        }

        let val = serde_json::from_slice::<Value>(body_bytes).unwrap_or_else(|_| {
            let txt = String::from_utf8_lossy(body_bytes).trim().to_string();
            json!({ "error": if txt.is_empty() { format!("HTTP {}", status_code) } else { txt } })
        });
        Ok((status_code, val))
    };

    tokio::time::timeout(Duration::from_secs(12), fut)
        .await
        .map_err(|_| format!("Timed out waiting for bridge at {}", host_port))?
}

impl BridgeClient {
    pub fn is_connected(&self) -> bool {
        self.inner.read().map(|g| g.is_some()).unwrap_or(false)
    }

    pub fn is_auto_connected(&self) -> bool {
        self.inner
            .read()
            .ok()
            .and_then(|g| g.as_ref().map(|t| t.auto_connected))
            .unwrap_or(false)
    }

    pub fn is_user_disconnected(&self) -> bool {
        self.user_disconnected.load(Ordering::Relaxed)
    }

    pub fn display_url(&self) -> String {
        self.inner
            .read()
            .ok()
            .and_then(|g| g.as_ref().map(|t| t.base_url.clone()))
            .unwrap_or_default()
    }

    pub fn status(&self) -> Value {
        let guard = self.inner.read().ok();
        let target = guard.as_deref().and_then(|o| o.as_ref());
        let user_disc = self.is_user_disconnected();
        let desktop_bridge_installed = is_desktop_bridge_installed();
        let bridge_file_exists = local_bridge_file().map(|p| p.is_file()).unwrap_or(false);
        match target {
            Some(t) => json!({
                "mode": "client",
                "connected": true,
                "autoConnected": t.auto_connected,
                "userDisconnected": user_disc,
                "managedBy": t.bridge_kind,
                "desktopBridgeInstalled": desktop_bridge_installed,
                "bridgeFileExists": bridge_file_exists,
                "url": t.base_url,
                "hasToken": !t.token.is_empty(),
            }),
            None => json!({
                "mode": "client",
                "connected": false,
                "autoConnected": false,
                "userDisconnected": user_disc,
                "managedBy": "",
                "desktopBridgeInstalled": desktop_bridge_installed,
                "bridgeFileExists": bridge_file_exists,
                "url": "",
                "hasToken": false,
            }),
        }
    }

    pub async fn connect(&self, raw_url: &str, explicit_token: &str) -> (u16, Value) {
        self.user_disconnected.store(false, Ordering::Relaxed);
        self.connect_inner(raw_url, explicit_token, false, "").await
    }

    async fn connect_inner(
        &self,
        raw_url: &str,
        explicit_token: &str,
        auto: bool,
        hint_kind: &str,
    ) -> (u16, Value) {
        let mut target = match parse_bridge_url(raw_url) {
            Ok(t) => t,
            Err(e) => return (400, json!({ "ok": false, "error": e })),
        };
        target.auto_connected = auto;
        let clean_tok = explicit_token.trim();
        if !clean_tok.is_empty() {
            if clean_tok.chars().any(|c| c.is_control()) {
                return (400, json!({ "ok": false, "error": "Invalid characters in access token." }));
            }
            target.token = clean_tok.to_string();
        }

        let (code, val) = match http_json_request(&target.host_port, "GET", "/api/health", &target.token, None).await {
            Ok(r) => r,
            Err(e) => return (502, json!({ "ok": false, "error": e })),
        };

        if code == 401 || code == 403 {
            return (401, json!({ "ok": false, "error": "Access token rejected by bridge. Include ?access=... in the URL." }));
        }
        if code != 200 || val.get("ok").and_then(|v| v.as_bool()) != Some(true) {
            let msg = val
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("Target URL did not respond like a Swarm Studio bridge.");
            return (400, json!({ "ok": false, "error": msg }));
        }

        let ls_ok = val.get("lsConnected").and_then(|v| v.as_bool()).unwrap_or(false)
            || val.get("canSend").and_then(|v| v.as_bool()).unwrap_or(false);
        if !ls_ok {
            return (
                400,
                json!({
                    "ok": false,
                    "error": "Target is reachable, but not connected to a live Antigravity Desktop session. Start the bridge inside Antigravity → Swarm Studio → 🌐."
                }),
            );
        }

        let resolved_kind = val
            .get("bridgeKind")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(hint_kind)
            .to_string();
        target.bridge_kind = resolved_kind.clone();

        let url_out = target.base_url.clone();
        let has_tok = !target.token.is_empty();
        if let Ok(mut g) = self.inner.write() {
            *g = Some(target);
        }
        (
            200,
            json!({
                "ok": true,
                "connected": true,
                "autoConnected": auto,
                "managedBy": resolved_kind,
                "url": url_out,
                "hasToken": has_tok,
                "lsConnected": true,
            }),
        )
    }

    pub async fn auto_connect_local(&self) -> bool {
        if self.is_connected() || self.is_user_disconnected() {
            return false;
        }
        let Some((url, kind)) = read_local_bridge_entry() else {
            return false;
        };
        let (code, _) = self.connect_inner(&url, "", true, &kind).await;
        code == 200
    }

    pub async fn verify_or_reconnect(&self) {
        if self.is_user_disconnected() {
            return;
        }
        let current = self.inner.read().ok().and_then(|g| g.clone());
        let Some(target) = current else {
            let _ = self.auto_connect_local().await;
            return;
        };
        if !target.auto_connected {
            return;
        }
        let entry = read_local_bridge_entry();
        let url_changed = entry
            .as_ref()
            .map(|(u, _)| u != &target.base_url)
            .unwrap_or(false);
        let healthy = if url_changed {
            false
        } else {
            match http_json_request(&target.host_port, "GET", "/api/health", &target.token, None).await {
                Ok((200, val)) => {
                    val.get("ok").and_then(|v| v.as_bool()) == Some(true)
                        && (val.get("lsConnected").and_then(|v| v.as_bool()).unwrap_or(false)
                            || val.get("canSend").and_then(|v| v.as_bool()).unwrap_or(false))
                }
                _ => false,
            }
        };
        if !healthy {
            if let Ok(mut g) = self.inner.write() {
                *g = None;
            }
            let _ = self.auto_connect_local().await;
        }
    }

    pub async fn trigger_auto_connect(&self) -> (u16, Value) {
        self.user_disconnected.store(false, Ordering::Relaxed);
        if self.is_connected() {
            let mut st = self.status();
            if let Some(obj) = st.as_object_mut() {
                obj.insert("ok".into(), json!(true));
            }
            return (200, st);
        }
        if self.auto_connect_local().await {
            let mut st = self.status();
            if let Some(obj) = st.as_object_mut() {
                obj.insert("ok".into(), json!(true));
            }
            (200, st)
        } else {
            let msg = if is_desktop_bridge_installed() {
                "Antigravity Desktop Bridge is not running yet. Start Antigravity Desktop—or if it is already open, toggle Plugins → Swarm Studio off/on once (or restart Antigravity) to activate the background bridge."
            } else {
                "Antigravity Desktop Bridge sidecar is not installed. Run install.ps1 and enable Swarm Studio in Antigravity Desktop."
            };
            (404, json!({ "ok": false, "error": msg }))
        }
    }

    pub fn disconnect(&self) -> Value {
        self.user_disconnected.store(true, Ordering::Relaxed);
        if let Ok(mut g) = self.inner.write() {
            *g = None;
        }
        json!({ "ok": true, "connected": false, "autoConnected": false, "userDisconnected": true, "url": "" })
    }

    pub async fn forward_post(&self, path: &str, payload: &Value) -> Option<(u16, Value)> {
        let target = self.inner.read().ok()?.clone()?;
        let was_auto = target.auto_connected;
        let body = serde_json::to_string(payload).unwrap_or_else(|_| "{}".into());
        match http_json_request(&target.host_port, "POST", path, &target.token, Some(&body)).await {
            Ok((code, val)) => Some((code, val)),
            Err(e) => {
                // Drop stale bridge so background watcher auto-pairs again if Sidecar restarts.
                if let Ok(mut g) = self.inner.write() {
                    *g = None;
                }
                if was_auto && !self.is_user_disconnected() && self.auto_connect_local().await {
                    if let Some(retry_target) = self.inner.read().ok().and_then(|g| g.clone()) {
                        if let Ok((code, val)) =
                            http_json_request(&retry_target.host_port, "POST", path, &retry_target.token, Some(&body))
                                .await
                        {
                            return Some((code, val));
                        }
                    }
                }
                Some((
                    502,
                    json!({
                        "ok": false,
                        "needsBridge": true,
                        "error": format!("Desktop bridge unreachable ({}). Waiting to auto-reconnect…", e),
                    }),
                ))
            }
        }
    }
}
