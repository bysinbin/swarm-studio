use crate::brain::find_app_data_dirs;
use axum::http::{header, HeaderMap};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use chrono::Utc;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

const DEFAULT_PBKDF2_ITERS: u32 = 120_000;
const FAIL_WINDOW_SECS: i64 = 5 * 60;
const MAX_FAILS_SHORT_LOCK: u32 = 5;
const MAX_FAILS_LONG_LOCK: u32 = 8;
const SHORT_LOCK_SECS: i64 = 60;
const LONG_LOCK_SECS: i64 = 300;
const MAX_TRACKED_ENTRIES: usize = 2048;

pub const SESSION_COOKIE_NAME: &str = "ss_session";
pub const LEGACY_COOKIE_NAME: &str = "ss_auth";

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.is_empty() || a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push_str(&format!("{:02x}", b));
    }
    out
}

pub fn hex_decode(s: &str) -> Option<Vec<u8>> {
    let clean = s.trim();
    if clean.is_empty() || clean.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(clean.len() / 2);
    let bytes = clean.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let pair = std::str::from_utf8(&bytes[i..i + 2]).ok()?;
        let val = u8::from_str_radix(pair, 16).ok()?;
        out.push(val);
        i += 2;
    }
    Some(out)
}

pub fn random_hex(n_bytes: usize) -> String {
    let mut buf = vec![0u8; n_bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex_encode(&buf)
}

fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(data);
    let res = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&res);
    out
}

pub fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    const BLOCK_SIZE: usize = 64;
    let mut k_pad = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let hashed = sha256_bytes(key);
        k_pad[..32].copy_from_slice(&hashed);
    } else {
        k_pad[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; BLOCK_SIZE];
    let mut opad = [0x5cu8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] ^= k_pad[i];
        opad[i] ^= k_pad[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_digest);
    let outer_digest = outer.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&outer_digest);
    out
}

