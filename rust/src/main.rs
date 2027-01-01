#![recursion_limit = "256"]
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "console")]

mod agy_pty;
mod agy_stream;
mod auth;
mod brain;
mod bridge_client;
mod session_engine;
mod swarm_engine;
mod tls;
mod tray;

use agy_pty::{open_login_console, AgyManager};
use agy_stream::AgyStreamManager;
use auth::{
    client_key_from_req, extract_cookie, is_https_request, is_strict_local_request,
    render_login_html, AuthManager, SESSION_COOKIE_NAME,
};
use tls::{load_or_generate_tls, IsTls, TlsState};
use bridge_client::BridgeClient;
use axum::body::{Body, Bytes};
use axum::extract::{ConnectInfo, DefaultBodyLimit, Query, Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use brain::{
    control_agy_server, create_project, find_agy_binary, find_app_data_dirs, get_agy_models,
    get_agy_server_status, get_model_usage, list_slash_commands, pick_folder_native,
    read_upload_preview, read_workspace_file, resolve_voice_audio_path, save_upload,
    save_voice_audio, urlencoding_simple,
};
use rand::RngCore;
use serde_json::{json, Value};
use session_engine::{
    create_session, delete_session, empty_trash, get_session_raw, get_session_snapshot,
    list_sessions, read_session_artifact, read_session_media, read_session_task_log,
    restore_session, send_session_message,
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
    port: u16,
    auth: AuthManager,
    tls: Option<Arc<TlsState>>,
    bound_host: Arc<std::sync::Mutex<String>>,
    host_tx: tokio::sync::watch::Sender<String>,
    web_dir: Option<PathBuf>,
    agy: AgyManager,
    streams: AgyStreamManager,
    bridge: BridgeClient,
}

fn compute_lan_urls(port: u16, tls_enabled: bool) -> Vec<String> {
    let scheme = if tls_enabled { "https" } else { "http" };
    local_ip_address::list_afinet_netifas()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|(_, ip)| match ip {
            std::net::IpAddr::V4(v4) if !v4.is_loopback() => Some(format!("{}://{}:{}", scheme, v4, port)),
            _ => None,
        })
        .collect()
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
    host_explicit: bool,
    lan: bool,
    token: String,
    user: String,
    password: String,
    set_password: bool,
    require_local_auth: bool,
    no_tray: bool,
    no_open: bool,
    web_dir: Option<PathBuf>,
    tls_cert: Option<PathBuf>,
    tls_key: Option<PathBuf>,
    tls_hosts: Vec<String>,
}

fn parse_args() -> CliArgs {
    let env_host = std::env::var("HOST").unwrap_or_default();
    let mut out = CliArgs {
        port: std::env::var("PORT").ok().and_then(|s| s.parse().ok()).unwrap_or(4789),
        host: if env_host.is_empty() { "127.0.0.1".into() } else { env_host.clone() },
        host_explicit: !env_host.is_empty(),
        lan: false,
        token: std::env::var("SWARM_STUDIO_TOKEN").unwrap_or_default(),
        user: std::env::var("SWARM_STUDIO_USER").unwrap_or_default(),
        password: std::env::var("SWARM_STUDIO_PASSWORD").unwrap_or_default(),
        set_password: false,
        require_local_auth: false,
        no_tray: false,
        no_open: false,
        web_dir: None,
        tls_cert: None,
        tls_key: None,
        tls_hosts: Vec::new(),
    };
    let args: Vec<String> = std::env::args().collect();
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--help" | "-h" => {
                println!("Swarm Studio (Native Rust Edition)");
                println!("Usage: swarm-studio.exe [--port 4789] [--host 127.0.0.1] [--lan] [--token X] [--user U] [--password P] [--set-password] [--require-local-auth] [--tls-cert CERT --tls-key KEY] [--tls-host HOST] [--no-tray] [--no-open] [--web-dir PATH]");
                std::process::exit(0);
            }
            "--tls-cert" if i + 1 < args.len() => {
                i += 1;
                out.tls_cert = Some(PathBuf::from(&args[i]));
            }
            "--tls-key" if i + 1 < args.len() => {
                i += 1;
                out.tls_key = Some(PathBuf::from(&args[i]));
            }
            "--tls-host" if i + 1 < args.len() => {
                i += 1;
                out.tls_hosts.push(args[i].clone());
            }
            "--lan" => {
                out.lan = true;
                out.host = "0.0.0.0".into();
                out.host_explicit = true;
            }
            "--set-password" => out.set_password = true,
            "--require-local-auth" => out.require_local_auth = true,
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
                out.host_explicit = true;
            }
            "--token" if i + 1 < args.len() => {
                i += 1;
                out.token = args[i].clone();
            }
            "--user" if i + 1 < args.len() => {
                i += 1;
                out.user = args[i].clone();
            }
            "--password" if i + 1 < args.len() => {
                i += 1;
                out.password = args[i].clone();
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

async fn auth_middleware(
    State(st): State<Arc<AppState>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    req: Request,
    next: Next,
) -> Response {
    let path = req.uri().path().to_string();
    if matches!(
        path.as_str(),
        "/login"
            | "/api/auth/login"
            | "/api/auth/logout"
            | "/api/auth/status"
            | "/api/tls/ca.crt"
            | "/favicon.svg"
            | "/manifest.webmanifest"
    ) {
        return next.run(req).await;
    }

    if !st.auth.must_authenticate(peer, req.headers()) {
        return next.run(req).await;
    }

    if st.auth.authenticate_request(req.headers()).is_some() {
        return next.run(req).await;
    }

    if path.starts_with("/api/") {
        (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized", "loginRequired": true })),
        )
            .into_response()
    } else {
        let target = if path == "/" && req.uri().query().is_none() {
            "/login".to_string()
        } else {
            let full = match req.uri().query() {
                Some(q) if !q.is_empty() => format!("{}?{}", path, q),
                _ => path,
            };
            format!("/login?next={}", urlencoding_simple(&full))
        };
        Redirect::temporary(&target).into_response()
    }
}

async fn h_login_page(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    if st.auth.authenticate_request(&headers).is_some() {
        return Redirect::temporary("/").into_response();
    }
    let snap = st.auth.snapshot();
    let token_only = !snap.auth_configured && snap.has_token;
    let html = render_login_html(snap.auth_configured, token_only);
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header("X-Frame-Options", "DENY")
        .header("X-Content-Type-Options", "nosniff")
        .body(Body::from(html))
        .unwrap()
}

async fn h_tls_ca_cert(State(st): State<Arc<AppState>>) -> Response {
    let Some(ref tls) = st.tls else {
        return (StatusCode::NOT_FOUND, "TLS not enabled").into_response();
    };
    if tls.custom_cert || tls.ca_cert_pem.is_empty() {
        return (StatusCode::NOT_FOUND, "Custom certificate active; no generated Local CA").into_response();
    }
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/x-x509-ca-cert")
        .header(
            header::CONTENT_DISPOSITION,
            "attachment; filename=\"SwarmStudio-CA.crt\"",
        )
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(tls.ca_cert_pem.clone()))
        .unwrap()
}

