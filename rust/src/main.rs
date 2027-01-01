#![recursion_limit = "256"]
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "console")]

mod agy_pty;
mod agy_stream;
mod brain;
mod bridge_client;
mod session_engine;
mod swarm_engine;
mod tray;

use agy_pty::{open_login_console, AgyManager};
use agy_stream::AgyStreamManager;
use bridge_client::BridgeClient;
use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Query, Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use brain::{
    control_agy_server, create_project, find_agy_binary, find_app_data_dirs, get_agy_models,
    get_agy_server_status, get_model_usage, list_slash_commands, pick_folder_native,
    read_upload_preview, save_upload, urlencoding_simple,
};
use rand::RngCore;
use serde_json::{json, Value};
use session_engine::{
    create_session, get_session_raw, get_session_snapshot, list_sessions, read_session_artifact,
    read_session_media, read_session_task_log, send_session_message,
};
use std::collections::HashMap;
use std::convert::Infallible;
use std::fs;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use swarm_engine::{
    get_earlier_messages, get_raw_files, get_swarm_snapshot, list_all_swarms, read_frame_image,
};
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;

// Embedded shared web assets (zero external runtime files required)
const ASSET_INDEX_HTML: &str = include_str!("../../sidecars/swarm_studio/web/index.html");
const ASSET_THEMES_CSS: &str = include_str!("../../sidecars/swarm_studio/web/styles/themes.css");
const ASSET_BASE_CSS: &str = include_str!("../../sidecars/swarm_studio/web/styles/base.css");
const ASSET_STATE_JS: &str = include_str!("../../sidecars/swarm_studio/web/js/state.js");
const ASSET_MARKDOWN_JS: &str = include_str!("../../sidecars/swarm_studio/web/js/markdown.js");
const ASSET_HIERARCHY_JS: &str = include_str!("../../sidecars/swarm_studio/web/js/hierarchy.js");
const ASSET_BOARD_JS: &str = include_str!("../../sidecars/swarm_studio/web/js/board.js");
const ASSET_GRAPH_JS: &str = include_str!("../../sidecars/swarm_studio/web/js/graph.js");
const ASSET_TIMELINE_JS: &str = include_str!("../../sidecars/swarm_studio/web/js/timeline.js");
const ASSET_SESSIONS_JS: &str = include_str!("../../sidecars/swarm_studio/web/js/sessions.js");
const ASSET_SESSION_VIEWS_JS: &str = include_str!("../../sidecars/swarm_studio/web/js/session_views.js");
const ASSET_AGY_JS: &str = include_str!("../../sidecars/swarm_studio/web/js/agy.js");
const ASSET_VOICE_JS: &str = include_str!("../../sidecars/swarm_studio/web/js/voice.js");
const ASSET_APP_JS: &str = include_str!("../../sidecars/swarm_studio/web/js/app.js");
const ASSET_LOGO_SVG: &str = include_str!("../../assets/logo.svg");

const PWA_MANIFEST: &str = r##"{"name":"Swarm Studio","short_name":"Swarm Studio","description":"Native Rust dashboard for Antigravity Swarms, Conversations, /btw Threads & agy ConPTY","start_url":"/?tab=sessions","display":"standalone","background_color":"#0b0c0f","theme_color":"#0b0c0f","icons":[{"src":"/favicon.svg","sizes":"any","type":"image/svg+xml","purpose":"any maskable"}]}"##;

const STANDALONE_PRELOAD: &str = r#"(() => {
  const params = new URLSearchParams(location.search);
  const convId = params.get('conversationId') || '';
  window.sidecar = {
    standalone: true,
    conversationId: convId,
    fetch: (url, opts) => fetch(url, opts),
    getWorkspaceUris: async () => [],
    onWorkspaceChange: () => () => {},
    agent: {
      async sendMessage(message, targetConvId, opts = {}) {
        const res = await fetch('/api/sessions/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conversationId: targetConvId || convId,
            message,
            model: opts?.model || '',
            attachments: Array.isArray(opts?.attachments) ? opts.attachments : [],
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.ok === false) {
          const err = new Error(data.error || (res.ok ? 'Message send failed.' : 'Message send failed (HTTP ' + res.status + ').'));
          err.needsBridge = Boolean(data.needsBridge);
          throw err;
        }
        return data;
      },
      async getConversationMetadata() { return {}; }
    },
    ui: {
      setTabTitle(t) { if (t) document.title = t; },
      openExternal(url) { window.open(url, '_blank', 'noopener'); },
      toggleConversation: null,
      toggleAuxPane: null
    }
  };
})();"#;

#[derive(Clone)]
struct AppState {
    host: String,
    port: u16,
    token: String,
    lan_urls: Vec<String>,
    web_dir: Option<PathBuf>,
    agy: AgyManager,
    streams: AgyStreamManager,
    bridge: BridgeClient,
}