pub fn pbkdf2_hmac_sha256(password: &[u8], salt: &[u8], iterations: u32) -> [u8; 32] {
    let iters = iterations.max(1);
    let mut salt_block = Vec::with_capacity(salt.len() + 4);
    salt_block.extend_from_slice(salt);
    salt_block.extend_from_slice(&1u32.to_be_bytes());

    let mut u = hmac_sha256(password, &salt_block);
    let mut t = u;
    for _ in 1..iters {
        u = hmac_sha256(password, &u);
        for i in 0..32 {
            t[i] ^= u[i];
        }
    }
    t
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthConfig {
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password_salt_hex: String,
    #[serde(default)]
    pub password_hash_hex: String,
    #[serde(default = "default_iters")]
    pub pbkdf2_iters: u32,
    #[serde(default)]
    pub session_secret_hex: String,
    #[serde(default = "default_token_version")]
    pub token_version: u64,
    #[serde(default = "default_listen_lan")]
    pub listen_lan: bool,
    #[serde(default)]
    pub require_local_auth: bool,
    #[serde(default)]
    pub updated_at: String,
}

fn default_iters() -> u32 {
    DEFAULT_PBKDF2_ITERS
}

fn default_token_version() -> u64 {
    1
}

fn default_listen_lan() -> bool {
    true
}

impl Default for AuthConfig {
    fn default() -> Self {
        Self {
            username: String::new(),
            password_salt_hex: String::new(),
            password_hash_hex: String::new(),
            pbkdf2_iters: DEFAULT_PBKDF2_ITERS,
            session_secret_hex: random_hex(32),
            token_version: 1,
            listen_lan: true,
            require_local_auth: false,
            updated_at: String::new(),
        }
    }
}

impl AuthConfig {
    pub fn is_configured(&self) -> bool {
        !self.username.trim().is_empty()
            && !self.password_salt_hex.trim().is_empty()
            && !self.password_hash_hex.trim().is_empty()
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthConfigSnapshot {
    pub auth_configured: bool,
    pub username: String,
    pub listen_lan: bool,
    pub require_local_auth: bool,
    pub has_token: bool,
}

#[derive(Debug, Clone, Default)]
struct FailRecord {
    count: u32,
    window_start: i64,
    locked_until: i64,
}

struct AuthInner {
    config: AuthConfig,
    config_path: PathBuf,
    cli_token: String,
    denylist: HashMap<String, i64>,
    failures: HashMap<String, FailRecord>,
}

#[derive(Clone)]
pub struct AuthManager {
    inner: Arc<Mutex<AuthInner>>,
}

fn resolve_auth_config_path() -> PathBuf {
    if let Ok(override_path) = std::env::var("SWARM_STUDIO_AUTH_FILE") {
        let trimmed = override_path.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    let dirs = find_app_data_dirs();
    let base = dirs
        .into_iter()
        .next()
        .unwrap_or_else(|| crate::brain::home_dir().join(".gemini").join("antigravity"));
    base.join("sidecar_data")
        .join("swarm-studio")
        .join("auth_config.json")
}

fn save_config_atomic(path: &PathBuf, cfg: &AuthConfig) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create auth dir: {}", e))?;
    }
    let data = serde_json::to_string_pretty(cfg)
        .map_err(|e| format!("Failed to serialize auth config: {}", e))?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, data).map_err(|e| format!("Failed to write auth temp file: {}", e))?;
    if path.exists() {
        let _ = fs::remove_file(path);
    }
    fs::rename(&tmp, path).map_err(|e| format!("Failed to commit auth config: {}", e))?;
    Ok(())
}

impl AuthManager {
    pub fn load_or_init(cli_token: String) -> Self {
        let path = resolve_auth_config_path();
        Self::load_from_path(path, cli_token)
    }

    #[cfg(test)]
    pub fn load_from_path_for_test(path: PathBuf, cli_token: String) -> Self {
        Self::load_from_path(path, cli_token)
    }

    fn load_from_path(config_path: PathBuf, cli_token: String) -> Self {
        let mut config = if let Ok(raw) = fs::read_to_string(&config_path) {
            serde_json::from_str::<AuthConfig>(&raw).unwrap_or_default()
        } else {
            AuthConfig::default()
        };
        if config.session_secret_hex.trim().len() < 32 {
            config.session_secret_hex = random_hex(32);
        }
        if config.pbkdf2_iters == 0 {
            config.pbkdf2_iters = DEFAULT_PBKDF2_ITERS;
        }
        if config.token_version == 0 {
            config.token_version = 1;
        }
        Self {
            inner: Arc::new(Mutex::new(AuthInner {
                config,
                config_path,
                cli_token,
                denylist: HashMap::new(),
                failures: HashMap::new(),
            })),
        }
    }

    pub fn snapshot(&self) -> AuthConfigSnapshot {
        let g = self.inner.lock().unwrap();
        AuthConfigSnapshot {
            auth_configured: g.config.is_configured(),
            username: if g.config.is_configured() {
                g.config.username.clone()
            } else {
                String::new()
            },
            listen_lan: g.config.listen_lan,
            require_local_auth: g.config.require_local_auth,
            has_token: !g.cli_token.is_empty(),
        }
    }

    pub fn is_configured(&self) -> bool {
        self.inner.lock().unwrap().config.is_configured()
    }

    pub fn has_token(&self) -> bool {
        !self.inner.lock().unwrap().cli_token.is_empty()
    }

    pub fn set_cli_token(&self, token: String) {
        self.inner.lock().unwrap().cli_token = token;
    }

    pub fn set_credentials(&self, username: &str, password: &str) -> Result<String, String> {
        let clean_user = username.trim();
        if clean_user.is_empty() || clean_user.len() > 64 {
            return Err("Username must be between 1 and 64 characters.".into());
        }
        if clean_user.contains('|') || clean_user.chars().any(|c| c.is_control()) {
            return Err("Username contains invalid characters.".into());
        }
        if password.chars().count() < 6 || password.len() > 128 {
            return Err("Password must be between 6 and 128 characters.".into());
        }
        let salt_hex = random_hex(16);
        let salt_bytes = hex_decode(&salt_hex).ok_or_else(|| "Salt generation error".to_string())?;
        let hash_bytes = pbkdf2_hmac_sha256(password.as_bytes(), &salt_bytes, DEFAULT_PBKDF2_ITERS);
        let hash_hex = hex_encode(&hash_bytes);

        let mut g = self.inner.lock().unwrap();
        g.config.username = clean_user.to_string();
        g.config.password_salt_hex = salt_hex;
        g.config.password_hash_hex = hash_hex;
        g.config.pbkdf2_iters = DEFAULT_PBKDF2_ITERS;
        if g.config.session_secret_hex.trim().len() < 32 {
            g.config.session_secret_hex = random_hex(32);
        }
        g.config.token_version = g.config.token_version.saturating_add(1);
        g.config.updated_at = Utc::now().to_rfc3339();
        g.denylist.clear();
        save_config_atomic(&g.config_path, &g.config)?;
        Ok(g.config.username.clone())
    }

    pub fn verify_credentials(&self, username: &str, password: &str) -> bool {
        let (configured, stored_user, salt_hex, hash_hex, iters) = {
            let g = self.inner.lock().unwrap();
            (
                g.config.is_configured(),
                g.config.username.clone(),
                g.config.password_salt_hex.clone(),
                g.config.password_hash_hex.clone(),
                g.config.pbkdf2_iters.max(1),
            )
        };
        if !configured {
            return false;
        }
        let Some(salt_bytes) = hex_decode(&salt_hex) else {
            return false;
        };
        let Some(stored_hash) = hex_decode(&hash_hex) else {
            return false;
        };
        // Always compute PBKDF2 even if username mismatches to avoid timing leaks.
        let derived = pbkdf2_hmac_sha256(password.as_bytes(), &salt_bytes, iters);
        let user_ok = username.trim().eq_ignore_ascii_case(stored_user.trim());
        let pass_ok = ct_eq(&derived, &stored_hash);
        user_ok && pass_ok
    }

    pub fn verify_api_token(&self, candidate: &str) -> bool {
        let g = self.inner.lock().unwrap();
        if g.cli_token.is_empty() {
            return false;
        }
        ct_eq(candidate.trim().as_bytes(), g.cli_token.as_bytes())
    }

    pub fn issue_session_cookie(
        &self,
        username: &str,
        remember_30d: bool,
        is_https: bool,
    ) -> (String, i64) {
        let ttl_secs = if remember_30d { 30 * 86400 } else { 24 * 3600 };
        let exp = now_unix_secs() + ttl_secs;
        let (secret_bytes, ver) = {
            let g = self.inner.lock().unwrap();
            let sb = hex_decode(&g.config.session_secret_hex).unwrap_or_else(|| vec![0u8; 32]);
            (sb, g.config.token_version)
        };
        let payload = format!("{}|{}|{}", username, exp, ver);
        let payload_b64 = URL_SAFE_NO_PAD.encode(payload.as_bytes());
        let sig = hmac_sha256(&secret_bytes, payload_b64.as_bytes());
        let sig_b64 = URL_SAFE_NO_PAD.encode(sig);
        let cookie_val = format!("{}.{}", payload_b64, sig_b64);
        let mut header_val = format!(
            "{}={}; HttpOnly; SameSite=Lax; Path=/; Max-Age={}",
            SESSION_COOKIE_NAME, cookie_val, ttl_secs
        );
        if is_https {
            header_val.push_str("; Secure");
        }
        (header_val, exp)
    }

    pub fn clear_session_cookie(is_https: bool) -> String {
        let mut header_val = format!(
            "{}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0",
            SESSION_COOKIE_NAME
        );
        if is_https {
            header_val.push_str("; Secure");
        }
        header_val
    }

    pub fn verify_session_cookie(&self, cookie_val: &str) -> Option<String> {
        let clean = cookie_val.trim();
        let (payload_b64, sig_b64) = clean.split_once('.')?;
        let sig_bytes = URL_SAFE_NO_PAD.decode(sig_b64.as_bytes()).ok()?;
        let now = now_unix_secs();

        let (secret_bytes, ver) = {
            let mut g = self.inner.lock().unwrap();
            let hash_key = hex_encode(&sha256_bytes(clean.as_bytes()));
            g.denylist.retain(|_, exp| *exp > now);
            if g.denylist.contains_key(&hash_key) {
                return None;
            }
            let sb = hex_decode(&g.config.session_secret_hex)?;
            (sb, g.config.token_version)
        };
        let expected_sig = hmac_sha256(&secret_bytes, payload_b64.as_bytes());
        if !ct_eq(&expected_sig, &sig_bytes) {
            return None;
        }
        let decoded = URL_SAFE_NO_PAD.decode(payload_b64.as_bytes()).ok()?;
        let text = std::str::from_utf8(&decoded).ok()?;
        let mut parts = text.splitn(3, '|');
        let user = parts.next()?.trim();
        let exp: i64 = parts.next()?.parse().ok()?;
        let cookie_ver: u64 = parts.next()?.parse().ok()?;
        if user.is_empty() || cookie_ver != ver || exp <= now {
            return None;
        }
        Some(user.to_string())
    }

    pub fn revoke_cookie(&self, cookie_val: &str) {
        let clean = cookie_val.trim();
        if clean.is_empty() {
            return;
        }
        let now = now_unix_secs();
        let hash_key = hex_encode(&sha256_bytes(clean.as_bytes()));
        let mut exp_val = now + 30 * 86400;
        if let Some((payload_b64, _)) = clean.split_once('.') {
            if let Ok(decoded) = URL_SAFE_NO_PAD.decode(payload_b64.as_bytes()) {
                if let Ok(text) = std::str::from_utf8(&decoded) {
                    if let Some(exp_s) = text.splitn(3, '|').nth(1) {
                        if let Ok(parsed) = exp_s.parse::<i64>() {
                            exp_val = parsed;
                        }
                    }
                }
            }
        }
        let mut g = self.inner.lock().unwrap();
        g.denylist.retain(|_, e| *e > now);
        if g.denylist.len() >= MAX_TRACKED_ENTRIES {
            g.denylist.clear();
        }
        g.denylist.insert(hash_key, exp_val);
    }

    pub fn revoke_all_sessions(&self) -> Result<(), String> {
        let mut g = self.inner.lock().unwrap();
        g.config.token_version = g.config.token_version.saturating_add(1);
        g.config.session_secret_hex = random_hex(32);
        g.config.updated_at = Utc::now().to_rfc3339();
        g.denylist.clear();
        save_config_atomic(&g.config_path, &g.config)
    }

    pub fn update_network_settings(
        &self,
        listen_lan: Option<bool>,
        require_local_auth: Option<bool>,
    ) -> Result<AuthConfigSnapshot, String> {
        let mut g = self.inner.lock().unwrap();
        if let Some(want_lan) = listen_lan {
            g.config.listen_lan = want_lan;
        }
        if let Some(req_local) = require_local_auth {
            g.config.require_local_auth = req_local;
        }
        g.config.updated_at = Utc::now().to_rfc3339();
        save_config_atomic(&g.config_path, &g.config)?;
        Ok(AuthConfigSnapshot {
            auth_configured: g.config.is_configured(),
            username: if g.config.is_configured() {
                g.config.username.clone()
            } else {
                String::new()
            },
            listen_lan: g.config.listen_lan,
            require_local_auth: g.config.require_local_auth,
            has_token: !g.cli_token.is_empty(),
        })
    }

    pub fn check_rate_limit(&self, key: &str) -> Result<(), u64> {
        let now = now_unix_secs();
        let mut g = self.inner.lock().unwrap();
        if let Some(rec) = g.failures.get(key) {
            if now < rec.locked_until {
                return Err((rec.locked_until - now).max(1) as u64);
            }
            if now - rec.window_start > FAIL_WINDOW_SECS {
                g.failures.remove(key);
            }
        }
        Ok(())
    }

    pub fn record_login_failure(&self, key: &str) {
        let now = now_unix_secs();
        let mut g = self.inner.lock().unwrap();
        if g.failures.len() > MAX_TRACKED_ENTRIES {
            g.failures
                .retain(|_, r| now < r.locked_until || now - r.window_start <= FAIL_WINDOW_SECS);
        }
        let rec = g.failures.entry(key.to_string()).or_insert(FailRecord {
            count: 0,
            window_start: now,
            locked_until: 0,
        });
        if now - rec.window_start > FAIL_WINDOW_SECS && now >= rec.locked_until {
            rec.count = 0;
            rec.window_start = now;
            rec.locked_until = 0;
        }
        rec.count = rec.count.saturating_add(1);
        if rec.count >= MAX_FAILS_LONG_LOCK {
            rec.locked_until = now + LONG_LOCK_SECS;
        } else if rec.count >= MAX_FAILS_SHORT_LOCK {
            rec.locked_until = now + SHORT_LOCK_SECS;
        }
    }

    pub fn clear_login_failures(&self, key: &str) {
        self.inner.lock().unwrap().failures.remove(key);
    }

    pub fn must_authenticate(&self, peer: SocketAddr, headers: &HeaderMap) -> bool {
        if !is_strict_local_request(peer, headers) {
            // Fail-closed: any LAN, Tailscale, Cloudflare Tunnel, or reverse-proxy request must authenticate.
            return true;
        }
        let g = self.inner.lock().unwrap();
        (g.config.is_configured() || !g.cli_token.is_empty()) && g.config.require_local_auth
    }

    pub fn authenticate_request(&self, headers: &HeaderMap) -> Option<String> {
        if let Some(sess) = extract_cookie(headers, SESSION_COOKIE_NAME) {
            if let Some(user) = self.verify_session_cookie(&sess) {
                return Some(user);
            }
        }
        if let Some(auth_hdr) = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
        {
            if let Some(tok) = auth_hdr
                .strip_prefix("Bearer ")
                .or_else(|| auth_hdr.strip_prefix("bearer "))
            {
                if self.verify_api_token(tok) {
                    return Some("token".into());
                }
            }
        }
        if let Some(x_tok) = headers
            .get("x-swarm-token")
            .and_then(|v| v.to_str().ok())
        {
            if self.verify_api_token(x_tok) {
                return Some("token".into());
            }
        }
        if let Some(legacy) = extract_cookie(headers, LEGACY_COOKIE_NAME) {
            if self.verify_api_token(&legacy) {
                return Some("token".into());
            }
        }
        None
    }
}

pub fn extract_cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    for val in headers.get_all(header::COOKIE) {
        let Ok(raw) = val.to_str() else { continue };
        for part in raw.split(';') {
            if let Some((k, v)) = part.split_once('=') {
                if k.trim() == name {
                    let clean = v.trim();
                    if !clean.is_empty() {
                        return Some(clean.to_string());
                    }
                }
            }
        }
    }
    None
}