async fn h_auth_status(
    State(st): State<Arc<AppState>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    let is_local = is_strict_local_request(peer, &headers);
    let must_auth = st.auth.must_authenticate(peer, &headers);
    let authed_user = st.auth.authenticate_request(&headers);
    let authenticated = authed_user.is_some();
    let snap = st.auth.snapshot();
    let bound_host = st.bound_host.lock().unwrap().clone();
    let tls_enabled = st.tls.is_some();
    let lan_urls = compute_lan_urls(st.port, tls_enabled);
    let mut payload = json!({
        "authSupported": true,
        "authConfigured": snap.auth_configured,
        "authRequired": must_auth,
        "authenticated": authenticated,
        "isLocal": is_local,
        "tlsEnabled": tls_enabled,
        "tlsCustomCert": st.tls.as_ref().map(|t| t.custom_cert).unwrap_or(false),
    });
    if authenticated || (is_local && !must_auth) {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("username".into(), json!(authed_user.unwrap_or(snap.username)));
            obj.insert("requireLocalAuth".into(), json!(snap.require_local_auth));
            obj.insert("listenLan".into(), json!(snap.listen_lan));
            obj.insert("boundHost".into(), json!(bound_host));
            obj.insert("port".into(), json!(st.port));
            obj.insert("lanUrls".into(), json!(lan_urls));
            obj.insert("hasToken".into(), json!(snap.has_token));
            if let Some(ref t) = st.tls {
                obj.insert("tlsSans".into(), json!(t.sans));
            }
        }
    }
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(payload.to_string()))
        .unwrap()
}

async fn h_auth_login(
    State(st): State<Arc<AppState>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    is_tls_ext: Option<axum::Extension<IsTls>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let key = client_key_from_req(peer, &headers);
    if let Err(wait_secs) = st.auth.check_rate_limit(&key) {
        return Response::builder()
            .status(StatusCode::TOO_MANY_REQUESTS)
            .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
            .header(header::CACHE_CONTROL, "no-store")
            .header("Retry-After", wait_secs.to_string())
            .body(Body::from(
                json!({
                    "ok": false,
                    "error": format!("Too many failed attempts. Try again in {}s.", wait_secs)
                })
                .to_string(),
            ))
            .unwrap();
    }

    let remember = body.get("remember").and_then(|v| v.as_bool()).unwrap_or(false);
    let is_tls = is_tls_ext.map(|e| e.0 .0).unwrap_or(false);
    let is_https = is_https_request(&headers, is_tls);
    let snap = st.auth.snapshot();

    if let Some(tok) = body.get("token").and_then(|v| v.as_str()) {
        if !tok.trim().is_empty() && st.auth.verify_api_token(tok) {
            st.auth.clear_login_failures(&key);
            let (cookie_hdr, exp) = st.auth.issue_session_cookie("token", remember, is_https);
            return Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
                .header(header::CACHE_CONTROL, "no-store")
                .header(header::SET_COOKIE, cookie_hdr)
                .body(Body::from(json!({ "ok": true, "username": "token", "expiresAt": exp }).to_string()))
                .unwrap();
        }
    }

    if !snap.auth_configured {
        return json_status(
            403,
            json!({ "ok": false, "error": "No username/password configured yet. Set one locally on http://127.0.0.1:4789." }),
        );
    }

    let username = body.get("username").and_then(|v| v.as_str()).unwrap_or("");
    let password = body.get("password").and_then(|v| v.as_str()).unwrap_or("");
    if !st.auth.verify_credentials(username, password) {
        st.auth.record_login_failure(&key);
        return json_status(401, json!({ "ok": false, "error": "Invalid username or password." }));
    }

    st.auth.clear_login_failures(&key);
    let (cookie_hdr, exp) = st.auth.issue_session_cookie(&snap.username, remember, is_https);
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::SET_COOKIE, cookie_hdr)
        .body(Body::from(
            json!({ "ok": true, "username": snap.username, "expiresAt": exp }).to_string(),
        ))
        .unwrap()
}

async fn h_auth_logout(
    State(st): State<Arc<AppState>>,
    is_tls_ext: Option<axum::Extension<IsTls>>,
    headers: HeaderMap,
) -> Response {
    if let Some(cookie_val) = extract_cookie(&headers, SESSION_COOKIE_NAME) {
        st.auth.revoke_cookie(&cookie_val);
    }
    let is_tls = is_tls_ext.map(|e| e.0 .0).unwrap_or(false);
    let clear_hdr = AuthManager::clear_session_cookie(is_https_request(&headers, is_tls));
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::SET_COOKIE, clear_hdr)
        .body(Body::from(json!({ "ok": true }).to_string()))
        .unwrap()
}

