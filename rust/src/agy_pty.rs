use crate::brain::{find_agy_binary, home_dir, is_valid_id, now_ms, safe_readdir, stat_of, transcript_path};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use rand::RngCore;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tokio::sync::broadcast;

const MAX_BUF_BYTES: usize = 256 * 1024;

struct OutputRing {
    next_seq: u64,
    total_bytes: usize,
    chunks: VecDeque<(u64, String)>,
}

impl OutputRing {
    fn new() -> Self {
        Self {
            next_seq: 1,
            total_bytes: 0,
            chunks: VecDeque::new(),
        }
    }

    fn push(&mut self, text: String) -> u64 {
        let seq = self.next_seq;
        self.next_seq += 1;
        self.total_bytes += text.len();
        self.chunks.push_back((seq, text));
        while self.total_bytes > MAX_BUF_BYTES && self.chunks.len() > 1 {
            if let Some((_, dropped)) = self.chunks.pop_front() {
                self.total_bytes = self.total_bytes.saturating_sub(dropped.len());
            }
        }
        seq
    }

    fn since(&self, since_seq: u64) -> (u64, Vec<String>) {
        let mut out = Vec::new();
        let mut max_seq = since_seq;
        for (seq, txt) in &self.chunks {
            if *seq > since_seq {
                out.push(txt.clone());
                max_seq = (*seq).max(max_seq);
            }
        }
        (max_seq.max(self.next_seq.saturating_sub(1)), out)
    }
}

#[derive(Debug, Clone)]
pub struct AgySessionInfo {
    pub id: String,
    pub title: String,
    pub cwd: String,
    pub model: String,
    pub mode: String,
    pub effort: String,
    pub created_at: i64,
    pub last_output_at: i64,
    pub running: bool,
    pub last_line: String,
    pub linked_conv_id: String,
}