impl AppState {
    fn read_asset(&self, rel: &str, embedded: &'static str) -> String {
        if let Some(ref dir) = self.web_dir {
            let p = dir.join(rel);
            if let Ok(s) = fs::read_to_string(p) {
                return s;
            }
        }
        embedded.to_string()
    }
}

struct CliArgs {
    port: u16,
    host: String,
    lan: bool,
    token: String,
    no_tray: bool,
    no_open: bool,
    web_dir: Option<PathBuf>,
}

fn parse_args() -> CliArgs {
    let mut out = CliArgs {
        port: std::env::var("PORT").ok().and_then(|s| s.parse().ok()).unwrap_or(4789),
        host: std::env::var("HOST").unwrap_or_else(|_| "127.0.0.1".into()),
        lan: false,
        token: std::env::var("SWARM_STUDIO_TOKEN").unwrap_or_default(),
        no_tray: false,
        no_open: false,
        web_dir: None,
    };
    let args: Vec<String> = std::env::args().collect();
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--help" | "-h" => {
                println!("Swarm Studio (Native Rust Edition)");
                println!("Usage: swarm-studio.exe [--port 4789] [--host 127.0.0.1] [--lan] [--token X] [--no-tray] [--no-open] [--web-dir PATH]");
                std::process::exit(0);
            }
            "--lan" => {
                out.lan = true;
                out.host = "0.0.0.0".into();
            }
            "--no-tray" => out.no_tray = true,
            "--no-open" => out.no_open = true,
            "--port" if i + 1 < args.len() => {
                i += 1;
                if let Ok(p) = args[i].parse() {
                    out.port = p;
                }
            }
            "--host" if i + 1 < args.len() => {
                i += 1;
                out.host = args[i].clone();
            }
            "--token" if i + 1 < args.len() => {
                i += 1;
                out.token = args[i].clone();
            }
            "--web-dir" if i + 1 < args.len() => {
                i += 1;
                out.web_dir = Some(PathBuf::from(&args[i]));
            }
            _ => {}
        }
        i += 1;
    }
    out
}

fn is_loopback(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "localhost" | "::1")
}

fn ct_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.is_empty() || ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn extract_cookie_token(headers: &HeaderMap) -> Option<String> {
    let cookie = headers.get(header::COOKIE)?.to_str().ok()?;
    for part in cookie.split(';') {
        if let Some((k, v)) = part.split_once('=') {
            if k.trim() == "ss_auth" {
                return Some(v.trim().to_string());
            }
        }
    }
    None
}

async fn auth_middleware(State(st): State<Arc<AppState>>, req: Request, next: Next) -> Response {
    if st.token.is_empty() {
        return next.run(req).await;
    }
    let path = req.uri().path().to_string();
    if path == "/favicon.svg" || path == "/manifest.webmanifest" {
        return next.run(req).await;
    }
    if let Some(q) = req.uri().query() {
        for pair in q.split('&') {
            if let Some((k, v)) = pair.split_once('=') {
                if k == "access" && ct_eq(v, &st.token) {
                    let cookie = format!("ss_auth={}; HttpOnly; SameSite=Lax; Path=/", st.token);
                    let mut resp = Redirect::to(if path.is_empty() { "/" } else { &path }).into_response();
                    if let Ok(hv) = cookie.parse() {
                        resp.headers_mut().insert(header::SET_COOKIE, hv);
                    }
                    return resp;
                }
            }
        }
    }
    let bearer = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer ").or_else(|| s.strip_prefix("bearer ")))
        .map(|s| s.trim());
    let x_tok = req.headers().get("x-swarm-token").and_then(|v| v.to_str().ok()).map(|s| s.trim());
    let c_tok = extract_cookie_token(req.headers());
    let ok = bearer.map(|t| ct_eq(t, &st.token)).unwrap_or(false)
        || x_tok.map(|t| ct_eq(t, &st.token)).unwrap_or(false)
        || c_tok.as_deref().map(|t| ct_eq(t, &st.token)).unwrap_or(false);
    if ok {
        return next.run(req).await;
    }
    if path.starts_with("/api/") {
        (StatusCode::UNAUTHORIZED, Json(json!({ "error": "Unauthorized: access token required" }))).into_response()
    } else {
        let html = r#"<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Swarm Studio — Access</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0c0f;color:#e2e8f0;font-family:Inter,system-ui,sans-serif;padding:20px}.box{width:min(380px,100%);background:#141926;border:1px solid rgba(255,255,255,.12);border-radius:16px;padding:24px;box-shadow:0 20px 50px rgba(0,0,0,.45)}h1{margin:0 0 8px;font-size:18px}p{margin:0 0 16px;font-size:13px;color:#94a3b8}input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:10px;border:1px solid rgba(255,255,255,.16);background:#0b0c0f;color:#fff;font-size:13px;margin-bottom:10px}button{width:100%;padding:10px;border:0;border-radius:10px;background:linear-gradient(135deg,#8b5cf6,#38bdf8);color:#fff;font-weight:600;cursor:pointer;font-size:13px}</style></head><body><form class="box" method="GET" action="/"><h1>Swarm Studio</h1><p>Enter the access token printed in your terminal to unlock this session.</p><input type="password" name="access" placeholder="Access token" autocomplete="off" autofocus required><button type="submit">Unlock</button></form></body></html>"#;
        (StatusCode::UNAUTHORIZED, [(header::CONTENT_TYPE, "text/html; charset=utf-8")], html).into_response()
    }
}

