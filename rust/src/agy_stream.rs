use crate::brain::{find_agy_binary, is_valid_id, now_ms};
use rand::RngCore;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::sync::oneshot;

const MAX_RUNS: usize = 40;
const MAX_TEXT_CHARS: usize = 64 * 1024;

pub fn normalize_agy_model(raw: &str) -> String {
    let s = raw.trim();
    match s {
        "" => String::new(),
        "flash_lite" | "flash-lite" => "gemini-4-hydrogen-low".into(),
        "flash" => "gemini-helium-high".into(),
        "pro" => "gemini-4-neon-high".into(),
        other => {
            let valid = other.len() <= 64
                && other
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.');
            if valid {
                other.to_string()
            } else {
                String::new()
            }
        }
    }
}

#[derive(Debug, Clone)]
pub struct StreamRun {
    pub run_id: String,
    pub kind: String, // "btw" | "chat"
    pub question: String,
    pub cwd: String,
    pub model: String,
    pub mode: String,
    pub conversation_id: String,
    pub text: String,
    pub thinking: String,
    pub active_step_type: String,
    pub active_tool: String,
    pub last_activity: String,
    pub tools_used: Vec<String>,
    pub tool_events: Vec<Value>,
    pub usage: Value,
    pub running: bool,
    pub done: bool,
    pub status: String,
    pub error: String,
    pub started_at: i64,
    pub updated_at: i64,
    pub duration_sec: f64,
}

impl StreamRun {
    pub fn to_json(&self) -> Value {
        json!({
            "runId": self.run_id,
            "kind": self.kind,
            "question": self.question,
            "cwd": self.cwd,
            "model": self.model,
            "mode": self.mode,
            "conversationId": self.conversation_id,
            "text": self.text,
            "thinking": self.thinking,
            "activeStepType": self.active_step_type,
            "activeTool": self.active_tool,
            "lastActivity": self.last_activity,
            "toolsUsed": self.tools_used,
            "toolEvents": self.tool_events,
            "usage": self.usage,
            "running": self.running,
            "done": self.done,
            "status": self.status,
            "error": self.error,
            "startedAt": self.started_at,
            "updatedAt": self.updated_at,
            "durationSec": self.duration_sec,
        })
    }
}

fn push_capped(dst: &mut String, delta: &str) {
    if delta.is_empty() || dst.len() >= MAX_TEXT_CHARS {
        return;
    }
    let rem = MAX_TEXT_CHARS - dst.len();
    if delta.len() <= rem {
        dst.push_str(delta);
    } else {
        let clipped: String = delta.chars().take(rem).collect();
        dst.push_str(&clipped);
    }
}

#[derive(Clone, Default)]
pub struct AgyStreamManager {
    runs: Arc<Mutex<HashMap<String, Arc<Mutex<StreamRun>>>>>,
    kill_txs: Arc<Mutex<HashMap<String, oneshot::Sender<()>>>>,
}

impl AgyStreamManager {
    pub fn new() -> Self {
        Self::default()
    }