fn parse_host_header_only(raw_host: &str) -> String {
    let trimmed = raw_host.trim().to_ascii_lowercase();
    if let Some(rest) = trimmed.strip_prefix('[') {
        if let Some((ipv6, _)) = rest.split_once(']') {
            return ipv6.to_string();
        }
    }
    if let Some((host, _port)) = trimmed.rsplit_once(':') {
        if !host.contains(':') {
            return host.to_string();
        }
    }
    trimmed
}

pub fn is_strict_local_request(peer: SocketAddr, headers: &HeaderMap) -> bool {
    if !peer.ip().is_loopback() {
        return false;
    }
    const PROXY_HEADERS: [&str; 6] = [
        "x-forwarded-for",
        "x-forwarded-host",
        "x-real-ip",
        "forwarded",
        "cf-connecting-ip",
        "true-client-ip",
    ];
    for h in PROXY_HEADERS {
        if headers.contains_key(h) {
            return false;
        }
    }
    if let Some(host_val) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) {
        let host = parse_host_header_only(host_val);
        if !matches!(host.as_str(), "127.0.0.1" | "localhost" | "::1") {
            return false;
        }
    }
    true
}

pub fn is_https_request(headers: &HeaderMap, is_tls: bool) -> bool {
    if is_tls {
        return true;
    }
    if let Some(proto) = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
    {
        if proto
            .split(',')
            .next()
            .map(|p| p.trim().eq_ignore_ascii_case("https"))
            .unwrap_or(false)
        {
            return true;
        }
    }
    if let Some(fwd) = headers.get("forwarded").and_then(|v| v.to_str().ok()) {
        if fwd.to_ascii_lowercase().contains("proto=https") {
            return true;
        }
    }
    false
}