fn text_resp(ct: &'static str, body: String) -> Response {
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, ct)
        .header(header::CACHE_CONTROL, "no-cache")
        .body(Body::from(body))
        .unwrap()
}

fn json_status(code: u16, val: Value) -> Response {
    (StatusCode::from_u16(code).unwrap_or(StatusCode::OK), Json(val)).into_response()
}

async fn h_health(State(st): State<Arc<AppState>>) -> Json<Value> {
    let env_ls = !std::env::var("ANTIGRAVITY_LS_ADDRESS").unwrap_or_default().is_empty()
        && !std::env::var("ANTIGRAVITY_CSRF_TOKEN").unwrap_or_default().is_empty()
        && !std::env::var("ANTIGRAVITY_EXECUTABLE_DATA_DIR").unwrap_or_default().is_empty();
    let bridge_connected = st.bridge.is_connected();
    let agy_bin = find_agy_binary();
    Json(json!({
        "ok": true,
        "engine": "rust",
        "mode": "web",
        "lsConnected": env_ls || bridge_connected,
        "canSend": env_ls || bridge_connected || agy_bin.is_some(),
        "canCreate": env_ls || bridge_connected,
        "bridgeSupported": false,
        "bridgeClientSupported": true,
        "bridgeConnected": bridge_connected,
        "bridgeAutoConnected": st.bridge.is_auto_connected(),
        "bridgeUrl": st.bridge.display_url(),
        "agyPty": true,
        "agyInstalled": agy_bin.is_some(),
        "agyBinary": agy_bin.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "host": st.host,
        "port": st.port,
        "lanUrls": st.lan_urls,
        "authRequired": !st.token.is_empty(),
        "appDataDirs": find_app_data_dirs().into_iter().map(|p| p.to_string_lossy().to_string()).collect::<Vec<_>>(),
        "time": chrono::Utc::now().to_rfc3339(),
    }))
}

async fn h_swarms(Query(q): Query<HashMap<String, String>>) -> Json<Value> {
    let conv = q.get("conversationId").map(|s| s.as_str()).unwrap_or("");
    Json(list_all_swarms(conv))
}

async fn h_swarm(Query(q): Query<HashMap<String, String>>) -> Json<Value> {
    let sid = q.get("swarmId").map(|s| s.trim()).unwrap_or("");
    let conv = q.get("conversationId").map(|s| s.as_str()).unwrap_or("");
    let tail = q.get("tail").and_then(|s| s.parse().ok()).unwrap_or(250);
    let etag = q.get("etag").map(|s| s.as_str()).unwrap_or("");
    let target = if !sid.is_empty() { sid } else { conv };
    if target.is_empty() {
        let list = list_all_swarms(conv);
        return Json(json!({ "swarmId": Value::Null, "empty": true, "swarms": list["swarms"] }));
    }
    match get_swarm_snapshot(target, conv, tail, etag) {
        Some(v) => Json(v),
        None => Json(json!({ "swarmId": Value::Null, "empty": true, "error": "Swarm not found" })),
    }
}

async fn h_swarm_messages(Query(q): Query<HashMap<String, String>>) -> Json<Value> {
    let sid = q.get("swarmId").map(|s| s.as_str()).unwrap_or("");
    let before = q.get("before").and_then(|s| s.parse().ok()).unwrap_or(0);
    let limit = q.get("limit").and_then(|s| s.parse().ok()).unwrap_or(150);
    Json(get_earlier_messages(sid, before, limit))
}

async fn h_swarm_raw(Query(q): Query<HashMap<String, String>>) -> Json<Value> {
    let sid = q.get("swarmId").map(|s| s.as_str()).unwrap_or("");
    Json(get_raw_files(sid).unwrap_or_else(|| json!({ "swarmId": Value::Null, "error": "Swarm not found" })))
}