fn strip_ansi_line(chunk: &str) -> Option<String> {
    static OSC_RE: OnceLock<Regex> = OnceLock::new();
    static CSI_RE: OnceLock<Regex> = OnceLock::new();
    let no_osc = OSC_RE
        .get_or_init(|| Regex::new(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)").unwrap())
        .replace_all(chunk, "");
    let no_csi = CSI_RE
        .get_or_init(|| Regex::new(r"\x1b\[[0-9;?]*[A-Za-z]").unwrap())
        .replace_all(&no_osc, "");
    for line in no_csi.split(['\r', '\n']).rev() {
        let t = line.trim();
        let has_alnum = t.chars().any(|c| c.is_alphanumeric());
        if has_alnum && t.chars().count() >= 3 {
            let clipped: String = t.chars().take(110).collect();
            return Some(clipped);
        }
    }
    None
}

fn cli_brain_ids_snapshot() -> HashSet<String> {
    let dir = home_dir().join(".gemini").join("antigravity-cli").join("brain");
    safe_readdir(&dir)
        .into_iter()
        .filter(|n| is_valid_id(n))
        .collect()
}

pub struct AgySession {
    pub id: String,
    pub title: String,
    pub cwd: String,
    pub model: String,
    pub mode: String,
    pub effort: String,
    pub created_at: i64,
    pub last_output_at: Arc<AtomicI64>,
    pub running: Arc<AtomicBool>,
    last_line: Arc<Mutex<String>>,
    linked_conv_id: Mutex<String>,
    preexisting_cli_ids: HashSet<String>,
    output: Arc<Mutex<OutputRing>>,
    tx: broadcast::Sender<(u64, String)>,
    writer: Mutex<Box<dyn Write + Send>>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
}

impl AgySession {
    pub fn info(&self) -> AgySessionInfo {
        AgySessionInfo {
            id: self.id.clone(),
            title: self.title.clone(),
            cwd: self.cwd.clone(),
            model: self.model.clone(),
            mode: self.mode.clone(),
            effort: self.effort.clone(),
            created_at: self.created_at,
            last_output_at: self.last_output_at.load(Ordering::Relaxed),
            running: self.running.load(Ordering::Relaxed),
            last_line: self.last_line.lock().map(|s| s.clone()).unwrap_or_default(),
            linked_conv_id: self.linked_conv_id.lock().map(|s| s.clone()).unwrap_or_default(),
        }
    }

    pub fn meta_json(&self) -> Value {
        let info = self.info();
        json!({
            "id": info.id,
            "title": info.title,
            "cwd": info.cwd,
            "model": info.model,
            "mode": info.mode,
            "effort": info.effort,
            "createdAt": info.created_at,
            "lastOutputAt": info.last_output_at,
            "running": info.running,
            "lastLine": info.last_line,
            "linkedConvId": info.linked_conv_id,
        })
    }

    pub fn write_raw(&self, bytes: &[u8]) -> Result<(), String> {
        let mut w = self.writer.lock().map_err(|_| "Writer lock poisoned".to_string())?;
        w.write_all(bytes).map_err(|e| e.to_string())?;
        w.flush().map_err(|e| e.to_string())
    }

    pub fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
        let m = self.master.lock().map_err(|_| "Master lock poisoned".to_string())?;
        m.resize(PtySize {
            rows: rows.clamp(10, 120),
            cols: cols.clamp(40, 260),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| e.to_string())
    }

    pub fn stop(&self) {
        self.running.store(false, Ordering::Relaxed);
        if let Ok(mut k) = self.killer.lock() {
            let _ = k.kill();
        }
    }

    pub fn output_since(&self, since_seq: u64) -> (u64, Vec<String>, bool) {
        let (seq, chunks) = self
            .output
            .lock()
            .map(|r| r.since(since_seq))
            .unwrap_or((since_seq, Vec::new()));
        (seq, chunks, self.running.load(Ordering::Relaxed))
    }

    pub fn subscribe(&self) -> broadcast::Receiver<(u64, String)> {
        self.tx.subscribe()
    }
}

#[derive(Clone, Default)]
pub struct AgyManager {
    sessions: Arc<Mutex<HashMap<String, Arc<AgySession>>>>,
}

impl AgyManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn status(&self) -> Value {
        let bin = find_agy_binary();
        let list: Vec<Value> = self
            .sessions
            .lock()
            .map(|m| {
                let mut items: Vec<_> = m.values().cloned().collect();
                items.sort_by(|a, b| b.created_at.cmp(&a.created_at));
                items.into_iter().map(|s| s.meta_json()).collect()
            })
            .unwrap_or_default();
        json!({
            "available": bin.is_some(),
            "installed": bin.is_some(),
            "binary": bin.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
            "ptySupported": true,
            "sessions": list,
        })
    }

    pub fn start_session(&self, payload: &Value) -> (u16, Value) {
        let Some(agy_bin) = find_agy_binary() else {
            return (404, json!({ "ok": false, "error": "agy executable not found on this system." }));
        };

        let cwd = payload.get("cwd").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        let model = payload.get("model").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        let mode = payload.get("mode").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        let effort = payload.get("effort").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        let conv = payload.get("conversationId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        let new_proj = payload.get("newProject").and_then(|v| v.as_bool()).unwrap_or(false);
        let init_prompt = payload.get("prompt").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        let pre_ids = cli_brain_ids_snapshot();

        let pty_system = native_pty_system();
        let pair = match pty_system.openpty(PtySize {
            rows: 34,
            cols: 120,
            pixel_width: 0,
            pixel_height: 0,
        }) {
            Ok(p) => p,
            Err(e) => return (500, json!({ "ok": false, "error": format!("Failed to allocate ConPTY: {}", e) })),
        };

        let mut cmd = CommandBuilder::new(agy_bin);
        if !cwd.is_empty() && Path::new(&cwd).is_dir() {
            cmd.cwd(&cwd);
            cmd.arg("--add-dir");
            cmd.arg(&cwd);
        }
        if new_proj {
            cmd.arg("--new-project");
        }
        if !conv.is_empty() {
            cmd.arg("--conversation");
            cmd.arg(&conv);
        }
        if matches!(model.as_str(), "flash" | "pro" | "flash_lite") || (!model.is_empty() && model.len() < 48) {
            cmd.arg("--model");
            cmd.arg(&model);
        }
        if matches!(mode.as_str(), "plan" | "accept-edits" | "auto") {
            cmd.arg("--mode");
            cmd.arg(&mode);
        }
        if matches!(effort.as_str(), "low" | "medium" | "high" | "xhigh" | "max") {
            cmd.arg("--effort");
            cmd.arg(&effort);
        }

        let mut child = match pair.slave.spawn_command(cmd) {
            Ok(c) => c,
            Err(e) => return (500, json!({ "ok": false, "error": format!("Failed to spawn agy: {}", e) })),
        };
        drop(pair.slave);

        let killer = child.clone_killer();
        let mut reader = match pair.master.try_clone_reader() {
            Ok(r) => r,
            Err(e) => return (500, json!({ "ok": false, "error": e.to_string() })),
        };
        let writer = match pair.master.take_writer() {
            Ok(w) => w,
            Err(e) => return (500, json!({ "ok": false, "error": e.to_string() })),
        };

        let mut rnd = [0u8; 4];
        rand::thread_rng().fill_bytes(&mut rnd);
        let id = format!("pty-{}", rnd.iter().map(|b| format!("{:02x}", b)).collect::<String>());
        let title = if !cwd.is_empty() {
            Path::new(&cwd)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("agy")
                .to_string()
        } else {
            format!("agy {}", &id[4..8])
        };

        let now = now_ms();
        let running = Arc::new(AtomicBool::new(true));
        let last_output_at = Arc::new(AtomicI64::new(now));
        let last_line = Arc::new(Mutex::new(String::new()));
        let output = Arc::new(Mutex::new(OutputRing::new()));
        let (tx, _) = broadcast::channel::<(u64, String)>(128);

        let session = Arc::new(AgySession {
            id: id.clone(),
            title,
            cwd,
            model,
            mode,
            effort,
            created_at: now,
            last_output_at: last_output_at.clone(),
            running: running.clone(),
            last_line: last_line.clone(),
            linked_conv_id: Mutex::new(if is_valid_id(&conv) { conv } else { String::new() }),
            preexisting_cli_ids: pre_ids,
            output: output.clone(),
            tx: tx.clone(),
            writer: Mutex::new(writer),
            master: Mutex::new(pair.master),
            killer: Mutex::new(killer),
        });

        if let Ok(mut map) = self.sessions.lock() {
            map.insert(id.clone(), session.clone());
        }

        // Background reader thread
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let chunk = String::from_utf8_lossy(&buf[..n]).into_owned();
                        last_output_at.store(now_ms(), Ordering::Relaxed);
                        if let Some(plain) = strip_ansi_line(&chunk) {
                            if let Ok(mut l) = last_line.lock() {
                                *l = plain;
                            }
                        }
                        let seq = output
                            .lock()
                            .map(|mut r| r.push(chunk.clone()))
                            .unwrap_or(0);
                        let _ = tx.send((seq, chunk));
                    }
                    Err(_) => break,
                }
            }
            running.store(false, Ordering::Relaxed);
            let _ = child.wait();
        });

        if !init_prompt.is_empty() {
            let s_clone = session.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(900));
                let _ = s_clone.write_raw(format!("{}\r", init_prompt).as_bytes());
            });
        }

        (200, json!({ "ok": true, "session": session.meta_json() }))
    }

    pub fn send_input(&self, id: &str, text: &str, send_enter: bool, raw_key: &str) -> (u16, Value) {
        let Some(sess) = self.get(id) else {
            return (404, json!({ "ok": false, "error": "PTY session not found." }));
        };
        let res = match raw_key {
            "ctrl-c" => sess.write_raw(&[0x03]),
            "ctrl-d" => sess.write_raw(&[0x04]),
            "esc" => sess.write_raw(&[0x1b]),
            "tab" => sess.write_raw(&[0x09]),
            "enter" => sess.write_raw(&[0x0d]),
            "up" => sess.write_raw(b"\x1b[A"),
            "down" => sess.write_raw(b"\x1b[B"),
            "right" => sess.write_raw(b"\x1b[C"),
            "left" => sess.write_raw(b"\x1b[D"),
            _ => {
                let mut payload = text.to_string();
                if send_enter {
                    payload.push('\r');
                }
                sess.write_raw(payload.as_bytes())
            }
        };
        match res {
            Ok(()) => (200, json!({ "ok": true })),
            Err(e) => (500, json!({ "ok": false, "error": e })),
        }
    }

    pub fn output(&self, id: &str, since_seq: u64) -> (u16, Value) {
        let Some(sess) = self.get(id) else {
            return (404, json!({ "ok": false, "error": "PTY session not found." }));
        };
        let (seq, chunks, running) = sess.output_since(since_seq);
        (200, json!({ "ok": true, "seq": seq, "chunks": chunks, "running": running }))
    }

    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> (u16, Value) {
        let Some(sess) = self.get(id) else {
            return (404, json!({ "ok": false, "error": "PTY session not found." }));
        };
        match sess.resize(cols, rows) {
            Ok(()) => (200, json!({ "ok": true })),
            Err(e) => (500, json!({ "ok": false, "error": e })),
        }
    }

    pub fn stop_session(&self, id: &str) -> (u16, Value) {
        let removed = self.sessions.lock().ok().and_then(|mut m| m.remove(id));
        if let Some(sess) = removed {
            sess.stop();
            (200, json!({ "ok": true }))
        } else {
            (404, json!({ "ok": false, "error": "PTY session not found." }))
        }
    }

    pub fn stop_all(&self) {
        if let Ok(mut map) = self.sessions.lock() {
            for (_, s) in map.drain() {
                s.stop();
            }
        }
    }

    pub fn get(&self, id: &str) -> Option<Arc<AgySession>> {
        self.sessions.lock().ok()?.get(id).cloned()
    }

    pub fn list_all_meta(&self) -> Vec<AgySessionInfo> {
        let mut items: Vec<AgySessionInfo> = self
            .sessions
            .lock()
            .map(|m| m.values().map(|s| s.info()).collect())
            .unwrap_or_default();
        items.sort_by(|a, b| b.last_output_at.max(b.created_at).cmp(&a.last_output_at.max(a.created_at)));
        items
    }

    pub fn sync_linked_conversations(&self) {
        let cli_root = home_dir().join(".gemini").join("antigravity-cli");
        let brain_dir = cli_root.join("brain");
        if !brain_dir.is_dir() {
            return;
        }
        let sessions: Vec<Arc<AgySession>> = self
            .sessions
            .lock()
            .map(|m| m.values().cloned().collect())
            .unwrap_or_default();
        let needs_link: Vec<Arc<AgySession>> = sessions
            .into_iter()
            .filter(|s| s.running.load(Ordering::Relaxed) && s.linked_conv_id.lock().map(|g| g.is_empty()).unwrap_or(false))
            .collect();
        if needs_link.is_empty() {
            return;
        }
        let entries = safe_readdir(&brain_dir);
        let mut candidates: Vec<(String, i64)> = Vec::new();
        for name in entries {
            if !is_valid_id(&name) {
                continue;
            }
            if let Some(tp) = transcript_path(&cli_root, &name) {
                let st = stat_of(&tp);
                if st.size > 0 {
                    candidates.push((name, st.mtime));
                }
            }
        }
        candidates.sort_by(|a, b| b.1.cmp(&a.1));
        for sess in needs_link {
            if let Some((cid, _)) = candidates
                .iter()
                .find(|(cid, mt)| !sess.preexisting_cli_ids.contains(cid) && *mt >= sess.created_at - 3000)
            {
                if let Ok(mut g) = sess.linked_conv_id.lock() {
                    if g.is_empty() {
                        *g = cid.clone();
                    }
                }
            }
        }
    }

    pub fn find_running_by_conv_id(&self, conv_id: &str) -> Option<String> {
        if conv_id.is_empty() {
            return None;
        }
        let map = self.sessions.lock().ok()?;
        for s in map.values() {
            if s.running.load(Ordering::Relaxed)
                && s.linked_conv_id.lock().map(|g| g.as_str() == conv_id).unwrap_or(false)
            {
                return Some(s.id.clone());
            }
        }
        None
    }
}

pub fn open_login_console() -> (u16, Value) {
    let Some(agy_bin) = find_agy_binary() else {
        return (404, json!({ "ok": false, "error": "agy executable not found." }));
    };
    #[cfg(windows)]
    {
        let res = std::process::Command::new("cmd.exe")
            .args([
                "/c",
                "start",
                "Antigravity CLI Sign-in",
                "cmd.exe",
                "/k",
                &agy_bin.to_string_lossy(),
            ])
            .spawn();
        match res {
            Ok(_) => (200, json!({ "ok": true })),
            Err(e) => (500, json!({ "ok": false, "error": e.to_string() })),
        }
    }
    #[cfg(not(windows))]
    {
        let _ = agy_bin;
        (501, json!({ "ok": false, "error": "Run `agy` directly in your terminal to sign in." }))
    }
}