async fn h_auth_setup(
    State(st): State<Arc<AppState>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    is_tls_ext: Option<axum::Extension<IsTls>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let is_local = is_strict_local_request(peer, &headers);
    let must_auth = st.auth.must_authenticate(peer, &headers);
    let authed = st.auth.authenticate_request(&headers).is_some();
    if !((is_local && !must_auth) || authed) {
        return json_status(401, json!({ "ok": false, "error": "Unauthorized" }));
    }
    let snap = st.auth.snapshot();
    if snap.auth_configured && (!is_local || snap.require_local_auth) {
        let cur_pw = body.get("currentPassword").and_then(|v| v.as_str()).unwrap_or("");
        if !st.auth.verify_credentials(&snap.username, cur_pw) {
            return json_status(403, json!({ "ok": false, "error": "Current password is incorrect." }));
        }
    }
    let username = body.get("username").and_then(|v| v.as_str()).unwrap_or("");
    let new_pw = body
        .get("password")
        .or_else(|| body.get("newPassword"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let enable_lan_opt = body.get("enableLan").and_then(|v| v.as_bool());
    match st.auth.set_credentials(username, new_pw) {
        Ok(saved_user) => {
            if let Some(enable_lan) = enable_lan_opt {
                let _ = st.auth.update_network_settings(Some(enable_lan), None);
            }
            let updated_snap = st.auth.snapshot();
            let cur_host = st.bound_host.lock().unwrap().clone();
            let desired_host = if updated_snap.listen_lan {
                "0.0.0.0"
            } else {
                "127.0.0.1"
            }
            .to_string();
            let rebinding = desired_host != cur_host && (enable_lan_opt.is_some() || updated_snap.listen_lan);
            if rebinding {
                let tx = st.host_tx.clone();
                let next_host = desired_host.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(160)).await;
                    let _ = tx.send(next_host);
                });
            }
            let lan_urls = compute_lan_urls(st.port, st.tls.is_some());
            let is_tls = is_tls_ext.map(|e| e.0 .0).unwrap_or(false);
            let (cookie_hdr, exp) =
                st.auth.issue_session_cookie(&saved_user, true, is_https_request(&headers, is_tls));
            let mut builder = Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
                .header(header::CACHE_CONTROL, "no-store")
                .header(header::SET_COOKIE, cookie_hdr);
            if rebinding {
                builder = builder.header(header::CONNECTION, "close");
            }
            builder
                .body(Body::from(
                    json!({
                        "ok": true,
                        "username": saved_user,
                        "expiresAt": exp,
                        "listenLan": updated_snap.listen_lan,
                        "boundHost": desired_host,
                        "rebinding": rebinding,
                        "lanUrls": lan_urls,
                    })
                    .to_string(),
                ))
                .unwrap()
        }
        Err(e) => json_status(400, json!({ "ok": false, "error": e })),
    }
}

async fn h_auth_settings(
    State(st): State<Arc<AppState>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let is_local = is_strict_local_request(peer, &headers);
    let must_auth = st.auth.must_authenticate(peer, &headers);
    let authed = st.auth.authenticate_request(&headers).is_some();
    if !((is_local && !must_auth) || authed) {
        return json_status(401, json!({ "ok": false, "error": "Unauthorized" }));
    }
    let listen_lan = body.get("listenLan").and_then(|v| v.as_bool());
    let require_local = body.get("requireLocalAuth").and_then(|v| v.as_bool());
    match st.auth.update_network_settings(listen_lan, require_local) {
        Ok(snap) => {
            let cur_host = st.bound_host.lock().unwrap().clone();
            let desired_host = if snap.listen_lan { "0.0.0.0" } else { "127.0.0.1" }.to_string();
            let rebinding = listen_lan.is_some() && desired_host != cur_host;
            if rebinding {
                let tx = st.host_tx.clone();
                let next_host = desired_host.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(160)).await;
                    let _ = tx.send(next_host);
                });
            }
            let lan_urls = compute_lan_urls(st.port, st.tls.is_some());
            let payload = json!({
                "ok": true,
                "listenLan": snap.listen_lan,
                "requireLocalAuth": snap.require_local_auth,
                "boundHost": desired_host,
                "rebinding": rebinding,
                "lanUrls": lan_urls,
            });
            let mut builder = Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
                .header(header::CACHE_CONTROL, "no-store");
            if rebinding {
                builder = builder.header(header::CONNECTION, "close");
            }
            builder.body(Body::from(payload.to_string())).unwrap()
        }
        Err(e) => json_status(400, json!({ "ok": false, "error": e })),
    }
}