async fn h_frame(Query(q): Query<HashMap<String, String>>) -> Response {
    let sid = q.get("swarmId").map(|s| s.as_str()).unwrap_or("");
    let path = q.get("path").map(|s| s.as_str()).unwrap_or("");
    match read_frame_image(sid, path) {
        Some((ct, buf)) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, ct)
            .header(header::CACHE_CONTROL, "private, max-age=3600")
            .body(Body::from(buf))
            .unwrap(),
        None => (StatusCode::NOT_FOUND, "Not found").into_response(),
    }
}

async fn h_sessions(State(st): State<Arc<AppState>>, Query(q): Query<HashMap<String, String>>) -> Json<Value> {
    let conv = q.get("conversationId").map(|s| s.as_str()).unwrap_or("");
    let inc_sw = q.get("includeSwarms").map(|s| s != "0" && s != "false").unwrap_or(true);
    let inc_btw = q.get("includeBtw").map(|s| s != "0" && s != "false").unwrap_or(true);
    let inc_sub = q.get("includeSubagents").map(|s| s == "1" || s == "true").unwrap_or(false);
    let limit = q.get("limit").and_then(|s| s.parse().ok()).unwrap_or(100);
    Json(list_sessions(conv, inc_sw, inc_btw, inc_sub, limit, &st.agy))
}

async fn h_session(State(st): State<Arc<AppState>>, Query(q): Query<HashMap<String, String>>) -> Json<Value> {
    let conv = q.get("conversationId").map(|s| s.as_str()).unwrap_or("");
    let sid = q.get("sessionId").map(|s| s.trim()).unwrap_or(conv);
    if sid.is_empty() {
        return Json(json!({ "sessionId": Value::Null, "empty": true }));
    }
    let tail = q.get("tail").and_then(|s| s.parse().ok()).unwrap_or(120);
    let before = q.get("before").and_then(|s| s.parse().ok()).unwrap_or(0);
    let etag = q.get("etag").map(|s| s.as_str()).unwrap_or("");
    match get_session_snapshot(sid, tail, before, etag, conv, &st.agy) {
        Some(v) => Json(v),
        None => Json(json!({ "sessionId": Value::Null, "empty": true, "error": "Conversation not found" })),
    }
}

async fn h_session_raw(Query(q): Query<HashMap<String, String>>) -> Json<Value> {
    let sid = q.get("sessionId").map(|s| s.as_str()).unwrap_or("");
    Json(get_session_raw(sid).unwrap_or_else(|| json!({ "sessionId": Value::Null, "error": "Conversation not found" })))
}

async fn h_session_artifact(Query(q): Query<HashMap<String, String>>) -> Response {
    let sid = q.get("sessionId").map(|s| s.as_str()).unwrap_or("");
    let name = q.get("name").map(|s| s.as_str()).unwrap_or("");
    let raw = q.get("raw").map(|s| s == "1").unwrap_or(false);
    match read_session_artifact(sid, name) {
        Ok(mut val) => {
            if val.get("kind").and_then(|v| v.as_str()) == Some("image") && raw {
                let path = val.get("_path").and_then(|v| v.as_str()).unwrap_or("");
                let ct = val.get("contentType").and_then(|v| v.as_str()).unwrap_or("application/octet-stream").to_string();
                match fs::read(path) {
                    Ok(buf) => Response::builder()
                        .status(StatusCode::OK)
                        .header(header::CONTENT_TYPE, ct)
                        .header(header::CACHE_CONTROL, "private, max-age=3600")
                        .body(Body::from(buf))
                        .unwrap(),
                    Err(_) => (StatusCode::NOT_FOUND, "Not found").into_response(),
                }
            } else {
                if let Some(obj) = val.as_object_mut() {
                    obj.remove("_path");
                }
                Json(val).into_response()
            }
        }
        Err((code, msg)) => json_status(code, json!({ "error": msg })),
    }
}

async fn h_session_media(Query(q): Query<HashMap<String, String>>) -> Response {
    let sid = q.get("sessionId").map(|s| s.as_str()).unwrap_or("");
    let rel = q.get("ref").map(|s| s.as_str()).unwrap_or("");
    match read_session_media(sid, rel) {
        Ok((ct, buf)) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, ct)
            .header(header::CACHE_CONTROL, "private, max-age=3600")
            .body(Body::from(buf))
            .unwrap(),
        Err((code, msg)) => json_status(code, json!({ "error": msg })),
    }
}

async fn h_session_task(Query(q): Query<HashMap<String, String>>) -> Response {
    let sid = q.get("sessionId").map(|s| s.as_str()).unwrap_or("");
    let name = q.get("name").map(|s| s.as_str()).unwrap_or("");
    match read_session_task_log(sid, name) {
        Ok(val) => Json(val).into_response(),
        Err((code, msg)) => json_status(code, json!({ "error": msg })),
    }
}

async fn h_create_session(State(st): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let (code, val) = create_session(&body, &st.bridge).await;
    json_status(code, val)
}

