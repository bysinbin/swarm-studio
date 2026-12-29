use crate::brain::{find_agy_binary, now_ms};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use rand::RngCore;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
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

pub struct AgySession {
    pub id: String,
    pub title: String,
    pub cwd: String,
    pub model: String,
    pub mode: String,
    pub effort: String,
    pub created_at: i64,
    pub running: Arc<AtomicBool>,
    output: Arc<Mutex<OutputRing>>,
    tx: broadcast::Sender<(u64, String)>,
    writer: Mutex<Box<dyn Write + Send>>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
}

impl AgySession {
    pub fn meta_json(&self) -> Value {
        json!({
            "id": self.id,
            "title": self.title,
            "cwd": self.cwd,
            "model": self.model,
            "mode": self.mode,
            "effort": self.effort,
            "createdAt": self.created_at,
            "running": self.running.load(Ordering::Relaxed),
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

        let running = Arc::new(AtomicBool::new(true));
        let output = Arc::new(Mutex::new(OutputRing::new()));
        let (tx, _) = broadcast::channel::<(u64, String)>(128);

        let session = Arc::new(AgySession {
            id: id.clone(),
            title,
            cwd,
            model,
            mode,
            effort,
            created_at: now_ms(),
            running: running.clone(),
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