async fn h_auth_revoke_all(
    State(st): State<Arc<AppState>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    is_tls_ext: Option<axum::Extension<IsTls>>,
    headers: HeaderMap,
) -> Response {
    let is_local = is_strict_local_request(peer, &headers);
    let must_auth = st.auth.must_authenticate(peer, &headers);
    let authed = st.auth.authenticate_request(&headers).is_some();
    if !((is_local && !must_auth) || authed) {
        return json_status(401, json!({ "ok": false, "error": "Unauthorized" }));
    }
    match st.auth.revoke_all_sessions() {
        Ok(()) => {
            let is_tls = is_tls_ext.map(|e| e.0 .0).unwrap_or(false);
            let clear_hdr = AuthManager::clear_session_cookie(is_https_request(&headers, is_tls));
            Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
                .header(header::CACHE_CONTROL, "no-store")
                .header(header::SET_COOKIE, clear_hdr)
                .body(Body::from(json!({ "ok": true }).to_string()))
                .unwrap()
        }
        Err(e) => json_status(500, json!({ "ok": false, "error": e })),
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
    let auth_snap = st.auth.snapshot();
    let bound_host = st.bound_host.lock().unwrap().clone();
    let tls_enabled = st.tls.is_some();
    let lan_urls = compute_lan_urls(st.port, tls_enabled);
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
        "host": bound_host,
        "boundHost": bound_host,
        "port": st.port,
        "lanUrls": lan_urls,
        "tlsEnabled": tls_enabled,
        "tlsSans": st.tls.as_ref().map(|t| t.sans.clone()).unwrap_or_default(),
        "authSupported": true,
        "authConfigured": auth_snap.auth_configured,
        "listenLan": auth_snap.listen_lan,
        "requireLocalAuth": auth_snap.require_local_auth,
        "authRequired": auth_snap.auth_configured || auth_snap.has_token,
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

async fn h_delete_session(State(st): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let (code, val) = delete_session(&body, &st.bridge, &st.agy).await;
    json_status(code, val)
}

async fn h_restore_session(State(st): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let (code, val) = restore_session(&body, &st.bridge).await;
    json_status(code, val)
}

async fn h_empty_trash(State(st): State<Arc<AppState>>) -> Response {
    let (code, val) = empty_trash(&st.bridge, &st.agy).await;
    json_status(code, val)
}

async fn h_btw_ask(State(st): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let question = body.get("question").and_then(|v| v.as_str()).unwrap_or("").trim();
    if question.is_empty() {
        return json_status(400, json!({ "ok": false, "error": "Question cannot be empty." }));
    }
    let raw_cwd = body.get("cwd").and_then(|v| v.as_str()).unwrap_or("").trim();
    let conv_id = body.get("conversationId").and_then(|v| v.as_str()).unwrap_or("").trim();
    let resolved_cwd = if raw_cwd.is_empty() && !conv_id.is_empty() {
        brain::get_cached_conv_meta(conv_id)
            .map(|m| brain::get_cached_project(&m.project_id).workspace_path)
            .unwrap_or_default()
    } else {
        raw_cwd.to_string()
    };
    let cwd = resolved_cwd.as_str();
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

async fn h_file_preview(Query(q): Query<HashMap<String, String>>) -> Response {
    let raw_ref = q
        .get("uri")
        .or_else(|| q.get("path"))
        .map(|s| s.as_str())
        .unwrap_or("");
    let raw = q.get("raw").map(|s| s == "1" || s == "true").unwrap_or(false);
    match read_workspace_file(raw_ref) {
        Ok(mut val) => {
            if val.get("kind").and_then(|v| v.as_str()) == Some("image") && raw {
                let path = val.get("_path").and_then(|v| v.as_str()).unwrap_or("");
                let ct = val
                    .get("contentType")
                    .and_then(|v| v.as_str())
                    .unwrap_or("application/octet-stream")
                    .to_string();
                match fs::read(path) {
                    Ok(buf) => Response::builder()
                        .status(StatusCode::OK)
                        .header(header::CONTENT_TYPE, ct)
                        .header(header::CACHE_CONTROL, "private, max-age=300")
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

async fn h_voice_audio(body: Bytes) -> Response {
    let (code, val) = save_voice_audio(&body);
    json_status(code, val)
}

async fn h_voice_chat(State(st): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let message = body.get("message").and_then(|v| v.as_str()).unwrap_or("").trim();
    let audio_id = body.get("audioId").and_then(|v| v.as_str()).unwrap_or("").trim();
    if message.is_empty() && audio_id.is_empty() {
        return json_status(400, json!({ "ok": false, "error": "Message or audioId is required." }));
    }
    let resolved_audio = if !audio_id.is_empty() {
        match resolve_voice_audio_path(audio_id) {
            Some(pair) => Some(pair),
            None => {
                return json_status(400, json!({ "ok": false, "error": "Invalid or expired audioId." }));
            }
        }
    } else {
        None
    };
    let audio_dir_str = resolved_audio
        .as_ref()
        .map(|(dir, _)| dir.to_string_lossy().to_string())
        .unwrap_or_default();
    let audio_path_str = resolved_audio
        .as_ref()
        .map(|(_, path)| path.to_string_lossy().to_string())
        .unwrap_or_default();
    let raw_cwd = body.get("cwd").and_then(|v| v.as_str()).unwrap_or("").trim();
    let conv_id = body.get("conversationId").and_then(|v| v.as_str()).unwrap_or("").trim();
    let resolved_cwd = if raw_cwd.is_empty() && !conv_id.is_empty() {
        brain::get_cached_conv_meta(conv_id)
            .map(|m| brain::get_cached_project(&m.project_id).workspace_path)
            .unwrap_or_default()
    } else {
        raw_cwd.to_string()
    };
    let cwd = resolved_cwd.as_str();
    let raw_model = body.get("model").and_then(|v| v.as_str()).unwrap_or("").trim();
    let model = if raw_model.is_empty() { "flash" } else { raw_model };
    let raw_mode = body.get("mode").and_then(|v| v.as_str()).unwrap_or("").trim();
    let mode = if matches!(raw_mode, "auto" | "accept-edits" | "plan") {
        raw_mode
    } else {
        "auto"
    };
    let effort = "";
    let lang = body.get("lang").and_then(|v| v.as_str()).unwrap_or("tr-TR").trim();
    let ctx_title = body.get("contextTitle").and_then(|v| v.as_str()).unwrap_or("").trim();
    let ctx_snippet = body.get("contextSnippet").and_then(|v| v.as_str()).unwrap_or("").trim();
    let proj_name = body.get("projectName").and_then(|v| v.as_str()).unwrap_or("").trim();
    let active_chat_title = body
        .get("activeChatTitle")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or(ctx_title);
    let active_chat_project = body
        .get("activeChatProject")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or(proj_name);
    let available_projects: String = match body.get("availableProjects") {
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .take(30)
            .collect::<Vec<_>>()
            .join(", "),
        Some(Value::String(s)) => s.trim().chars().take(400).collect(),
        _ => String::new(),
    };
    let bridge_on = body
        .get("bridgeConnected")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let pty_on = body
        .get("agyPtyAvailable")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let tracked_tasks_vec: Vec<String> = match body.get("trackedTasks") {
        Some(Value::Array(arr)) => arr
            .iter()
            .take(5)
            .filter_map(|item| {
                let obj = item.as_object()?;
                let title = obj.get("title").and_then(|v| v.as_str()).unwrap_or("").trim();
                let project = obj.get("project").and_then(|v| v.as_str()).unwrap_or("General").trim();
                let status = obj.get("status").and_then(|v| v.as_str()).unwrap_or("watching").trim();
                let progress = obj.get("progress").and_then(|v| v.as_str()).unwrap_or("").trim();
                let focus = obj.get("focus").and_then(|v| v.as_str()).unwrap_or("").trim();
                let summary: String = obj
                    .get("summary")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .chars()
                    .take(180)
                    .collect();
                let elapsed = obj.get("elapsedSec").and_then(|v| v.as_i64()).unwrap_or(0);
                if title.is_empty() && project.is_empty() {
                    return None;
                }
                let mut parts = vec![format!("[{}] {} ({})", project, title, status)];
                if !progress.is_empty() {
                    parts.push(progress.to_string());
                }
                if elapsed > 0 {
                    parts.push(format!("{}s", elapsed));
                }
                if !focus.is_empty() {
                    let fc: String = focus.chars().take(80).collect();
                    parts.push(format!("focus: {}", fc));
                }
                if !summary.is_empty() {
                    parts.push(format!("summary: {}", summary));
                }
                Some(parts.join(" · "))
            })
            .collect(),
        _ => Vec::new(),
    };
    let tracked_summary = tracked_tasks_vec.join("\n");
    let tracked_compact = tracked_tasks_vec.join(" ; ").replace('"', "'");

    let is_tr = lang.to_ascii_lowercase().starts_with("tr");
    let bridge_lbl = if bridge_on { "on" } else { "off" };
    let pty_lbl = if pty_on { "on" } else { "off" };
    let action_spec = r#"[[SS_ACTION:{"type":"create_task"|"send_current"|"start_swarm"|"open_pty","project":"<projectName>","title":"<short title>","prompt":"<full detailed task prompt>"}]]"#;

    let prompt_for_agy = if conv_id.is_empty() {
        let mut p = if mode == "plan" {
            if is_tr {
                format!(
                    "[Swarm Studio Canlı Sesli Asistan — Salt okunur sesli sohbet modundasın. Kısa, doğal, konuşma diline uygun Türkçe yanıt ver (genellikle 1-3 kısa cümle). Markdown tablosu veya uzun kod bloğu kullanma. Dosya değiştirme veya run_command çalıştırma. Kullanıcı mesajı tarayıcı ses tanımadan (Web Speech STT) gelir; noktalama eksik olabilir ve teknik kelimeler/proje adları fonetik hata içerebilir (örn. 'agy PTT'/'ege ptt' = 'agy PTY', 'sivorm' = 'swarm'). Gerçek niyeti bağlamdan çıkar; cümle yarıda kesilmiş görünüyorsa veya gerçekten belirsizse yanlış tahmin etmek yerine 1 kısa açıklayıcı soru sor. ÖNEMLİ: Swarm Studio, Canlı Sohbet'ten başlatılan her görevi arka planda otomatik takip eder ve görev bittiğinde, soru sorduğunda veya hata aldığında bu sesli kanala görsel kart, özet ve sesli bildirim düşürür; ASLA 'bildirim düşmez', 'otomatik takip edemem' veya 'bittiğinde haber veremem' deme. Kullanıcı bir iş/görev başlatmanı, mevcut sohbete yazmanı, /swarm çalıştırmanı veya agy PTY açmanı isterse ASLA 'yapamıyorum'/'açamıyorum'/'aktaramıyorum' deme: 1 kısa onay cümlesi yaz ve son satıra tek başına şu aksiyon etiketini ekle (arayüz kullanıcı onayına sunacaktır):\n{}]\n",
                    action_spec
                )
            } else {
                format!(
                    "[Swarm Studio Live Voice Assistant — Read-only spoken conversation mode. Reply concisely in 1-3 plain English sentences. Avoid markdown tables or long code blocks. Do not edit files or run commands. User input comes from browser speech recognition (Web Speech STT), so punctuation may be missing and technical words/project names may have phonetic errors (e.g. 'agy PTT' = 'agy PTY', 'sivorm' = 'swarm'). Infer intent from context; if an utterance seems cut off or genuinely ambiguous before executing an action, ask 1 short clarifying question instead of guessing wrong. IMPORTANT: Swarm Studio automatically tracks every task dispatched from Live Voice Chat in the background and pushes a visual card, summary, and spoken TTS notification here when it finishes, asks a question, or errors; NEVER claim 'notifications won't arrive here' or 'I cannot track tasks automatically'. If the user asks to execute/start a task, message the active chat, launch /swarm, or open agy PTY, NEVER refuse: write 1 short confirmation sentence and append this exact action tag on its own final line (the UI will ask user confirmation):\n{}]\n",
                    action_spec
                )
            }
        } else if is_tr {
            format!(
                "[Swarm Studio Canlı Sesli Asistan — Kullanıcıyla karşılıklı sesli konuşuyorsun ve Swarm Studio Eylem Köprüsü'ne bağlısın. Normal soruları, görüş veya önerileri verilen bağlamdan (gerekirse read_file ile) 1-3 kısa, doğal Türkçe cümleyle yanıtla; markdown tablosu veya uzun kod bloğu kullanma. Kullanıcı mesajı tarayıcı ses tanımadan (Web Speech STT) gelir; noktalama eksik olabilir ve teknik kelimeler/proje adları fonetik hata içerebilir (örn. 'agy PTT'/'ege ptt' = 'agy PTY', 'sivorm' = 'swarm'). Gerçek niyeti bağlamdan çıkar; cümle yarıda kesilmiş görünüyorsa veya gerçekten belirsizse görev başlatmadan önce 1 kısa açıklayıcı soru sor. ÖNEMLİ: Bu canlı sesli sohbet kanalında terminal onayı olmadığı için ASLA run_command (git, cargo, npm, php vb.) ÇAĞIRMA — izin reddi turu iptal eder. Basit tek dosya düzenlemesini read_file/edit_file/write_file ile yapabilirsin. Swarm Studio, buradan başlatılan her görevi arka planda otomatik takip eder ve görev tamamlandığında, soru sorduğunda veya hata aldığında bu sesli kanala kart, özet ve sesli bildirim (TTS) düşürür; ASLA 'bildirim düşmez' veya 'otomatik takip edemem' DEME. Takip edilen görev verisi verilmişse durum/sonuç sorularını doğrudan oradan yanıtla. Kullanıcı çok adımlı iş, test/build/git/shell gerektiren görev, 'hepsini yap', 'yeni görev başlat', 'sohbete gönder', 'swarm başlat' veya 'agy PTY aç' derse ASLA 'yapamıyorum'/'terminal erişimim yok'/'aktaramıyorum'/'açamıyorum' DEME: tüm gereksinimleri detaylı prompt olarak sentezle, 1 kısa onay cümlesi yaz ve EN SON satıra tek başına şu aksiyon etiketini ekle:\n{}\nTür seçimi: yeni iş -> create_task, aktif sohbete devam -> send_current, paralel swarm -> start_swarm, etkileşimli terminal -> open_pty. Etiket dışında JSON yazma.]\n",
                action_spec
            )
        } else {
            format!(
                "[Swarm Studio Live Voice Assistant — You are in a real-time spoken conversation connected to the Swarm Studio Action Bridge. Answer normal questions/suggestions from context (or read_file) in 1-3 concise plain English sentences; avoid markdown tables or long code blocks. User input comes from browser speech recognition (Web Speech STT), so punctuation may be missing and technical terms/project names may have phonetic errors (e.g. 'agy PTT' = 'agy PTY', 'sivorm' = 'swarm'). Infer intent from context; if an utterance appears cut off or genuinely ambiguous before executing a task, ask 1 short clarifying question instead of guessing wrong. IMPORTANT: NEVER call run_command (git, cargo, npm, php, shell) in this headless voice turn — permission denial aborts the turn. You may handle simple single-file edits with read_file/edit_file/write_file. Swarm Studio automatically tracks every task dispatched from Live Voice Chat in the background and pushes a visual card, summary, and spoken TTS alert here when it finishes, asks a question, or errors; NEVER claim 'notifications won't arrive here' or 'I cannot track tasks automatically'. When tracked task data is provided below, answer progress/result questions directly from it. Whenever the user asks to perform multi-step work, anything needing shell/tests/git/build, 'do all of them', 'start a task', 'send to the chat', 'start swarm', or 'open agy PTY', NEVER refuse ('I can't', 'no terminal access', 'can't open PTY'): synthesize the complete task prompt, write 1 short spoken confirmation sentence, and append this exact tag on its own final line:\n{}\nAction types: new task -> create_task, active chat -> send_current, swarm -> start_swarm, interactive terminal -> open_pty. Output no raw JSON outside the tag.]\n",
                action_spec
            )
        };
        if !active_chat_project.is_empty() {
            p.push_str(&format!("Active project: {}\n", active_chat_project));
        }
        if !active_chat_title.is_empty() {
            p.push_str(&format!("Active conversation: {}\n", active_chat_title));
        }
        if !available_projects.is_empty() {
            p.push_str(&format!("Available projects: {}\n", available_projects));
        }
        p.push_str(&format!(
            "Bridge: {} | agy PTY: {}\n",
            bridge_lbl, pty_lbl
        ));
        if !tracked_summary.is_empty() {
            p.push_str(&format!("Tracked tasks:\n{}\n", tracked_summary));
        }
        if !ctx_snippet.is_empty() {
            let clipped: String = ctx_snippet.chars().take(2200).collect();
            p.push_str(&format!("Recent excerpt:\n{}\n", clipped));
        }
        if !audio_path_str.is_empty() {
            if is_tr {
                p.push_str(&format!(
                    "\nAudio: Önce read_file ile {} dosyasını açıp kullanıcının gerçek sesini doğrudan dinle. Yanıtının İLK satırına tek başına [[SS_HEARD:<kullanıcının söylediği tam ve temiz Türkçe metin>]] yaz; sonraki satırlarda 1-3 kısa, doğal Türkçe cümleyle yanıtla (gerekirse en son satıra [[SS_ACTION:{{...}}]] ekle).",
                    audio_path_str
                ));
            } else {
                p.push_str(&format!(
                    "\nAudio: First call read_file on {} to listen directly to the user's voice. Put [[SS_HEARD:<exact clean verbatim transcription>]] on the VERY FIRST LINE, then reply naturally in 1-3 concise sentences on the following lines (and append [[SS_ACTION:{{...}}]] on its own final line if needed).",
                    audio_path_str
                ));
            }
        } else {
            p.push_str(&format!("\nUser: {}", message));
        }
        p
    } else {
        let mut meta = format!(
            "[Swarm Studio Voice Bridge | activeChat=\"{}\" | project=\"{}\"",
            active_chat_title.replace('"', "'"),
            active_chat_project.replace('"', "'")
        );
        if !available_projects.is_empty() {
            meta.push_str(&format!(" | projects={}", available_projects));
        }
        if !tracked_compact.is_empty() {
            meta.push_str(&format!(" | tracked={}", tracked_compact));
        }
        if !audio_path_str.is_empty() {
            meta.push_str(&format!(
                " | bridge={} | pty={} — Swarm Studio auto-tracks dispatched tasks in the background and pushes completion/question/error notifications + TTS to this voice channel; NEVER say 'bildirim düşmez'/'otomatik takip edemem'/'notifications won't arrive here'. Answer progress questions directly from tracked data. Never call run_command and never refuse dispatch/shell/PTY requests. First call read_file on {} to listen directly to the user's voice. Put [[SS_HEARD:<exact clean transcription>]] on the VERY FIRST LINE, then reply concisely on the next lines (append {} on its own final line for multi-step/shell/dispatch/swarm/PTY requests).]\nAudio: {}",
                bridge_lbl, pty_lbl, audio_path_str, action_spec, audio_path_str
            ));
        } else {
            meta.push_str(&format!(
                " | bridge={} | pty={} — User text may come from noisy STT without punctuation; infer intended technical terms/project names from context, and if genuinely ambiguous or cut off, ask 1 short clarifying question instead of guessing wrong. Swarm Studio auto-tracks dispatched tasks in the background and pushes completion/question/error notifications + TTS to this voice channel; NEVER say 'bildirim düşmez'/'otomatik takip edemem'/'notifications won't arrive here'. Answer progress questions directly from tracked data. Never call run_command and never refuse dispatch/shell/PTY requests ('yapamıyorum'/'açamıyorum'/'aktaramıyorum'). For multi-step, shell, dispatch, swarm, or PTY requests, reply with 1 short spoken confirmation sentence and append {} on its own final line.]\nUser: {}",
                bridge_lbl, pty_lbl, action_spec, message
            ));
        }
        meta
    };

    let display_prompt = if !message.is_empty() {
        message
    } else if is_tr {
        "🎙️ Sesli mesaj"
    } else {
        "🎙️ Voice message"
    };
    let extra_dirs: Vec<&str> = if audio_dir_str.is_empty() {
        Vec::new()
    } else {
        vec![audio_dir_str.as_str()]
    };
    let (code, val) = st.streams.start_turn_with_dirs(
        "voice",
        &prompt_for_agy,
        display_prompt,
        cwd,
        conv_id,
        model,
        mode,
        effort,
        true,
        &extra_dirs,
    );
    json_status(code, val)
}

async fn h_agy_turn_get(State(st): State<Arc<AppState>>, Query(q): Query<HashMap<String, String>>) -> Response {
    let id = q.get("id").map(|s| s.trim()).unwrap_or("");
    if id.is_empty() {
        let kind = q.get("kind").map(|s| s.trim()).unwrap_or("");
        return Json(st.streams.list_runs(kind)).into_response();
    }
    let (code, mut val) = st.streams.get_run(id);
    if code == 200 {
        let cid = val
            .get("run")
            .and_then(|r| r.get("conversationId"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let started_at = val
            .get("run")
            .and_then(|r| r.get("startedAt"))
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        if !cid.is_empty() {
            let trace = session_engine::summarize_turn_disk_steps(&cid, started_at);
            if let Some(run_obj) = val.get_mut("run").and_then(|r| r.as_object_mut()) {
                run_obj.insert("diskTrace".into(), trace);
            }
        }
    }
    json_status(code, val)
}

async fn h_agy_turn_start(State(st): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let prompt = body.get("prompt").and_then(|v| v.as_str()).unwrap_or("").trim();
    let raw_cwd = body.get("cwd").and_then(|v| v.as_str()).unwrap_or("").trim();
    let conv_id = body.get("conversationId").and_then(|v| v.as_str()).unwrap_or("").trim();
    let resolved_cwd = if raw_cwd.is_empty() && !conv_id.is_empty() {
        brain::get_cached_conv_meta(conv_id)
            .map(|m| brain::get_cached_project(&m.project_id).workspace_path)
            .unwrap_or_default()
    } else {
        raw_cwd.to_string()
    };
    let cwd = resolved_cwd.as_str();
    let model = body.get("model").and_then(|v| v.as_str()).unwrap_or("").trim();
    let raw_mode = body.get("mode").and_then(|v| v.as_str()).unwrap_or("").trim();
    let mode = if raw_mode.is_empty() { "auto" } else { raw_mode };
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
        .route("/login", get(h_login_page))
        .route("/api/tls/ca.crt", get(h_tls_ca_cert))
        .route("/api/auth/status", get(h_auth_status))
        .route("/api/auth/login", post(h_auth_login))
        .route("/api/auth/logout", post(h_auth_logout))
        .route("/api/auth/setup", post(h_auth_setup))
        .route("/api/auth/settings", post(h_auth_settings))
        .route("/api/auth/revoke-all", post(h_auth_revoke_all))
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
        .route("/api/sessions/delete", post(h_delete_session))
        .route("/api/sessions/restore", post(h_restore_session))
        .route("/api/sessions/trash/empty", post(h_empty_trash))
        .route("/api/bridge/status", get(h_bridge_status))
        .route("/api/bridge/connect", post(h_bridge_connect))
        .route("/api/bridge/disconnect", post(h_bridge_disconnect))
        .route("/api/bridge/autoconnect", post(h_bridge_autoconnect))
        .route("/api/agy/models", get(h_agy_models))
        .route("/api/agy/server", get(h_agy_server_status).post(h_agy_server_control))
        .route("/api/btw/ask", post(h_btw_ask))
        .route("/api/voice/audio", post(h_voice_audio))
        .route("/api/voice/chat", post(h_voice_chat))
        .route("/api/file/preview", get(h_file_preview))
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

async fn serve_hyper_connection<S>(
    io: S,
    app: Router,
    peer: SocketAddr,
    is_tls: bool,
) where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    use tower::ServiceExt as _;
    let io = hyper_util::rt::TokioIo::new(io);
    let svc = hyper::service::service_fn(move |mut req: hyper::Request<hyper::body::Incoming>| {
        let app = app.clone();
        async move {
            req.extensions_mut().insert(ConnectInfo(peer));
            req.extensions_mut().insert(IsTls(is_tls));
            let axum_req = req.map(Body::new);
            app.oneshot(axum_req).await
        }
    });
    let _ = hyper::server::conn::http1::Builder::new()
        .keep_alive(true)
        .serve_connection(io, svc)
        .await;
}

async fn run_dynamic_server(
    state: Arc<AppState>,
    mut host_rx: tokio::sync::watch::Receiver<String>,
    agy_shutdown: AgyManager,
    allow_ctrl_c: bool,
) {
    let mut current_host = host_rx.borrow().clone();
    loop {
        let bind_addr: SocketAddr = format!("{}:{}", current_host, state.port)
            .parse()
            .unwrap_or_else(|_| SocketAddr::from(([127, 0, 0, 1], state.port)));

        let mut listener_opt = None;
        for attempt in 0..5 {
            match tokio::net::TcpListener::bind(bind_addr).await {
                Ok(l) => {
                    listener_opt = Some(l);
                    break;
                }
                Err(e) => {
                    eprintln!(
                        "[swarm-studio-rs] Bind {} failed (attempt {}): {}",
                        bind_addr,
                        attempt + 1,
                        e
                    );
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                }
            }
        }
        let listener = match listener_opt {
            Some(l) => l,
            None if current_host != "127.0.0.1" => {
                eprintln!("[swarm-studio-rs] Falling back to 127.0.0.1:{}", state.port);
                current_host = "127.0.0.1".into();
                *state.bound_host.lock().unwrap() = current_host.clone();
                match tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], state.port))).await {
                    Ok(l) => l,
                    Err(e) => panic!("Fallback bind failed: {}", e),
                }
            }
            None => panic!("Failed to bind {}:{}", current_host, state.port),
        };
        *state.bound_host.lock().unwrap() = current_host.clone();
        println!(
            "[swarm-studio-rs] Listening on http{}://{}:{}",
            if state.tls.is_some() { "(s)" } else { "" },
            current_host,
            state.port
        );

        let app = build_router(state.clone());
        let tls_opt = state.tls.clone();
        let mut exit_now = false;

        loop {
            let accept_res = if allow_ctrl_c {
                tokio::select! {
                    r = listener.accept() => Some(r),
                    _ = tokio::signal::ctrl_c() => {
                        exit_now = true;
                        None
                    }
                    changed = host_rx.changed() => {
                        if changed.is_ok() {
                            current_host = host_rx.borrow().clone();
                        } else {
                            exit_now = true;
                        }
                        None
                    }
                }
            } else {
                tokio::select! {
                    r = listener.accept() => Some(r),
                    changed = host_rx.changed() => {
                        if changed.is_ok() {
                            current_host = host_rx.borrow().clone();
                        } else {
                            exit_now = true;
                        }
                        None
                    }
                }
            };

            let Some(Ok((stream, peer))) = accept_res else {
                if accept_res.is_none() {
                    break;
                }
                continue;
            };

            let app_c = app.clone();
            let tls_c = tls_opt.clone();
            tokio::spawn(async move {
                let _ = stream.set_nodelay(true);
                let mut first = [0u8; 1];
                let peek_res = tokio::time::timeout(
                    std::time::Duration::from_secs(5),
                    stream.peek(&mut first),
                )
                .await;
                let looks_tls = matches!(peek_res, Ok(Ok(n)) if n >= 1 && first[0] == 0x16);
                if looks_tls {
                    if let Some(ref tls) = tls_c {
                        if let Ok(Ok(tls_stream)) = tokio::time::timeout(
                            std::time::Duration::from_secs(10),
                            tls.acceptor.accept(stream),
                        )
                        .await
                        {
                            serve_hyper_connection(tls_stream, app_c, peer, true).await;
                        }
                        return;
                    }
                }
                serve_hyper_connection(stream, app_c, peer, false).await;
            });
        }

        drop(listener);
        if exit_now {
            agy_shutdown.stop_all();
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    }
}

fn main() {
    let args = parse_args();
    let auth = AuthManager::load_or_init(args.token.clone());

    if !args.password.is_empty() {
        let user = if !args.user.trim().is_empty() {
            args.user.clone()
        } else {
            let existing = auth.snapshot().username;
            if existing.is_empty() { "admin".into() } else { existing }
        };
        if let Err(e) = auth.set_credentials(&user, &args.password) {
            eprintln!("[swarm-studio-rs] Failed to set credentials: {}", e);
            std::process::exit(1);
        }
        println!("[swarm-studio-rs] Login credentials updated for user '{}'.", user.trim());
    }
    if args.require_local_auth {
        if let Err(e) = auth.update_network_settings(None, Some(true)) {
            eprintln!("[swarm-studio-rs] Failed to enable require-local-auth: {}", e);
            std::process::exit(1);
        }
    }
    if args.set_password {
        if args.password.is_empty() {
            eprintln!("[swarm-studio-rs] --set-password requires --password <PASS> (and optional --user <NAME>).");
            std::process::exit(1);
        }
        std::process::exit(0);
    }

    let snap = auth.snapshot();
    let initial_host = if args.host_explicit {
        args.host.clone()
    } else if snap.listen_lan {
        "0.0.0.0".into()
    } else {
        "127.0.0.1".into()
    };

    let exposed = !is_loopback(&initial_host);
    if args.lan && !auth.is_configured() && !auth.has_token() {
        let mut rnd = [0u8; 16];
        rand::thread_rng().fill_bytes(&mut rnd);
        let bootstrap: String = rnd.iter().map(|b| format!("{:02x}", b)).collect();
        auth.set_cli_token(bootstrap.clone());
        println!("[swarm-studio-rs] External access bootstrap token (set a password in UI to replace): {}", bootstrap);
    }

    let tls_state = match load_or_generate_tls(
        args.tls_cert.as_deref(),
        args.tls_key.as_deref(),
        &args.tls_hosts,
    ) {
        Ok(ts) => {
            println!(
                "[swarm-studio-rs] HTTPS/TLS ready on same port (SANs: {})",
                ts.sans.join(", ")
            );
            Some(Arc::new(ts))
        }
        Err(e) => {
            eprintln!("[swarm-studio-rs] TLS init failed (continuing HTTP-only): {}", e);
            None
        }
    };

    let lan_urls = compute_lan_urls(args.port, tls_state.is_some());
    let local_url = format!("http://127.0.0.1:{}", args.port);
    let (host_tx, host_rx) = tokio::sync::watch::channel(initial_host.clone());

    let agy = AgyManager::new();
    let streams = AgyStreamManager::new();
    let bridge = BridgeClient::default();
    let state = Arc::new(AppState {
        port: args.port,
        auth,
        tls: tls_state,
        bound_host: Arc::new(std::sync::Mutex::new(initial_host.clone())),
        host_tx,
        web_dir: args.web_dir,
        agy: agy.clone(),
        streams,
        bridge,
    });

    println!("[swarm-studio-rs] Running at {}", local_url);
    if exposed || state.auth.snapshot().listen_lan {
        for u in &lan_urls {
            println!("[swarm-studio-rs] LAN URL: {}", u);
        }
    }
    let final_snap = state.auth.snapshot();
    if final_snap.auth_configured {
        println!(
            "[swarm-studio-rs] Login auth enabled (user: '{}', localAuth: {}).",
            final_snap.username, final_snap.require_local_auth
        );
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
            run_dynamic_server(state, host_rx, agy, true).await;
        });
    } else {
        // Spawn Tokio/Axum server on a worker thread; keep Win32 tray message loop on main thread.
        let srv_state = state.clone();
        let srv_agy = agy.clone();
        std::thread::spawn(move || {
            let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
            rt.block_on(async move {
                spawn_bridge_watcher(bridge_watch_a);
                run_dynamic_server(srv_state, host_rx, srv_agy, false).await;
            });
        });
        tray::run_tray_loop(local_url, lan_urls, agy);
    }
}