async fn h_send_message(State(st): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let (code, val) = send_session_message(&body, &st.bridge, &st.agy, &st.streams).await;
    json_status(code, val)
}

async fn h_btw_ask(State(st): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let question = body.get("question").and_then(|v| v.as_str()).unwrap_or("").trim();
    if question.is_empty() {
        return json_status(400, json!({ "ok": false, "error": "Question cannot be empty." }));
    }
    let cwd = body.get("cwd").and_then(|v| v.as_str()).unwrap_or("").trim();
    let conv_id = body.get("conversationId").and_then(|v| v.as_str()).unwrap_or("").trim();
    let model = body.get("model").and_then(|v| v.as_str()).unwrap_or("").trim();
    let ctx_title = body.get("contextTitle").and_then(|v| v.as_str()).unwrap_or("").trim();
    let ctx_snippet = body.get("contextSnippet").and_then(|v| v.as_str()).unwrap_or("").trim();

    let prompt_for_agy = if conv_id.is_empty() && (!ctx_title.is_empty() || !ctx_snippet.is_empty()) {
        let mut p = String::from(
            "[Parallel /btw side question — answer concisely and directly without modifying files unless explicitly asked.]\n",
        );
        if !ctx_title.is_empty() {
            p.push_str(&format!("Context conversation: {}\n", ctx_title));
        }
        if !ctx_snippet.is_empty() {
            let clipped: String = ctx_snippet.chars().take(1800).collect();
            p.push_str(&format!("Recent excerpt:\n{}\n", clipped));
        }
        p.push_str(&format!("\nQuestion: {}", question));
        p
    } else {
        question.to_string()
    };

    let (code, val) = st
        .streams
        .start_turn("btw", &prompt_for_agy, question, cwd, conv_id, model, "", "", true);
    json_status(code, val)
}

async fn h_agy_turn_get(State(st): State<Arc<AppState>>, Query(q): Query<HashMap<String, String>>) -> Response {
    let id = q.get("id").map(|s| s.trim()).unwrap_or("");
    if id.is_empty() {
        let kind = q.get("kind").map(|s| s.trim()).unwrap_or("");
        return Json(st.streams.list_runs(kind)).into_response();
    }
    let (code, val) = st.streams.get_run(id);
    json_status(code, val)
}

async fn h_agy_turn_start(State(st): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let prompt = body.get("prompt").and_then(|v| v.as_str()).unwrap_or("").trim();
    let cwd = body.get("cwd").and_then(|v| v.as_str()).unwrap_or("").trim();
    let conv_id = body.get("conversationId").and_then(|v| v.as_str()).unwrap_or("").trim();
    let model = body.get("model").and_then(|v| v.as_str()).unwrap_or("").trim();
    let mode = body.get("mode").and_then(|v| v.as_str()).unwrap_or("").trim();
    let effort = body.get("effort").and_then(|v| v.as_str()).unwrap_or("").trim();
    let attachments: Vec<String> = body
        .get("attachments")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default();
    let full_prompt = format!("{}{}", prompt, crate::brain::format_attachments_suffix(&attachments));
    let (code, val) = st
        .streams
        .start_turn("chat", full_prompt.trim(), prompt, cwd, conv_id, model, mode, effort, false);
    json_status(code, val)
}

async fn h_agy_turn_stop(State(st): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let id = body.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
    let (code, val) = st.streams.stop_run(id);
    json_status(code, val)
}

async fn h_bridge_status(State(st): State<Arc<AppState>>) -> Json<Value> {
    Json(st.bridge.status())
}

async fn h_bridge_connect(State(st): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let url = body.get("url").and_then(|v| v.as_str()).unwrap_or("");
    let tok = body.get("token").and_then(|v| v.as_str()).unwrap_or("");
    let (code, val) = st.bridge.connect(url, tok).await;
    json_status(code, val)
}

async fn h_bridge_disconnect(State(st): State<Arc<AppState>>) -> Json<Value> {
    Json(st.bridge.disconnect())
}

async fn h_bridge_autoconnect(State(st): State<Arc<AppState>>) -> Response {
    let (code, val) = st.bridge.trigger_auto_connect().await;
    json_status(code, val)
}

async fn h_agy_models(Query(q): Query<HashMap<String, String>>) -> Json<Value> {
    let force = q.get("force").map(|s| s == "1" || s == "true").unwrap_or(false);
    Json(get_agy_models(force).await)
}

async fn h_agy_server_status() -> Json<Value> {
    Json(get_agy_server_status().await)
}

async fn h_agy_server_control(Json(body): Json<Value>) -> Response {
    let action = body.get("action").and_then(|v| v.as_str()).unwrap_or("status");
    let (code, val) = control_agy_server(action).await;
    json_status(code, val)
}

async fn h_slash_commands() -> Json<Value> {
    Json(list_slash_commands())
}