    #[allow(clippy::too_many_arguments)]
    pub fn start_turn(
        &self,
        kind: &str,
        prompt_for_agy: &str,
        display_prompt: &str,
        cwd: &str,
        conv_id: &str,
        model: &str,
        mode: &str,
        effort: &str,
        disable_slash: bool,
    ) -> (u16, Value) {
        self.start_turn_with_dirs(
            kind,
            prompt_for_agy,
            display_prompt,
            cwd,
            conv_id,
            model,
            mode,
            effort,
            disable_slash,
            &[],
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn start_turn_with_dirs(
        &self,
        kind: &str,
        prompt_for_agy: &str,
        display_prompt: &str,
        cwd: &str,
        conv_id: &str,
        model: &str,
        mode: &str,
        effort: &str,
        disable_slash: bool,
        extra_dirs: &[&str],
    ) -> (u16, Value) {
        let Some(agy_bin) = find_agy_binary() else {
            return (404, json!({ "ok": false, "error": "agy executable not found on this system." }));
        };
        let prompt_clean = prompt_for_agy.trim();
        if prompt_clean.is_empty() {
            return (400, json!({ "ok": false, "error": "Prompt cannot be empty." }));
        }

        let norm_model = normalize_agy_model(model);
        let mut cmd = tokio::process::Command::new(&agy_bin);
        cmd.arg("-p")
            .arg(prompt_clean)
            .arg("--output-format")
            .arg("stream-json");
        if disable_slash {
            cmd.arg("--disable-slash-commands");
        }
        if !conv_id.is_empty() && is_valid_id(conv_id) {
            cmd.arg("--conversation").arg(conv_id);
        }
        let cwd_clean = cwd.trim();
        if !cwd_clean.is_empty() && Path::new(cwd_clean).is_dir() {
            cmd.current_dir(cwd_clean);
            cmd.arg("--add-dir").arg(cwd_clean);
        }
        for raw_dir in extra_dirs {
            let d = raw_dir.trim();
            if !d.is_empty() && d != cwd_clean && Path::new(d).is_dir() {
                cmd.arg("--add-dir").arg(d);
            }
        }
        if !norm_model.is_empty() {
            cmd.arg("--model").arg(&norm_model);
        }
        if matches!(mode, "plan" | "accept-edits" | "auto") {
            cmd.arg("--mode").arg(mode);
        }
        if matches!(effort, "low" | "medium" | "high" | "xhigh" | "max") {
            cmd.arg("--effort").arg(effort);
        }
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                return (500, json!({ "ok": false, "error": format!("Failed to launch agy: {}", e) }));
            }
        };

        let mut rnd = [0u8; 4];
        rand::thread_rng().fill_bytes(&mut rnd);
        let run_id = format!("run-{}", rnd.iter().map(|b| format!("{:02x}", b)).collect::<String>());
        let now = now_ms();

        let run = Arc::new(Mutex::new(StreamRun {
            run_id: run_id.clone(),
            kind: kind.to_string(),
            question: display_prompt.trim().to_string(),
            cwd: cwd_clean.to_string(),
            model: norm_model,
            mode: if matches!(mode, "plan" | "accept-edits" | "auto") { mode.to_string() } else { String::new() },
            conversation_id: if is_valid_id(conv_id) { conv_id.to_string() } else { String::new() },
            text: String::new(),
            thinking: String::new(),
            active_step_type: "starting".into(),
            active_tool: String::new(),
            last_activity: String::new(),
            tools_used: Vec::new(),
            tool_events: Vec::new(),
            usage: Value::Null,
            running: true,
            done: false,
            status: "RUNNING".into(),
            error: String::new(),
            started_at: now,
            updated_at: now,
            duration_sec: 0.0,
        }));

        let (kill_tx, mut kill_rx) = oneshot::channel::<()>();
        if let Ok(mut map) = self.runs.lock() {
            map.insert(run_id.clone(), run.clone());
            // Prune oldest completed runs when exceeding MAX_RUNS.
            if map.len() > MAX_RUNS {
                let mut completed: Vec<(String, i64)> = map
                    .iter()
                    .filter_map(|(id, r)| {
                        let g = r.lock().ok()?;
                        if g.done {
                            Some((id.clone(), g.updated_at))
                        } else {
                            None
                        }
                    })
                    .collect();
                completed.sort_by_key(|x| x.1);
                while map.len() > MAX_RUNS {
                    if let Some((old_id, _)) = completed.first().cloned() {
                        completed.remove(0);
                        map.remove(&old_id);
                    } else {
                        break;
                    }
                }
            }
        }
        if let Ok(mut kills) = self.kill_txs.lock() {
            kills.insert(run_id.clone(), kill_tx);
        }

        let snap = run.lock().map(|g| g.to_json()).unwrap_or(Value::Null);
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let run_ref = run.clone();
        let kills_ref = self.kill_txs.clone();
        let run_id_bg = run_id.clone();

        tokio::spawn(async move {
            let mut canceled = false;
            if let Some(out) = stdout {
                let mut lines = BufReader::new(out).lines();
                loop {
                    tokio::select! {
                        _ = &mut kill_rx => {
                            canceled = true;
                            let _ = child.kill().await;
                            break;
                        }
                        line_res = lines.next_line() => {
                            match line_res {
                                Ok(Some(line)) => {
                                    let t = line.trim();
                                    if t.is_empty() || !t.starts_with('{') {
                                        continue;
                                    }
                                    if let Ok(ev) = serde_json::from_str::<Value>(t) {
                                        apply_stream_event(&run_ref, &ev);
                                    }
                                }
                                Ok(None) => break,
                                Err(_) => break,
                            }
                        }
                    }
                }
            }

            let exit_ok = match child.wait().await {
                Ok(st) => st.success(),
                Err(_) => false,
            };

            let mut stderr_txt = String::new();
            if let Some(mut se) = stderr {
                let mut buf = Vec::new();
                let _ = se.read_to_end(&mut buf).await;
                stderr_txt = String::from_utf8_lossy(&buf).trim().to_string();
            }

            if let Ok(mut g) = run_ref.lock() {
                g.running = false;
                g.done = true;
                g.updated_at = now_ms();
                if canceled {
                    g.status = "CANCELED".into();
                } else if g.status == "RUNNING" {
                    g.status = if exit_ok { "SUCCESS".into() } else { "ERROR".into() };
                }
                if !exit_ok && !canceled && g.error.is_empty() && !stderr_txt.is_empty() {
                    g.error = stderr_txt.chars().take(600).collect();
                }
                if g.duration_sec <= 0.0 {
                    g.duration_sec = ((g.updated_at - g.started_at).max(0) as f64) / 1000.0;
                }
            }
            if let Ok(mut kills) = kills_ref.lock() {
                kills.remove(&run_id_bg);
            }
        });

        (200, json!({ "ok": true, "run": snap }))
    }