pub fn client_key_from_req(peer: SocketAddr, headers: &HeaderMap) -> String {
    if peer.ip().is_loopback() {
        if let Some(xff) = headers
            .get("x-forwarded-for")
            .and_then(|v| v.to_str().ok())
        {
            if let Some(first) = xff.split(',').next().map(|s| s.trim()) {
                if !first.is_empty() {
                    return first.to_string();
                }
            }
        }
    }
    peer.ip().to_string()
}

pub fn render_login_html(auth_configured: bool, token_only: bool) -> String {
    let body_section = if !auth_configured && !token_only {
        r#"<div class="alert warn">Remote access is locked until a login password is set locally on <code>http://127.0.0.1:4789</code> (click the lock icon in the top bar).</div>
        <a class="btn secondary" href="/login">Check Again</a>"#
    } else if token_only {
        r#"<form id="login-form" autocomplete="on">
          <div id="err-box" class="alert hidden"></div>
          <label class="field">
            <span>Access Token</span>
            <div class="pw-wrap">
              <input id="token-input" name="token" type="password" placeholder="Enter server access token" autocomplete="current-password" autofocus required>
              <button type="button" id="toggle-pw" class="eye-btn" aria-label="Show token">Show</button>
            </div>
          </label>
          <label class="remember">
            <input id="remember" type="checkbox" checked>
            <span>Keep me signed in (30 days)</span>
          </label>
          <button id="submit-btn" type="submit" class="btn">Sign In</button>
        </form>
        <script>
        (function(){
          const form = document.getElementById('login-form');
          const errBox = document.getElementById('err-box');
          const btn = document.getElementById('submit-btn');
          const tokEl = document.getElementById('token-input');
          const eye = document.getElementById('toggle-pw');
          eye.addEventListener('click', function(){
            const show = tokEl.type === 'password';
            tokEl.type = show ? 'text' : 'password';
            eye.textContent = show ? 'Hide' : 'Show';
          });
          form.addEventListener('submit', async function(e){
            e.preventDefault();
            errBox.classList.add('hidden');
            btn.disabled = true; btn.textContent = 'Signing in…';
            try {
              const res = await fetch('/api/auth/login', {
                method: 'POST',
                headers: {'Content-Type':'application/json'},
                body: JSON.stringify({ token: tokEl.value, remember: document.getElementById('remember').checked })
              });
              const data = await res.json().catch(()=>({}));
              if (!res.ok || !data.ok) {
                errBox.textContent = data.error || ('Login failed (HTTP ' + res.status + ')');
                errBox.classList.remove('hidden');
                return;
              }
              const sp = new URLSearchParams(location.search);
              const next = sp.get('next') || '/';
              location.href = (next.startsWith('/') && !next.startsWith('//')) ? next : '/';
            } catch (err) {
              errBox.textContent = err.message || 'Network error';
              errBox.classList.remove('hidden');
            } finally {
              btn.disabled = false; btn.textContent = 'Sign In';
            }
          });
        })();
        </script>"#
    } else {
        r#"<form id="login-form" autocomplete="on">
          <div id="err-box" class="alert hidden"></div>
          <label class="field">
            <span>Username</span>
            <input id="user-input" name="username" type="text" placeholder="admin" autocomplete="username" autofocus required>
          </label>
          <label class="field">
            <span>Password</span>
            <div class="pw-wrap">
              <input id="pw-input" name="password" type="password" placeholder="Enter your password" autocomplete="current-password" required>
              <button type="button" id="toggle-pw" class="eye-btn" aria-label="Show password">Show</button>
            </div>
          </label>
          <label class="remember">
            <input id="remember" type="checkbox" checked>
            <span>Keep me signed in (30 days)</span>
          </label>
          <button id="submit-btn" type="submit" class="btn">Sign In</button>
        </form>
        <script>
        (function(){
          const form = document.getElementById('login-form');
          const errBox = document.getElementById('err-box');
          const btn = document.getElementById('submit-btn');
          const userEl = document.getElementById('user-input');
          const pwEl = document.getElementById('pw-input');
          const eye = document.getElementById('toggle-pw');
          eye.addEventListener('click', function(){
            const show = pwEl.type === 'password';
            pwEl.type = show ? 'text' : 'password';
            eye.textContent = show ? 'Hide' : 'Show';
          });
          form.addEventListener('submit', async function(e){
            e.preventDefault();
            errBox.classList.add('hidden');
            btn.disabled = true; btn.textContent = 'Signing in…';
            try {
              const res = await fetch('/api/auth/login', {
                method: 'POST',
                headers: {'Content-Type':'application/json'},
                body: JSON.stringify({
                  username: userEl.value.trim(),
                  password: pwEl.value,
                  remember: document.getElementById('remember').checked
                })
              });
              const data = await res.json().catch(()=>({}));
              if (!res.ok || !data.ok) {
                errBox.textContent = data.error || ('Login failed (HTTP ' + res.status + ')');
                errBox.classList.remove('hidden');
                return;
              }
              const sp = new URLSearchParams(location.search);
              const next = sp.get('next') || '/';
              location.href = (next.startsWith('/') && !next.startsWith('//')) ? next : '/';
            } catch (err) {
              errBox.textContent = err.message || 'Network error';
              errBox.classList.remove('hidden');
            } finally {
              btn.disabled = false; btn.textContent = 'Sign In';
            }
          });
        })();
        </script>"#
    };

    format!(
        r##"<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Swarm Studio — Sign In</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <meta name="theme-color" content="#0b0c0f">
  <style>
    *, *::before, *::after {{ box-sizing: border-box; }}
    html, body {{ margin: 0; padding: 0; min-height: 100vh; font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0b0c0f; color: #eef2ff; -webkit-font-smoothing: antialiased; }}
    body {{
      display: flex; align-items: center; justify-content: center; padding: 24px;
      background:
        radial-gradient(ellipse 52% 48% at 14% 76%, rgba(45, 212, 191, 0.16), transparent 68%),
        radial-gradient(ellipse 46% 42% at 86% 18%, rgba(139, 92, 246, 0.2), transparent 68%),
        radial-gradient(ellipse 42% 38% at 52% 52%, rgba(56, 189, 248, 0.08), transparent 70%),
        #0b0c0f;
    }}
    .card {{
      width: min(400px, 100%);
      padding: 28px 26px 24px;
      border-radius: 18px;
      background: rgba(17, 22, 34, 0.88);
      backdrop-filter: blur(20px);
      -webkit-backdrop-filter: blur(20px);
      border: 1px solid rgba(255, 255, 255, 0.12);
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.52), inset 0 1px 0 rgba(255, 255, 255, 0.08);
    }}
    .brand {{ display: flex; align-items: center; gap: 11px; margin-bottom: 18px; }}
    .logo {{
      width: 38px; height: 38px; border-radius: 11px;
      display: inline-flex; align-items: center; justify-content: center;
      background: rgba(56, 189, 248, 0.14); border: 1px solid rgba(56, 189, 248, 0.34); color: #38bdf8;
    }}
    h1 {{ margin: 0; font-size: 18px; font-weight: 700; letter-spacing: -0.02em; }}
    .sub {{ margin: 2px 0 0; font-size: 12.2px; color: #94a3b8; }}
    form {{ display: flex; flex-direction: column; gap: 13px; }}
    .field {{ display: flex; flex-direction: column; gap: 6px; font-size: 12px; color: #cbd5e1; font-weight: 500; }}
    input[type="text"], input[type="password"] {{
      width: 100%; height: 40px; padding: 0 12px;
      border-radius: 10px; border: 1px solid rgba(255, 255, 255, 0.14);
      background: rgba(9, 13, 22, 0.9); color: #f8fafc; font-size: 13.5px; outline: none;
      transition: border-color 140ms ease, box-shadow 140ms ease;
    }}
    input:focus {{ border-color: #38bdf8; box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.18); }}
    .pw-wrap {{ position: relative; display: flex; align-items: center; }}
    .pw-wrap input {{ padding-right: 58px; }}
    .eye-btn {{
      position: absolute; right: 8px; height: 26px; padding: 0 8px;
      border-radius: 6px; border: 0; background: rgba(255, 255, 255, 0.08);
      color: #cbd5e1; font-size: 11px; font-weight: 600; cursor: pointer;
    }}
    .eye-btn:hover {{ background: rgba(255, 255, 255, 0.15); color: #fff; }}
    .remember {{ display: flex; align-items: center; gap: 8px; font-size: 12px; color: #94a3b8; cursor: pointer; user-select: none; }}
    .remember input {{ accent-color: #38bdf8; width: 14px; height: 14px; }}
    .btn {{
      display: inline-flex; align-items: center; justify-content: center;
      width: 100%; height: 40px; margin-top: 2px; border: 0; border-radius: 10px;
      background: linear-gradient(135deg, #38bdf8, #8b5cf6); color: #fff;
      font-size: 13.5px; font-weight: 600; cursor: pointer; text-decoration: none;
      transition: opacity 140ms ease, transform 120ms ease;
    }}
    .btn:hover {{ opacity: 0.94; }}
    .btn:disabled {{ opacity: 0.6; cursor: not-allowed; }}
    .btn.secondary {{ background: rgba(255, 255, 255, 0.09); border: 1px solid rgba(255, 255, 255, 0.15); margin-top: 12px; }}
    .alert {{
      padding: 10px 12px; border-radius: 10px; font-size: 12px; line-height: 1.45;
      background: rgba(239, 68, 68, 0.14); border: 1px solid rgba(239, 68, 68, 0.42); color: #fecaca;
    }}
    .alert.warn {{
      background: rgba(245, 158, 11, 0.14); border-color: rgba(245, 158, 11, 0.42); color: #fde68a;
    }}
    .alert code {{ font-family: ui-monospace, Consolas, monospace; font-size: 11.2px; color: #fff; }}
    .hidden {{ display: none !important; }}
    .foot {{ margin-top: 16px; text-align: center; font-size: 11px; color: #64748b; }}
  </style>
</head>
<body>
  <main class="card">
    <div class="brand">
      <div class="logo" aria-hidden="true">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
          <path d="M12 2.5L20 7.2V16.8L12 21.5L4 16.8V7.2L12 2.5Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>
          <circle cx="12" cy="7.5" r="2" fill="currentColor"/>
          <circle cx="7.8" cy="11.4" r="1.7" fill="currentColor"/>
          <circle cx="16.2" cy="11.4" r="1.7" fill="currentColor"/>
          <circle cx="12" cy="16.5" r="1.9" fill="currentColor"/>
        </svg>
      </div>
      <div>
        <h1>Swarm Studio</h1>
        <p class="sub">Sign in to access your workspace</p>
      </div>
    </div>
    {body_section}
    <div id="https-banner" class="alert warn hidden" style="margin-top:12px">
      You are on plain HTTP. Switch to HTTPS to enable Microphone &amp; Voice Assistant:
      <a id="https-link" href="#" style="color:#fff;font-weight:600;text-decoration:underline;display:inline-block;margin-top:4px">Switch to HTTPS →</a>
    </div>
    <div class="foot">
      Protected by PBKDF2-HMAC-SHA256 &amp; signed HttpOnly sessions<br>
      <a href="/api/tls/ca.crt" download="SwarmStudio-CA.crt" style="color:#38bdf8;text-decoration:none;display:inline-block;margin-top:6px">Download CA Cert (.crt) for trusted HTTPS &amp; Mic</a>
    </div>
  </main>
  <script>
  (function(){{
    var h = location.hostname;
    if (location.protocol === 'http:' && h !== '127.0.0.1' && h !== 'localhost' && h !== '::1') {{
      var b = document.getElementById('https-banner');
      var a = document.getElementById('https-link');
      if (b && a) {{
        a.href = 'https://' + location.host + location.pathname + location.search;
        b.classList.remove('hidden');
      }}
    }}
  }})();
  </script>
</body>
</html>"##
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn pbkdf2_rfc6070_vectors() {
        let dk1 = pbkdf2_hmac_sha256(b"password", b"salt", 1);
        assert_eq!(
            hex_encode(&dk1),
            "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"
        );
        let dk2 = pbkdf2_hmac_sha256(b"password", b"salt", 2);
        assert_eq!(
            hex_encode(&dk2),
            "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43"
        );
    }

    #[test]
    fn credentials_cookie_and_revocation() {
        let tmp = std::env::temp_dir().join(format!("ss_auth_test_{}.json", random_hex(6)));
        let mgr = AuthManager::load_from_path_for_test(tmp.clone(), String::new());
        assert!(!mgr.is_configured());
        mgr.set_credentials("AdminUser", "SuperSecret123").unwrap();
        assert!(mgr.is_configured());
        assert!(mgr.verify_credentials("adminuser", "SuperSecret123"));
        assert!(!mgr.verify_credentials("adminuser", "WrongPass"));
        assert!(!mgr.verify_credentials("other", "SuperSecret123"));

        let (hdr, _exp) = mgr.issue_session_cookie("AdminUser", false, false);
        assert!(hdr.contains("HttpOnly"));
        assert!(hdr.contains("SameSite=Lax"));
        let val = hdr
            .split(';')
            .next()
            .unwrap()
            .strip_prefix("ss_session=")
            .unwrap();
        assert_eq!(mgr.verify_session_cookie(val).as_deref(), Some("AdminUser"));

        mgr.revoke_cookie(val);
        assert!(mgr.verify_session_cookie(val).is_none());

        let (hdr2, _) = mgr.issue_session_cookie("AdminUser", true, true);
        assert!(hdr2.contains("; Secure"));
        let val2 = hdr2
            .split(';')
            .next()
            .unwrap()
            .strip_prefix("ss_session=")
            .unwrap();
        assert_eq!(mgr.verify_session_cookie(val2).as_deref(), Some("AdminUser"));

        mgr.revoke_all_sessions().unwrap();
        assert!(mgr.verify_session_cookie(val2).is_none());
        let _ = fs::remove_file(tmp);
    }

    #[test]
    fn rate_limiter_locks_after_five_failures() {
        let tmp = std::env::temp_dir().join(format!("ss_rate_test_{}.json", random_hex(6)));
        let mgr = AuthManager::load_from_path_for_test(tmp.clone(), String::new());
        for _ in 0..4 {
            mgr.record_login_failure("10.0.0.5");
            assert!(mgr.check_rate_limit("10.0.0.5").is_ok());
        }
        mgr.record_login_failure("10.0.0.5");
        assert!(mgr.check_rate_limit("10.0.0.5").is_err());
        mgr.clear_login_failures("10.0.0.5");
        assert!(mgr.check_rate_limit("10.0.0.5").is_ok());
        let _ = fs::remove_file(tmp);
    }

    #[test]
    fn strict_local_check_blocks_proxy_and_lan() {
        let local_peer: SocketAddr = "127.0.0.1:55555".parse().unwrap();
        let lan_peer: SocketAddr = "192.168.1.42:55555".parse().unwrap();

        let mut h = HeaderMap::new();
        h.insert(header::HOST, HeaderValue::from_static("127.0.0.1:4789"));
        assert!(is_strict_local_request(local_peer, &h));
        assert!(!is_strict_local_request(lan_peer, &h));

        let mut h_xff = h.clone();
        h_xff.insert("x-forwarded-for", HeaderValue::from_static("203.0.113.9"));
        assert!(!is_strict_local_request(local_peer, &h_xff));

        let mut h_cf = h.clone();
        h_cf.insert("cf-connecting-ip", HeaderValue::from_static("203.0.113.9"));
        assert!(!is_strict_local_request(local_peer, &h_cf));

        let mut h_host = HeaderMap::new();
        h_host.insert(header::HOST, HeaderValue::from_static("swarm.example.com"));
        assert!(!is_strict_local_request(local_peer, &h_host));
    }

    #[test]
    fn default_unconfigured_is_fail_closed_for_lan_and_open_for_local() {
        let tmp = std::env::temp_dir().join(format!("ss_default_test_{}.json", random_hex(6)));
        let mgr = AuthManager::load_from_path_for_test(tmp.clone(), String::new());
        assert!(mgr.snapshot().listen_lan);
        assert!(!mgr.is_configured());

        let local_peer: SocketAddr = "127.0.0.1:54321".parse().unwrap();
        let lan_peer: SocketAddr = "192.168.50.10:54321".parse().unwrap();
        let mut h_local = HeaderMap::new();
        h_local.insert(header::HOST, HeaderValue::from_static("127.0.0.1:4789"));
        assert!(!mgr.must_authenticate(local_peer, &h_local));
        assert!(mgr.must_authenticate(lan_peer, &h_local));

        let mut h_xff = h_local.clone();
        h_xff.insert("x-forwarded-for", HeaderValue::from_static("10.8.0.5"));
        assert!(mgr.must_authenticate(local_peer, &h_xff));
        let _ = fs::remove_file(tmp);
    }
}