async fn h_upload(Json(body): Json<Value>) -> Response {
    let name = body.get("name").and_then(|v| v.as_str()).unwrap_or("attachment");
    let mime = body.get("mimeType").and_then(|v| v.as_str()).unwrap_or("application/octet-stream");
    let b64 = body.get("dataBase64").and_then(|v| v.as_str()).unwrap_or("");
    let (code, val) = save_upload(name, mime, b64);
    json_status(code, val)
}

async fn h_upload_preview(Query(q): Query<HashMap<String, String>>) -> Response {
    let name = q.get("name").map(|s| s.as_str()).unwrap_or("");
    match read_upload_preview(name) {
        Ok((ct, buf)) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, ct)
            .header(header::CACHE_CONTROL, "private, max-age=3600")
            .body(Body::from(buf))
            .unwrap(),
        Err((code, msg)) => json_status(code, json!({ "error": msg })),
    }
}

async fn h_create_project(Json(body): Json<Value>) -> Response {
    let fp = body.get("folderPath").and_then(|v| v.as_str()).unwrap_or("");
    let create_dir = body.get("createDir").and_then(|v| v.as_bool()).unwrap_or(false);
    let (code, val) = create_project(fp, create_dir);
    json_status(code, val)
}

async fn h_pick_folder() -> Response {
    let out = tokio::task::spawn_blocking(pick_folder_native).await;
    match out {
        Ok((code, val)) => json_status(code, val),
        Err(e) => json_status(500, json!({ "ok": false, "error": e.to_string() })),
    }
}

async fn h_usage(Query(q): Query<HashMap<String, String>>) -> Json<Value> {
    let force = q.get("force").map(|s| s == "1" || s == "true").unwrap_or(false);
    Json(get_model_usage(force).await)
}

async fn h_agy_status(State(st): State<Arc<AppState>>) -> Json<Value> {
    Json(st.agy.status())
}

async fn h_agy_start(State(st): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let (code, val) = st.agy.start_session(&body);
    json_status(code, val)
}

async fn h_agy_input(State(st): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let id = body.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let text = body.get("text").and_then(|v| v.as_str()).unwrap_or("");
    let send_enter = body.get("sendEnter").and_then(|v| v.as_bool()).unwrap_or(true);
    let raw_key = body.get("rawKey").and_then(|v| v.as_str()).unwrap_or("");
    let (code, val) = st.agy.send_input(id, text, send_enter, raw_key);
    json_status(code, val)
}

async fn h_agy_output(State(st): State<Arc<AppState>>, Query(q): Query<HashMap<String, String>>) -> Response {
    let id = q.get("id").map(|s| s.as_str()).unwrap_or("");
    let since = q.get("since").and_then(|s| s.parse().ok()).unwrap_or(0);
    let (code, val) = st.agy.output(id, since);
    json_status(code, val)
}

async fn h_agy_stream(
    State(st): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let id = q.get("id").map(|s| s.as_str()).unwrap_or("");
    let Some(sess) = st.agy.get(id) else {
        return json_status(404, json!({ "error": "PTY session not found" }));
    };
    let rx = sess.subscribe();
    let stream = BroadcastStream::new(rx).filter_map(|msg| match msg {
        Ok((seq, chunk)) => Some(Ok::<Event, Infallible>(
            Event::default().data(json!({ "seq": seq, "chunk": chunk }).to_string()),
        )),
        Err(_) => None,
    });
    Sse::new(stream).keep_alive(KeepAlive::default()).into_response()
}

async fn h_agy_resize(State(st): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let id = body.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let cols = body.get("cols").and_then(|v| v.as_u64()).unwrap_or(120) as u16;
    let rows = body.get("rows").and_then(|v| v.as_u64()).unwrap_or(34) as u16;
    let (code, val) = st.agy.resize(id, cols, rows);
    json_status(code, val)
}

async fn h_agy_stop(State(st): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let id = body.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let (code, val) = st.agy.stop_session(id);
    json_status(code, val)
}

async fn h_agy_login() -> Response {
    let (code, val) = open_login_console();
    json_status(code, val)
}