    pub fn get_run(&self, run_id: &str) -> (u16, Value) {
        let opt = self.runs.lock().ok().and_then(|m| m.get(run_id).cloned());
        let Some(run) = opt else {
            return (404, json!({ "ok": false, "error": "Stream run not found." }));
        };
        let snap = run.lock().map(|g| g.to_json()).unwrap_or(Value::Null);
        (200, json!({ "ok": true, "run": snap }))
    }

    pub fn list_runs(&self, kind_filter: &str) -> Value {
        let mut items: Vec<Value> = self
            .runs
            .lock()
            .map(|m| {
                let mut v: Vec<_> = m
                    .values()
                    .filter_map(|r| {
                        let g = r.lock().ok()?;
                        if !kind_filter.is_empty() && g.kind != kind_filter {
                            return None;
                        }
                        Some((g.started_at, g.to_json()))
                    })
                    .collect();
                v.sort_by(|a, b| b.0.cmp(&a.0));
                v.into_iter().take(20).map(|x| x.1).collect()
            })
            .unwrap_or_default();
        items.shrink_to_fit();
        json!({ "ok": true, "runs": items })
    }

    pub fn stop_run(&self, run_id: &str) -> (u16, Value) {
        let tx = self.kill_txs.lock().ok().and_then(|mut m| m.remove(run_id));
        if let Some(sender) = tx {
            let _ = sender.send(());
            (200, json!({ "ok": true, "stopped": true }))
        } else {
            (200, json!({ "ok": true, "stopped": false }))
        }
    }
}