fn build_router(state: Arc<AppState>) -> Router {
    let s1 = state.clone();
    Router::new()
        .route("/", get(move || { let s = s1.clone(); async move { text_resp("text/html; charset=utf-8", s.read_asset("index.html", ASSET_INDEX_HTML)) } }))
        .route("/index.html", get({ let s = state.clone(); move || { let s = s.clone(); async move { text_resp("text/html; charset=utf-8", s.read_asset("index.html", ASSET_INDEX_HTML)) } } }))
        .route("/preload.js", get(|| async { text_resp("application/javascript; charset=utf-8", STANDALONE_PRELOAD.into()) }))
        .route("/favicon.svg", get(|| async { text_resp("image/svg+xml", ASSET_LOGO_SVG.into()) }))
        .route("/manifest.webmanifest", get(|| async { text_resp("application/manifest+json; charset=utf-8", PWA_MANIFEST.into()) }))
        .route("/styles/themes.css", get({ let s = state.clone(); move || { let s = s.clone(); async move { text_resp("text/css; charset=utf-8", s.read_asset("styles/themes.css", ASSET_THEMES_CSS)) } } }))
        .route("/styles/base.css", get({ let s = state.clone(); move || { let s = s.clone(); async move { text_resp("text/css; charset=utf-8", s.read_asset("styles/base.css", ASSET_BASE_CSS)) } } }))
        .route("/js/state.js", get({ let s = state.clone(); move || { let s = s.clone(); async move { text_resp("application/javascript; charset=utf-8", s.read_asset("js/state.js", ASSET_STATE_JS)) } } }))
        .route("/js/markdown.js", get({ let s = state.clone(); move || { let s = s.clone(); async move { text_resp("application/javascript; charset=utf-8", s.read_asset("js/markdown.js", ASSET_MARKDOWN_JS)) } } }))
        .route("/js/hierarchy.js", get({ let s = state.clone(); move || { let s = s.clone(); async move { text_resp("application/javascript; charset=utf-8", s.read_asset("js/hierarchy.js", ASSET_HIERARCHY_JS)) } } }))
        .route("/js/board.js", get({ let s = state.clone(); move || { let s = s.clone(); async move { text_resp("application/javascript; charset=utf-8", s.read_asset("js/board.js", ASSET_BOARD_JS)) } } }))
        .route("/js/graph.js", get({ let s = state.clone(); move || { let s = s.clone(); async move { text_resp("application/javascript; charset=utf-8", s.read_asset("js/graph.js", ASSET_GRAPH_JS)) } } }))
        .route("/js/timeline.js", get({ let s = state.clone(); move || { let s = s.clone(); async move { text_resp("application/javascript; charset=utf-8", s.read_asset("js/timeline.js", ASSET_TIMELINE_JS)) } } }))
        .route("/js/sessions.js", get({ let s = state.clone(); move || { let s = s.clone(); async move { text_resp("application/javascript; charset=utf-8", s.read_asset("js/sessions.js", ASSET_SESSIONS_JS)) } } }))
        .route("/js/session_views.js", get({ let s = state.clone(); move || { let s = s.clone(); async move { text_resp("application/javascript; charset=utf-8", s.read_asset("js/session_views.js", ASSET_SESSION_VIEWS_JS)) } } }))
        .route("/js/agy.js", get({ let s = state.clone(); move || { let s = s.clone(); async move { text_resp("application/javascript; charset=utf-8", s.read_asset("js/agy.js", ASSET_AGY_JS)) } } }))
        .route("/js/voice.js", get({ let s = state.clone(); move || { let s = s.clone(); async move { text_resp("application/javascript; charset=utf-8", s.read_asset("js/voice.js", ASSET_VOICE_JS)) } } }))
        .route("/js/app.js", get({ let s = state.clone(); move || { let s = s.clone(); async move { text_resp("application/javascript; charset=utf-8", s.read_asset("js/app.js", ASSET_APP_JS)) } } }))
        .route("/api/health", get(h_health))
        .route("/api/swarms", get(h_swarms))
        .route("/api/swarm", get(h_swarm))
        .route("/api/swarm/messages", get(h_swarm_messages))
        .route("/api/swarm/raw", get(h_swarm_raw))
        .route("/api/frame", get(h_frame))
        .route("/api/sessions", get(h_sessions))
        .route("/api/session", get(h_session))
        .route("/api/session/raw", get(h_session_raw))
        .route("/api/session/artifact", get(h_session_artifact))
        .route("/api/session/media", get(h_session_media))
        .route("/api/session/task", get(h_session_task))
        .route("/api/sessions/create", post(h_create_session))
        .route("/api/sessions/send", post(h_send_message))
        .route("/api/bridge/status", get(h_bridge_status))
        .route("/api/bridge/connect", post(h_bridge_connect))
        .route("/api/bridge/disconnect", post(h_bridge_disconnect))
        .route("/api/bridge/autoconnect", post(h_bridge_autoconnect))
        .route("/api/agy/models", get(h_agy_models))
        .route("/api/agy/server", get(h_agy_server_status).post(h_agy_server_control))
        .route("/api/btw/ask", post(h_btw_ask))
        .route("/api/agy/turn", get(h_agy_turn_get).post(h_agy_turn_start))
        .route("/api/agy/turn/stop", post(h_agy_turn_stop))
        .route("/api/slash-commands", get(h_slash_commands))
        .route("/api/usage", get(h_usage))
        .route("/api/uploads", post(h_upload))
        .route("/api/uploads/preview", get(h_upload_preview))
        .route("/api/projects/create", post(h_create_project))
        .route("/api/pick-folder", post(h_pick_folder))
        .route("/api/agy/status", get(h_agy_status))
        .route("/api/agy/start", post(h_agy_start))
        .route("/api/agy/input", post(h_agy_input))
        .route("/api/agy/output", get(h_agy_output))
        .route("/api/agy/stream", get(h_agy_stream))
        .route("/api/agy/resize", post(h_agy_resize))
        .route("/api/agy/stop", post(h_agy_stop))
        .route("/api/agy/login", post(h_agy_login))
        .layer(DefaultBodyLimit::max(16 * 1024 * 1024))
        .layer(middleware::from_fn_with_state(state.clone(), auth_middleware))
        .with_state(state)
}

fn main() {
    let args = parse_args();
    let exposed = !is_loopback(&args.host);
    let token = if !args.token.is_empty() {
        args.token
    } else if exposed {
        let mut rnd = [0u8; 16];
        rand::thread_rng().fill_bytes(&mut rnd);
        rnd.iter().map(|b| format!("{:02x}", b)).collect()
    } else {
        String::new()
    };

    let lan_urls: Vec<String> = if exposed {
        local_ip_address::list_afinet_netifas()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|(_, ip)| match ip {
                std::net::IpAddr::V4(v4) if !v4.is_loopback() => Some(format!(
                    "http://{}:{}{}",
                    v4,
                    args.port,
                    if token.is_empty() {
                        String::new()
                    } else {
                        format!("/?access={}", urlencoding_simple(&token))
                    }
                )),
                _ => None,
            })
            .collect()
    } else {
        Vec::new()
    };

    let local_url = format!(
        "http://127.0.0.1:{}{}",
        args.port,
        if token.is_empty() {
            String::new()
        } else {
            format!("/?access={}", urlencoding_simple(&token))
        }
    );

    let agy = AgyManager::new();
    let streams = AgyStreamManager::new();
    let bridge = BridgeClient::default();
    let state = Arc::new(AppState {
        host: args.host.clone(),
        port: args.port,
        token: token.clone(),
        lan_urls: lan_urls.clone(),
        web_dir: args.web_dir,
        agy: agy.clone(),
        streams,
        bridge,
    });

    let bind_addr: SocketAddr = format!("{}:{}", args.host, args.port)
        .parse()
        .unwrap_or_else(|_| SocketAddr::from(([127, 0, 0, 1], args.port)));

    println!("[swarm-studio-rs] Running at {}", local_url);
    for u in &lan_urls {
        println!("[swarm-studio-rs] LAN URL: {}", u);
    }
    if !token.is_empty() {
        println!("[swarm-studio-rs] Access token protection ENABLED.");
    }
    println!(
        "[swarm-studio-rs] appData dirs: {}",
        find_app_data_dirs()
            .into_iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect::<Vec<_>>()
            .join(", ")
    );
    if let Some(b) = find_agy_binary() {
        println!("[swarm-studio-rs] agy ConPTY binary: {}", b.display());
    }

    if !args.no_open && !args.lan {
        tray::open_url(&local_url);
    }

    let bridge_watch_a = state.bridge.clone();
    let spawn_bridge_watcher = |b: BridgeClient| {
        tokio::spawn(async move {
            let _ = b.auto_connect_local().await;
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(4));
            let mut tick: u64 = 0;
            loop {
                interval.tick().await;
                tick = tick.wrapping_add(1);
                if !b.is_connected() && !b.is_user_disconnected() {
                    let _ = b.auto_connect_local().await;
                } else if tick % 3 == 0 && b.is_connected() && b.is_auto_connected() {
                    b.verify_or_reconnect().await;
                }
            }
        });
    };

    if args.no_tray {
        let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
        rt.block_on(async move {
            spawn_bridge_watcher(bridge_watch_a);
            let listener = tokio::net::TcpListener::bind(bind_addr).await.expect("bind port");
            let app = build_router(state);
            let agy_shutdown = agy.clone();
            axum::serve(listener, app)
                .with_graceful_shutdown(async move {
                    let _ = tokio::signal::ctrl_c().await;
                    agy_shutdown.stop_all();
                })
                .await
                .expect("server failed");
        });
    } else {
        // Spawn Tokio/Axum server on a worker thread; keep Win32 tray message loop on main thread.
        let srv_state = state.clone();
        std::thread::spawn(move || {
            let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
            rt.block_on(async move {
                spawn_bridge_watcher(bridge_watch_a);
                let listener = tokio::net::TcpListener::bind(bind_addr).await.expect("bind port");
                let app = build_router(srv_state);
                axum::serve(listener, app).await.expect("server failed");
            });
        });
        tray::run_tray_loop(local_url, lan_urls, agy);
    }
}