fn apply_stream_event(run_ref: &Arc<Mutex<StreamRun>>, ev: &Value) {
    let kind = ev.get("event").and_then(|v| v.as_str()).unwrap_or("");
    let Ok(mut g) = run_ref.lock() else {
        return;
    };
    g.updated_at = now_ms();

    if let Some(cid) = ev.get("conversation_id").and_then(|v| v.as_str()) {
        if !cid.is_empty() && g.conversation_id.is_empty() {
            g.conversation_id = cid.to_string();
        }
    }

    match kind {
        "init" => {
            if let Some(init) = ev.get("init") {
                if let Some(m) = init.get("model").and_then(|v| v.as_str()) {
                    if !m.is_empty() {
                        g.model = m.to_string();
                    }
                }
                if let Some(c) = init.get("cwd").and_then(|v| v.as_str()) {
                    if !c.is_empty() && g.cwd.is_empty() {
                        g.cwd = c.to_string();
                    }
                }
            }
            g.active_step_type = "thinking".into();
        }
        "step_update" => {
            if let Some(su) = ev.get("step_update") {
                if let Some(cid) = su.get("conversation_id").and_then(|v| v.as_str()) {
                    if !cid.is_empty() && g.conversation_id.is_empty() {
                        g.conversation_id = cid.to_string();
                    }
                }
                if let Some(st) = su.get("step_type").and_then(|v| v.as_str()) {
                    if !st.is_empty() {
                        g.active_step_type = st.to_string();
                    }
                }
                if let Some(td) = su.get("text_delta").and_then(|v| v.as_str()) {
                    push_capped(&mut g.text, td);
                }
                if let Some(th) = su.get("thinking_delta").and_then(|v| v.as_str()) {
                    push_capped(&mut g.thinking, th);
                    if g.active_tool.is_empty() && g.last_activity.is_empty() {
                        g.last_activity = "Thinking…".into();
                    }
                }
                if let Some(tool) = su.get("tool_name").or_else(|| su.get("tool")).and_then(|v| v.as_str()) {
                    if !tool.is_empty() {
                        g.active_tool = tool.to_string();
                        g.last_activity = format!("Running {}", tool);
                        if !g.tools_used.iter().any(|t| t == tool) && g.tools_used.len() < 16 {
                            g.tools_used.push(tool.to_string());
                        }
                        let is_dup = g
                            .tool_events
                            .last()
                            .and_then(|v| v.get("tool"))
                            .and_then(|v| v.as_str())
                            == Some(tool);
                        if !is_dup && g.tool_events.len() < 24 {
                            let ts = g.updated_at;
                            g.tool_events.push(json!({
                                "ts": ts,
                                "kind": "tool",
                                "tool": tool,
                            }));
                        }
                    }
                }
                if let Some(u) = su.get("usage") {
                    if u.is_object() {
                        g.usage = u.clone();
                    }
                }
                if let Some(err) = su.get("error").and_then(|v| v.as_str()) {
                    if !err.is_empty() {
                        let clipped: String = err.chars().take(600).collect();
                        g.error = clipped.clone();
                        if g.tool_events.len() < 24 {
                            let ts = g.updated_at;
                            g.tool_events.push(json!({
                                "ts": ts,
                                "kind": "error",
                                "detail": clipped,
                            }));
                        }
                    }
                }
            }
        }
        "result" => {
            if let Some(res) = ev.get("result") {
                if let Some(cid) = res.get("conversation_id").and_then(|v| v.as_str()) {
                    if !cid.is_empty() {
                        g.conversation_id = cid.to_string();
                    }
                }
                if g.text.trim().is_empty() {
                    if let Some(resp) = res.get("response").and_then(|v| v.as_str()) {
                        push_capped(&mut g.text, resp);
                    }
                }
                if let Some(st) = res.get("status").and_then(|v| v.as_str()) {
                    g.status = st.to_string();
                } else {
                    g.status = "SUCCESS".into();
                }
                if let Some(dur) = res.get("duration_seconds").and_then(|v| v.as_f64()) {
                    g.duration_sec = dur;
                }
                if let Some(u) = res.get("usage") {
                    if u.is_object() {
                        g.usage = u.clone();
                    }
                }
                if let Some(err) = res.get("error").and_then(|v| v.as_str()) {
                    if !err.is_empty() {
                        g.error = err.chars().take(600).collect();
                    }
                }
            }
            g.running = false;
            g.done = true;
            g.active_step_type = "done".into();
            g.active_tool.clear();
        }
        _ => {}
    }
}
