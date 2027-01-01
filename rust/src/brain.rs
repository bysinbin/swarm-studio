use base64::Engine as _;
use chrono::{DateTime, Utc};
use rand::RngCore;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

pub const TRANSCRIPT_TAIL_BYTES: u64 = 96 * 1024;
pub const TRANSCRIPT_MAX_TAIL_BYTES: u64 = 512 * 1024;
pub const UPLOAD_MAX_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, Default)]
pub struct FileStat {
    pub mtime: i64,
    pub size: i64,
    pub sig: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChecklistItem {
    pub title: String,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChecklistSummary {
    pub done: usize,
    pub in_progress: usize,
    pub failed: usize,
    pub skipped: usize,
    pub total: usize,
    pub current_title: String,
}

#[derive(Debug, Clone, Default)]
pub struct LastStepInfo {
    pub step_type: String,
    pub status: String,
    pub error: String,
}

#[derive(Debug, Clone, Default)]
pub struct TranscriptSummary {
    pub steps: usize,
    pub activity: String,
    pub activity_kind: String,
    pub last: Option<LastStepInfo>,
    pub idle: bool,
    pub mtime: i64,
    pub background: bool,
    #[allow(dead_code)]
    pub bg_commands: Vec<(String, String)>,
    pub checklist_summary: Option<ChecklistSummary>,
    pub focus: String,
    pub key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMeta {
    pub name: String,
    #[serde(default)]
    pub workspace_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ConvMeta {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub project_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct MetaCacheDisk {
    #[serde(default)]
    projects: HashMap<String, ProjectMeta>,
    #[serde(default)]
    convs: HashMap<String, ConvMeta>,
}

struct MetaCacheState {
    last_check_ms: i64,
    meta_sig: String,
    db_sig: String,
    projects: HashMap<String, ProjectMeta>,
    convs: HashMap<String, ConvMeta>,
}

fn meta_cache() -> &'static Mutex<MetaCacheState> {
    static CACHE: OnceLock<Mutex<MetaCacheState>> = OnceLock::new();
    CACHE.get_or_init(|| {
        Mutex::new(MetaCacheState {
            last_check_ms: 0,
            meta_sig: String::new(),
            db_sig: String::new(),
            projects: HashMap::new(),
            convs: HashMap::new(),
        })
    })
}

fn transcript_cache() -> &'static Mutex<HashMap<PathBuf, TranscriptSummary>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, TranscriptSummary>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn parse_rfc3339_ms(s: &str) -> i64 {
    if s.is_empty() {
        return 0;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
        return dt.timestamp_millis();
    }
    let normalized = if s.contains('T') {
        s.to_string()
    } else {
        s.replace(' ', "T")
    };
    if let Ok(dt) = DateTime::parse_from_rfc3339(&normalized) {
        return dt.timestamp_millis();
    }
    if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(&normalized, "%Y-%m-%dT%H:%M:%S") {
        return DateTime::<Utc>::from_naive_utc_and_offset(naive, Utc).timestamp_millis();
    }
    0
}

pub fn home_dir() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn find_app_data_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();
    let mut push_if_valid = |p: PathBuf| {
        if p.join("brain").is_dir() {
            let key = p.to_string_lossy().to_lowercase();
            if seen.insert(key) {
                dirs.push(p);
            }
        }
    };

    for var in ["ANTIGRAVITY_SIDECAR_APP_DATA_DIR", "ANTIGRAVITY_EXECUTABLE_DATA_DIR"] {
        if let Some(val) = std::env::var_os(var) {
            let p = PathBuf::from(val);
            if p.join("brain").is_dir() {
                push_if_valid(p);
            } else if let Some(parent) = p.parent() {
                if parent.join("brain").is_dir() {
                    push_if_valid(parent.to_path_buf());
                }
            }
        }
    }

    let root = home_dir().join(".gemini");
    if let Ok(rd) = fs::read_dir(&root) {
        let mut names: Vec<String> = rd
            .flatten()
            .filter_map(|e| e.file_name().into_string().ok())
            .collect();
        names.sort();
        for name in names {
            let cand = root.join(name);
            push_if_valid(cand);
        }
    }
    dirs
}

pub fn is_valid_id(id: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[0-9a-fA-F-]{8,}$").unwrap())
        .is_match(id)
}

pub fn is_valid_pty_id(id: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^pty-[0-9a-fA-F]{6,}$").unwrap())
        .is_match(id)
}

pub fn stat_of(path: &Path) -> FileStat {
    match fs::metadata(path) {
        Ok(m) => {
            let mtime = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            let size = m.len() as i64;
            let sig = format!("{}:{}", mtime, size);
            FileStat { mtime, size, sig }
        }
        Err(_) => FileStat {
            mtime: 0,
            size: -1,
            sig: String::new(),
        },
    }
}

pub fn safe_readdir(path: &Path) -> Vec<String> {
    fs::read_dir(path)
        .ok()
        .map(|rd| {
            rd.flatten()
                .filter_map(|e| e.file_name().into_string().ok())
                .collect()
        })
        .unwrap_or_default()
}

pub fn brain_path(app_data: &Path, id: &str, rel: &[&str]) -> Option<PathBuf> {
    if !is_valid_id(id) {
        return None;
    }
    let root = app_data.join("brain");
    let mut sub = root.clone();
    for part in id.split('/') {
        if part.is_empty() || part == "." || part == ".." || part.contains('\\') {
            return None;
        }
        sub = sub.join(part);
    }
    for r in rel {
        sub = sub.join(r);
    }
    Some(sub)
}

pub fn within_dir(base_dir: &Path, target: &Path) -> bool {
    let Ok(real_base) = fs::canonicalize(base_dir) else {
        return false;
    };
    let Ok(real_target) = fs::canonicalize(target) else {
        return false;
    };
    let b = real_base.to_string_lossy().to_string();
    let t = real_target.to_string_lossy().to_string();
    #[cfg(windows)]
    {
        let bl = b.to_lowercase();
        let tl = t.to_lowercase();
        let sep_b = if bl.ends_with('\\') { bl.clone() } else { format!("{}\\", bl) };
        tl.starts_with(&sep_b) || tl == bl
    }
    #[cfg(not(windows))]
    {
        let sep_b = if b.ends_with('/') { b } else { format!("{}/", b) };
        t.starts_with(&sep_b) || t == b
    }
}

pub fn ok_brain_file(app_data: &Path, target: &Path) -> bool {
    if !target.is_file() {
        return false;
    }
    within_dir(&app_data.join("brain"), target)
}

pub fn transcript_path(app_data: &Path, conv_id: &str) -> Option<PathBuf> {
    brain_path(app_data, conv_id, &[".system_generated", "logs", "transcript.jsonl"])
}

pub fn swarm_dir(app_data: &Path, conv_id: &str) -> Option<PathBuf> {
    brain_path(app_data, conv_id, &[".system_generated", "swarm"])
}

pub fn unquote(raw: &str) -> String {
    let s = raw.trim();
    if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') {
        if let Ok(v) = serde_json::from_str::<String>(s) {
            return v;
        }
        return s[1..s.len() - 1].to_string();
    }
    s.to_string()
}

pub fn value_str(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => unquote(s),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

pub fn one_line(s: &str, max_chars: usize) -> String {
    let mut out = String::with_capacity(s.len().min(max_chars + 16));
    let mut prev_ws = false;
    for ch in s.trim().chars() {
        if ch.is_whitespace() {
            if !prev_ws && !out.is_empty() {
                out.push(' ');
            }
            prev_ws = true;
        } else {
            out.push(ch);
            prev_ws = false;
        }
        if out.chars().count() >= max_chars + 2 {
            break;
        }
    }
    if out.chars().count() > max_chars {
        let mut t: String = out.chars().take(max_chars.saturating_sub(1)).collect();
        t.push('…');
        t
    } else {
        out
    }
}

pub fn humanize_model(raw: &str) -> String {
    let s = raw.trim();
    if s.is_empty() {
        return String::new();
    }
    let lower = s.to_lowercase();
    if lower.contains("neon") {
        if lower.contains("xhigh") || lower.contains("extra") {
            return "Neon XHigh".into();
        }
        if lower.contains("high") {
            return "Neon High".into();
        }
        if lower.contains("med") {
            return "Neon Med".into();
        }
        if lower.contains("low") {
            return "Neon Low".into();
        }
        return "Neon".into();
    }
    if lower.contains("carbon") {
        return if lower.contains("high") {
            "Carbon High".into()
        } else if lower.contains("low") {
            "Carbon Low".into()
        } else {
            "Carbon".into()
        };
    }
    if lower.contains("helium") {
        return if lower.contains("high") {
            "Helium High".into()
        } else if lower.contains("med") {
            "Helium Med".into()
        } else {
            "Helium".into()
        };
    }
    if lower.contains("hydrogen") {
        return if lower.contains("high") {
            "Hydrogen High".into()
        } else if lower.contains("low") {
            "Hydrogen Low".into()
        } else {
            "Hydrogen".into()
        };
    }
    if lower.contains("flash_lite") || lower.contains("flash-lite") {
        return "Flash Lite".into();
    }
    if lower.contains("flash") {
        return "Flash".into();
    }
    if lower.contains("pro") {
        return "Pro".into();
    }
    one_line(s, 24)
}

pub fn thinking_heading(thinking: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    if thinking.is_empty() {
        return String::new();
    }
    let re = RE.get_or_init(|| Regex::new(r"(?m)(?:^|\n)\s*\*\*([^*\n]{3,96})\*\*\s*(?:\n|$)").unwrap());
    re.captures_iter(thinking)
        .last()
        .and_then(|c| c.get(1))
        .map(|m| one_line(m.as_str(), 72))
        .unwrap_or_default()
}

pub fn parse_checklist_steps(raw: Option<&Value>) -> Vec<ChecklistItem> {
    let parsed_val: Option<Value> = match raw {
        Some(Value::Array(_)) => raw.cloned(),
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return Vec::new();
            }
            match serde_json::from_str::<Value>(trimmed) {
                Ok(Value::String(inner)) => serde_json::from_str::<Value>(&inner).ok(),
                Ok(v) => Some(v),
                Err(_) => None,
            }
        }
        _ => None,
    };
    let Some(Value::Array(arr)) = parsed_val else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let title = one_line(obj.get("title").and_then(|v| v.as_str()).unwrap_or(""), 160);
        if title.is_empty() {
            continue;
        }
        let st_raw = obj
            .get("status")
            .and_then(|v| v.as_str())
            .unwrap_or("pending")
            .trim()
            .to_lowercase();
        let status = match st_raw.as_str() {
            "pending" | "in_progress" | "done" | "skipped" | "failed" => st_raw,
            _ => "pending".to_string(),
        };
        out.push(ChecklistItem { title, status });
        if out.len() >= 20 {
            break;
        }
    }
    out
}

pub fn finalize_completed_checklist_items(items: &mut [ChecklistItem]) -> bool {
    let mut in_progress = 0usize;
    let mut pending = 0usize;
    let mut failed = 0usize;
    for it in items.iter() {
        match it.status.as_str() {
            "done" | "skipped" => {}
            "in_progress" => in_progress += 1,
            "failed" => failed += 1,
            _ => pending += 1,
        }
    }
    if in_progress > 0 && pending == 0 && failed == 0 {
        for it in items.iter_mut() {
            if it.status == "in_progress" {
                it.status = "done".into();
            }
        }
        return true;
    }
    false
}

pub fn summarize_checklist(items: &[ChecklistItem]) -> Option<ChecklistSummary> {
    if items.is_empty() {
        return None;
    }
    let mut done = 0;
    let mut in_progress = 0;
    let mut failed = 0;
    let mut skipped = 0;
    let mut current_title = String::new();
    let mut first_pending = String::new();
    for it in items {
        match it.status.as_str() {
            "done" => done += 1,
            "in_progress" => {
                in_progress += 1;
                if current_title.is_empty() {
                    current_title = it.title.clone();
                }
            }
            "failed" => failed += 1,
            "skipped" => skipped += 1,
            _ => {
                if first_pending.is_empty() {
                    first_pending = it.title.clone();
                }
            }
        }
    }
    let total = items.len();
    if current_title.is_empty() {
        if done == total {
            current_title = "All steps completed".into();
        } else if !first_pending.is_empty() {
            current_title = first_pending;
        }
    }
    Some(ChecklistSummary {
        done,
        in_progress,
        failed,
        skipped,
        total,
        current_title,
    })
}

pub fn describe_tool_call(tc: &Value) -> String {
    let name = tc.get("name").and_then(|v| v.as_str()).unwrap_or("");
    if name.is_empty() {
        return String::new();
    }
    match name {
        "swarm_wait" => return "Waiting for posts".into(),
        "read_board" => return "Reading the board".into(),
        "post_message" => return "Posting to the board".into(),
        _ => {}
    }
    let args = tc.get("args").and_then(|v| v.as_object());
    if name == "update_focus" {
        let f = value_str(args.and_then(|a| a.get("focus")));
        if !f.is_empty() {
            return one_line(&f, 72);
        }
    }
    if name == "update_steps" {
        let items = parse_checklist_steps(args.and_then(|a| a.get("steps")));
        if let Some(sum) = summarize_checklist(&items) {
            if sum.current_title.is_empty() {
                return format!("Steps {}/{}", sum.done, sum.total);
            }
            return format!("Steps {}/{} · {}", sum.done, sum.total, one_line(&sum.current_title, 52));
        }
    }
    if let Some(a) = args {
        let summary = value_str(a.get("toolSummary").or_else(|| a.get("toolAction")));
        if !summary.is_empty() {
            return one_line(&summary, 72);
        }
        let path_val = value_str(
            a.get("Path")
                .or_else(|| a.get("AbsolutePath"))
                .or_else(|| a.get("TargetFile")),
        );
        if !path_val.is_empty() {
            let verb = match name {
                "read_file" => Some("Read"),
                "write_file" => Some("Write"),
                "edit_file" => Some("Edit"),
                _ => None,
            };
            if let Some(v) = verb {
                let base = Path::new(&path_val)
                    .file_name()
                    .and_then(|x| x.to_str())
                    .unwrap_or(&path_val);
                return format!("{} {}", v, base);
            }
        }
        if name == "code_search" {
            let q = value_str(a.get("Query"));
            if !q.is_empty() {
                return one_line(&format!("Search {}", q), 72);
            }
        }
        if name == "swarm" {
            let act = value_str(a.get("action"));
            if !act.is_empty() {
                let nm = value_str(a.get("name"));
                return one_line(&format!("swarm {} {}", act, nm), 72);
            }
        }
    }
    name.to_string()
}

pub fn is_ui_only_system_message(step: &Value) -> bool {
    let typ = step.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let src = step.get("source").and_then(|v| v.as_str()).unwrap_or("");
    let status = step.get("status").and_then(|v| v.as_str()).unwrap_or("");
    let has_err = step.get("error").and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false);
    let has_content = step.get("content").and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false);
    let has_media = step.get("media").and_then(|v| v.as_array()).map(|a| !a.is_empty()).unwrap_or(false);
    typ == "SYSTEM_MESSAGE" && src == "SYSTEM_SDK" && status == "DONE" && !has_err && !has_content && !has_media
}

pub fn read_tail_lines(path: &Path, size: u64, max_bytes: u64) -> (Vec<String>, bool) {
    let start = size.saturating_sub(max_bytes);
    let len = size.saturating_sub(start) as usize;
    if len == 0 {
        return (Vec::new(), false);
    }
    let Ok(mut f) = File::open(path) else {
        return (Vec::new(), false);
    };
    if start > 0 && f.seek(SeekFrom::Start(start)).is_err() {
        return (Vec::new(), false);
    }
    let mut buf = vec![0u8; len];
    let n = f.read(&mut buf).unwrap_or(0);
    let mut text = String::from_utf8_lossy(&buf[..n]).into_owned();
    if start > 0 {
        if let Some(pos) = text.find('\n') {
            text = text[pos + 1..].to_string();
        } else {
            text.clear();
        }
    }
    let lines = text
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| l.to_string())
        .collect();
    (lines, start > 0)
}

fn turn_ended(lines: &[String]) -> bool {
    let mut results = Vec::new();
    for line in lines.iter().rev() {
        let Ok(step) = serde_json::from_str::<Value>(line) else {
            return false;
        };
        if is_ui_only_system_message(&step) {
            continue;
        }
        let typ = step.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if typ == "GENERIC" {
            results.insert(0, step);
            continue;
        }
        if typ != "PLANNER_RESPONSE" {
            return false;
        }
        let calls = step
            .get("tool_calls")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        if calls.is_empty() {
            return results.is_empty();
        }
        if let Some(idx) = calls.iter().position(|c| c.get("name").and_then(|n| n.as_str()) == Some("swarm_wait")) {
            return results.len() >= calls.len()
                && results[idx].get("status").and_then(|s| s.as_str()) == Some("DONE");
        }
        return false;
    }
    false
}

fn summarize_lines(lines: &[String], mtime: i64, is_partial: bool) -> (TranscriptSummary, bool) {
    let mut steps = lines.len();
    let mut activity = String::new();
    let mut activity_kind = String::new();
    let mut last: Option<LastStepInfo> = None;
    let mut saw_step_index = false;
    let mut bounded = !is_partial;

    for (idx, line) in lines.iter().enumerate().rev() {
        let Ok(step) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if !saw_step_index {
            if let Some(si) = step.get("step_index").and_then(|v| v.as_i64()) {
                if si >= 0 {
                    steps = steps.max((si as usize) + 1 + (lines.len() - 1 - idx));
                    saw_step_index = true;
                }
            }
        }
        if is_ui_only_system_message(&step) {
            continue;
        }
        if last.is_none() {
            last = Some(LastStepInfo {
                step_type: step.get("type").and_then(|v| v.as_str()).unwrap_or("").into(),
                status: step.get("status").and_then(|v| v.as_str()).unwrap_or("").into(),
                error: step.get("error").and_then(|v| v.as_str()).map(|s| one_line(s, 200)).unwrap_or_default(),
            });
        }
        let typ = step.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if typ == "USER_INPUT" {
            bounded = true;
            break;
        }
        if typ != "PLANNER_RESPONSE" {
            continue;
        }
        let calls = step.get("tool_calls").and_then(|v| v.as_array());
        if let Some(arr) = calls {
            if arr.iter().any(|tc| tc.get("name").and_then(|n| n.as_str()) == Some("swarm_wait")) {
                bounded = true;
                break;
            }
            let labeled = arr.iter().rev().map(describe_tool_call).find(|s| !s.is_empty());
            if let Some(lbl) = labeled {
                activity = lbl;
                activity_kind = "tool".into();
                bounded = true;
                break;
            }
        }
        let heading = step.get("thinking").and_then(|v| v.as_str()).map(thinking_heading).unwrap_or_default();
        if !heading.is_empty() {
            activity = heading;
            activity_kind = "thinking".into();
            bounded = true;
            break;
        }
    }

    let idle = turn_ended(lines);
    let clean_idle = idle
        && !last
            .as_ref()
            .map(|l| l.step_type == "ERROR_MESSAGE" || l.status == "ERROR")
            .unwrap_or(false);
    let mut checklist_summary: Option<ChecklistSummary> = None;
    let mut focus = String::new();
    for line in lines.iter().rev() {
        if checklist_summary.is_some() && !focus.is_empty() {
            break;
        }
        let has_steps = checklist_summary.is_none() && line.contains("\"update_steps\"");
        let has_focus = focus.is_empty() && line.contains("\"update_focus\"");
        if !has_steps && !has_focus {
            continue;
        }
        let Ok(step) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if step.get("type").and_then(|v| v.as_str()) != Some("PLANNER_RESPONSE") {
            continue;
        }
        if let Some(arr) = step.get("tool_calls").and_then(|v| v.as_array()) {
            for tc in arr.iter().rev() {
                let nm = tc.get("name").and_then(|v| v.as_str()).unwrap_or("");
                if has_steps && checklist_summary.is_none() && nm == "update_steps" {
                    let mut items = parse_checklist_steps(tc.get("args").and_then(|a| a.get("steps")));
                    if clean_idle {
                        finalize_completed_checklist_items(&mut items);
                    }
                    checklist_summary = summarize_checklist(&items);
                } else if has_focus && focus.is_empty() && nm == "update_focus" {
                    let f = value_str(tc.get("args").and_then(|a| a.get("focus")));
                    if !f.is_empty() {
                        focus = one_line(&f, 100);
                    }
                }
            }
        }
    }

    (
        TranscriptSummary {
            steps,
            activity,
            activity_kind,
            last,
            idle,
            mtime,
            background: false,
            bg_commands: Vec::new(),
            checklist_summary,
            focus,
            key: String::new(),
        },
        bounded,
    )
}

pub fn summarize_transcript(app_data: &Path, conv_id: &str, skip_read: bool) -> TranscriptSummary {
    let Some(path) = transcript_path(app_data, conv_id) else {
        return TranscriptSummary {
            idle: true,
            key: "none".into(),
            ..Default::default()
        };
    };
    if !ok_brain_file(app_data, &path) {
        return TranscriptSummary {
            idle: true,
            key: "none".into(),
            ..Default::default()
        };
    }
    let st = stat_of(&path);
    if st.size <= 0 {
        return TranscriptSummary {
            idle: true,
            key: "none".into(),
            ..Default::default()
        };
    }
    if let Ok(guard) = transcript_cache().lock() {
        if let Some(hit) = guard.get(&path) {
            if hit.key == st.sig || skip_read {
                return hit.clone();
            }
        }
    }
    let size_u = st.size as u64;
    let (mut lines, mut partial) = read_tail_lines(&path, size_u, TRANSCRIPT_TAIL_BYTES);
    let (mut summary, bounded) = summarize_lines(&lines, st.mtime, partial);
    if !bounded && partial && size_u > TRANSCRIPT_TAIL_BYTES {
        let res = read_tail_lines(&path, size_u, TRANSCRIPT_MAX_TAIL_BYTES);
        lines = res.0;
        partial = res.1;
        summary = summarize_lines(&lines, st.mtime, partial).0;
    }
    summary.key = st.sig;
    if let Ok(mut guard) = transcript_cache().lock() {
        if guard.len() > 256 {
            guard.clear();
        }
        guard.insert(path, summary.clone());
    }
    summary
}

// ---------------------------------------------------------------------------
// Persistent meta_cache.json (projects + conversation titles)
// ---------------------------------------------------------------------------

fn meta_cache_path() -> Option<PathBuf> {
    let dirs = find_app_data_dirs();
    dirs.first()
        .map(|d| d.join("sidecar_data").join("swarm-studio").join("meta_cache.json"))
}

fn decode_workspace_uri(uri: &str) -> String {
    let mut s = uri.trim();
    if s.is_empty() {
        return String::new();
    }
    let lower = s.to_ascii_lowercase();
    if lower.starts_with("file:///") {
        s = &s[8..];
    } else if lower.starts_with("file://") {
        s = &s[7..];
    }
    let bytes = s.as_bytes();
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
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out)
        .trim_end_matches(|c| c == '/' || c == '\\')
        .to_string()
}

fn project_name_from_ws(ws_path: &str) -> String {
    let norm = ws_path.replace('\\', "/");
    let trimmed = norm.trim_end_matches('/');
    if trimmed.is_empty() {
        return String::new();
    }
    trimmed
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(trimmed)
        .to_string()
}

fn summaries_db_sig(app_dirs: &[PathBuf]) -> String {
    let mut parts = Vec::with_capacity(app_dirs.len() * 2);
    for d in app_dirs {
        let db = d.join("conversation_summaries.db");
        let wal = d.join("conversation_summaries.db-wal");
        parts.push(stat_of(&db).sig);
        parts.push(stat_of(&wal).sig);
    }
    parts.join("|")
}

fn merge_project_entry(projects: &mut HashMap<String, ProjectMeta>, pid: String, name: String, ws_path: String) {
    if pid.is_empty() || pid == "outside-of-project" {
        return;
    }
    if let Some(existing) = projects.get_mut(&pid) {
        let existing_placeholder = existing.name.is_empty() || existing.name.starts_with("Project ");
        if existing_placeholder && !name.is_empty() && !name.starts_with("Project ") {
            existing.name = name;
        }
        if existing.workspace_path.is_empty() && !ws_path.is_empty() {
            existing.workspace_path = ws_path;
        }
        return;
    }
    let final_name = if !name.is_empty() {
        name
    } else {
        format!("Project {}", &pid[..pid.len().min(8)])
    };
    projects.insert(
        pid,
        ProjectMeta {
            name: final_name,
            workspace_path: ws_path,
        },
    );
}

fn load_from_summaries_dbs(
    app_dirs: &[PathBuf],
    projects: &mut HashMap<String, ProjectMeta>,
    convs: &mut HashMap<String, ConvMeta>,
) {
    use rusqlite::{Connection, OpenFlags};

    // Process Desktop (non-CLI) DBs first so CLI `default-cli-project` rows merge cleanly.
    let mut ordered_dirs: Vec<&PathBuf> = app_dirs.iter().collect();
    ordered_dirs.sort_by_key(|d| {
        let lower = d.to_string_lossy().to_ascii_lowercase();
        if lower.contains("cli") { 1 } else { 0 }
    });

    // Build normalized workspace path -> project_id lookup from existing projects.
    let mut ws_to_pid: HashMap<String, String> = HashMap::new();
    for (pid, info) in projects.iter() {
        if pid.is_empty() || pid == "outside-of-project" || info.workspace_path.is_empty() {
            continue;
        }
        let norm = info.workspace_path.replace('\\', "/").trim_end_matches('/').to_lowercase();
        if !norm.is_empty() {
            ws_to_pid.entry(norm).or_insert_with(|| pid.clone());
        }
    }

    for app_data in ordered_dirs {
        let db_path = app_data.join("conversation_summaries.db");
        if !db_path.is_file() {
            continue;
        }
        let Ok(conn) = Connection::open_with_flags(
            &db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) else {
            continue;
        };
        let _ = conn.busy_timeout(std::time::Duration::from_millis(500));
        let Ok(mut stmt) = conn.prepare(
            "SELECT conversation_id, title, project_id, workspace_uris \
             FROM conversation_summaries \
             WHERE length(conversation_id) >= 8",
        ) else {
            continue;
        };
        let Ok(rows) = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0).unwrap_or_default(),
                row.get::<_, String>(1).unwrap_or_default(),
                row.get::<_, String>(2).unwrap_or_default(),
                row.get::<_, String>(3).unwrap_or_default(),
            ))
        }) else {
            continue;
        };

        for row in rows.flatten() {
            let (conv_id, title, raw_pid, raw_uris) = row;
            if conv_id.is_empty() {
                continue;
            }
            let ws_path = if raw_uris.trim().starts_with('[') {
                serde_json::from_str::<Vec<String>>(&raw_uris)
                    .ok()
                    .and_then(|arr| arr.into_iter().find(|u| !u.trim().is_empty()))
                    .map(|u| decode_workspace_uri(&u))
                    .unwrap_or_default()
            } else {
                String::new()
            };
            let ws_norm = ws_path.replace('\\', "/").trim_end_matches('/').to_lowercase();

            let is_placeholder_pid = raw_pid.is_empty()
                || raw_pid == "outside-of-project"
                || raw_pid == "default-cli-project";
            let eff_pid = if !is_placeholder_pid {
                raw_pid
            } else if !ws_norm.is_empty() {
                if let Some(existing) = ws_to_pid.get(&ws_norm) {
                    existing.clone()
                } else {
                    let mut h = Sha256::new();
                    h.update(ws_norm.as_bytes());
                    let digest = h.finalize();
                    let hex_str: String = digest.iter().take(6).map(|b| format!("{:02x}", b)).collect();
                    format!("ws-{}", hex_str)
                }
            } else {
                String::new()
            };

            if !eff_pid.is_empty() {
                if !ws_norm.is_empty() {
                    ws_to_pid.entry(ws_norm).or_insert_with(|| eff_pid.clone());
                }
                let pname = project_name_from_ws(&ws_path);
                merge_project_entry(projects, eff_pid.clone(), pname, ws_path);
            }

            let title_clean = title.trim().to_string();
            let entry = convs.entry(conv_id).or_default();
            if entry.title.is_empty() && !title_clean.is_empty() {
                entry.title = title_clean;
            }
            let preserve_local = entry.project_id.starts_with("local-");
            if !preserve_local
                && !eff_pid.is_empty()
                && (entry.project_id.is_empty()
                    || entry.project_id == "outside-of-project"
                    || entry.project_id == "default-cli-project")
            {
                entry.project_id = eff_pid;
            }
        }
    }
}

pub fn hydrate_meta_cache() {
    let now = now_ms();
    let mut st = meta_cache().lock().unwrap();
    if st.last_check_ms > 0 && now - st.last_check_ms < 5000 && !st.projects.is_empty() {
        return;
    }
    st.last_check_ms = now;

    let app_dirs = find_app_data_dirs();
    let meta_path = app_dirs
        .first()
        .map(|d| d.join("sidecar_data").join("swarm-studio").join("meta_cache.json"));
    let cur_meta_sig = meta_path.as_deref().map(|p| stat_of(p).sig).unwrap_or_default();
    let cur_db_sig = summaries_db_sig(&app_dirs);
    let mut corrupt_meta = false;

    if cur_meta_sig != st.meta_sig {
        if let Some(ref p) = meta_path {
            if p.is_file() {
                match fs::read_to_string(p) {
                    Ok(raw) => match serde_json::from_str::<MetaCacheDisk>(&raw) {
                        Ok(parsed) => {
                            for (pid, info) in parsed.projects {
                                merge_project_entry(&mut st.projects, pid, info.name, info.workspace_path);
                            }
                            for (cid, info) in parsed.convs {
                                let entry = st.convs.entry(cid).or_default();
                                if !info.title.is_empty() && entry.title.is_empty() {
                                    entry.title = info.title;
                                }
                                if !info.project_id.is_empty()
                                    && info.project_id != "outside-of-project"
                                    && (entry.project_id.is_empty() || info.project_id.starts_with("local-"))
                                {
                                    entry.project_id = info.project_id;
                                }
                            }
                        }
                        Err(_) => {
                            corrupt_meta = true;
                        }
                    },
                    Err(_) => {
                        corrupt_meta = true;
                    }
                }
            }
        }
        st.meta_sig = cur_meta_sig;
    }

    if cur_db_sig != st.db_sig || st.projects.is_empty() {
        let st_ref = &mut *st;
        load_from_summaries_dbs(&app_dirs, &mut st_ref.projects, &mut st_ref.convs);
        st_ref.db_sig = cur_db_sig;
    }

    if corrupt_meta && !st.projects.is_empty() {
        save_meta_cache_locked(&st);
        if let Some(ref p) = meta_path {
            st.meta_sig = stat_of(p).sig;
        }
    }
}

fn save_meta_cache_locked(st: &MetaCacheState) {
    use std::io::Write;
    let Some(p) = meta_cache_path() else {
        return;
    };
    if let Some(parent) = p.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let mut disk = MetaCacheDisk::default();
    for (k, v) in &st.projects {
        if !v.name.is_empty() && !v.name.starts_with("Project ") {
            disk.projects.insert(k.clone(), v.clone());
        }
    }
    for (k, v) in st.convs.iter().take(500) {
        if !v.title.is_empty() || !v.project_id.is_empty() {
            disk.convs.insert(k.clone(), v.clone());
        }
    }
    let Ok(json_str) = serde_json::to_string_pretty(&disk) else {
        return;
    };
    let tmp = p.with_file_name(format!("meta_cache.json.tmp.{}", std::process::id()));
    let write_ok = (|| -> std::io::Result<()> {
        let mut f = File::create(&tmp)?;
        f.write_all(json_str.as_bytes())?;
        f.sync_all()?;
        Ok(())
    })();
    if write_ok.is_err() {
        let _ = fs::remove_file(&tmp);
        return;
    }
    if fs::rename(&tmp, &p).is_err() {
        let _ = fs::remove_file(&p);
        if fs::rename(&tmp, &p).is_err() {
            let _ = fs::remove_file(&tmp);
        }
    }
}

pub fn get_cached_project(project_id: &str) -> ProjectMeta {
    hydrate_meta_cache();
    if project_id.is_empty() || project_id == "outside-of-project" {
        return ProjectMeta {
            name: "General".into(),
            workspace_path: String::new(),
        };
    }
    let st = meta_cache().lock().unwrap();
    if let Some(info) = st.projects.get(project_id) {
        return info.clone();
    }
    ProjectMeta {
        name: format!("Project {}", &project_id[..project_id.len().min(8)]),
        workspace_path: String::new(),
    }
}

pub fn get_cached_conv_meta(conv_id: &str) -> Option<ConvMeta> {
    hydrate_meta_cache();
    let st = meta_cache().lock().unwrap();
    st.convs.get(conv_id).cloned()
}

pub fn infer_project_from_path(inferred: &str) -> Option<(String, ProjectMeta)> {
    if inferred.is_empty() {
        return None;
    }
    hydrate_meta_cache();
    let norm = inferred.replace('\\', "/").trim_end_matches('/').to_lowercase();
    let st = meta_cache().lock().unwrap();
    for (pid, info) in &st.projects {
        if info.workspace_path.is_empty() {
            continue;
        }
        let ws = info.workspace_path.replace('\\', "/").trim_end_matches('/').to_lowercase();
        if norm == ws || norm.starts_with(&format!("{}/", ws)) {
            return Some((pid.clone(), info.clone()));
        }
    }
    None
}

pub fn resolve_or_register_workspace_project(ws_path: &str) -> (String, ProjectMeta) {
    let trimmed = ws_path.trim().trim_end_matches(|c| c == '/' || c == '\\');
    if trimmed.is_empty() {
        return (
            "outside-of-project".into(),
            ProjectMeta {
                name: "General".into(),
                workspace_path: String::new(),
            },
        );
    }
    if let Some(hit) = infer_project_from_path(trimmed) {
        return hit;
    }
    let norm = trimmed.replace('\\', "/").trim_end_matches('/').to_lowercase();
    let mut h = Sha256::new();
    h.update(norm.as_bytes());
    let digest = h.finalize();
    let hex_str: String = digest.iter().take(6).map(|b| format!("{:02x}", b)).collect();
    let pid = format!("ws-{}", hex_str);
    let name = project_name_from_ws(trimmed);
    let meta = ProjectMeta {
        name: if name.is_empty() {
            format!("Project {}", &pid[..pid.len().min(8)])
        } else {
            name
        },
        workspace_path: trimmed.to_string(),
    };
    if let Ok(mut st) = meta_cache().lock() {
        st.projects.entry(pid.clone()).or_insert_with(|| meta.clone());
    }
    (pid, meta)
}

#[derive(Default)]
struct CliHistoryCache {
    sig: String,
    entries: Vec<(i64, String, String)>, // (timestamp_ms, workspace, display_without_btw)
}

fn cli_history_cache() -> &'static Mutex<CliHistoryCache> {
    static CACHE: OnceLock<Mutex<CliHistoryCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(CliHistoryCache::default()))
}

pub fn infer_cli_btw_workspace(title: &str, created_at_ms: i64) -> Option<String> {
    let hist_path = home_dir().join(".gemini").join("antigravity-cli").join("history.jsonl");
    if !hist_path.is_file() {
        return None;
    }
    let st = stat_of(&hist_path);
    let mut cache = cli_history_cache().lock().ok()?;
    if cache.sig != st.sig {
        let size_u = st.size.max(0) as u64;
        let len = size_u.min(64 * 1024) as usize;
        let start = size_u.saturating_sub(len as u64);
        let mut raw = String::new();
        if let Ok(mut f) = File::open(&hist_path) {
            let _ = f.seek(SeekFrom::Start(start));
            let mut buf = vec![0u8; len];
            let n = f.read(&mut buf).unwrap_or(0);
            raw = String::from_utf8_lossy(&buf[..n]).into_owned();
            if start > 0 {
                if let Some(nl) = raw.find('\n') {
                    raw = raw[nl + 1..].to_string();
                }
            }
        }
        let mut entries = Vec::new();
        for line in raw.lines() {
            let Ok(v) = serde_json::from_str::<Value>(line.trim()) else {
                continue;
            };
            let ws = v.get("workspace").and_then(|x| x.as_str()).unwrap_or("").trim();
            let disp = v.get("display").and_then(|x| x.as_str()).unwrap_or("").trim();
            let ts = v.get("timestamp").and_then(|x| x.as_i64()).unwrap_or(0);
            if ws.is_empty() || !disp.to_ascii_lowercase().starts_with("/btw ") {
                continue;
            }
            let body = disp[5..].trim().to_lowercase();
            entries.push((ts, ws.to_string(), body));
        }
        cache.sig = st.sig;
        cache.entries = entries;
    }

    let t_low = title.trim().to_lowercase();
    for (ts, ws, body) in cache.entries.iter().rev() {
        if created_at_ms > 0 && *ts > 0 && (created_at_ms - *ts).abs() <= 60_000 {
            return Some(ws.clone());
        }
        if !t_low.is_empty() && !body.is_empty() {
            let t_pfx: String = t_low.chars().take(28).collect();
            let b_pfx: String = body.chars().take(28).collect();
            if body.contains(&t_pfx) || t_low.contains(&b_pfx) {
                return Some(ws.clone());
            }
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Uploads, Slash Commands, agy binary & Project Creator
// ---------------------------------------------------------------------------

pub fn uploads_dir() -> Option<PathBuf> {
    find_app_data_dirs()
        .first()
        .map(|d| d.join("sidecar_data").join("swarm-studio").join("uploads"))
}

pub fn format_attachments_suffix(attachments: &[String]) -> String {
    let Some(up_dir) = uploads_dir() else {
        return String::new();
    };
    let mut lines = Vec::new();
    for raw in attachments.iter().take(10) {
        if raw.is_empty() || raw.contains('\0') {
            continue;
        }
        let p = PathBuf::from(raw);
        if within_dir(&up_dir, &p) {
            lines.push(format!("[Attached file: {}]", p.display()));
        }
    }
    if lines.is_empty() {
        String::new()
    } else {
        format!("\n\n{}", lines.join("\n"))
    }
}

fn sanitize_filename(name: &str) -> String {
    let base = Path::new(name)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let mut out: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    while out.starts_with('.') {
        out.remove(0);
    }
    if out.is_empty() {
        "file".into()
    } else {
        out.chars().take(80).collect()
    }
}

pub fn save_upload(name: &str, mime_type: &str, data_base64: &str) -> (u16, Value) {
    let Some(dir) = uploads_dir() else {
        return (500, json!({ "ok": false, "error": "AppData directory unavailable." }));
    };
    let b64 = if let Some(pos) = data_base64.find(";base64,") {
        &data_base64[pos + 8..]
    } else {
        data_base64
    };
    let trimmed = b64.trim();
    if trimmed.is_empty() {
        return (400, json!({ "ok": false, "error": "Missing file data." }));
    }
    let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(trimmed) else {
        return (400, json!({ "ok": false, "error": "Invalid base64 payload." }));
    };
    if bytes.is_empty() {
        return (400, json!({ "ok": false, "error": "Uploaded file is empty." }));
    }
    if bytes.len() > UPLOAD_MAX_BYTES {
        return (413, json!({ "ok": false, "error": "File exceeds 8 MB upload limit." }));
    }
    let safe_orig = sanitize_filename(name);
    let mut rnd = [0u8; 4];
    rand::thread_rng().fill_bytes(&mut rnd);
    let rnd_hex: String = rnd.iter().map(|b| format!("{:02x}", b)).collect();
    let file_name = format!("{}-{}-{}", now_ms(), rnd_hex, safe_orig);
    if fs::create_dir_all(&dir).is_err() {
        return (500, json!({ "ok": false, "error": "Could not create uploads directory." }));
    }
    let full = dir.join(&file_name);
    if let Err(e) = fs::write(&full, &bytes) {
        return (500, json!({ "ok": false, "error": e.to_string() }));
    }
    let lower = safe_orig.to_lowercase();
    let is_img = mime_type.to_lowercase().starts_with("image/")
        || lower.ends_with(".png")
        || lower.ends_with(".jpg")
        || lower.ends_with(".jpeg")
        || lower.ends_with(".webp")
        || lower.ends_with(".gif")
        || lower.ends_with(".svg");
    let preview_url = if is_img {
        format!("/api/uploads/preview?name={}", urlencoding_simple(&file_name))
    } else {
        String::new()
    };
    (
        200,
        json!({
            "ok": true,
            "fileName": file_name,
            "name": safe_orig,
            "path": full.to_string_lossy(),
            "size": bytes.len(),
            "mimeType": mime_type,
            "isImage": is_img,
            "previewUrl": preview_url,
        }),
    )
}

const VOICE_AUDIO_MAX_BYTES: usize = 6 * 1024 * 1024;
const VOICE_AUDIO_MAX_AGE_MS: i64 = 2 * 60 * 60 * 1000;

pub fn voice_audio_dir() -> Option<PathBuf> {
    find_app_data_dirs()
        .first()
        .map(|d| d.join("sidecar_data").join("swarm-studio").join("voice_audio"))
}

pub fn is_valid_voice_audio_id(id: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^\d{10,16}-[0-9a-f]{8}\.wav$").unwrap())
        .is_match(id.trim())
}

pub fn save_voice_audio(bytes: &[u8]) -> (u16, Value) {
    if bytes.len() < 44 {
        return (400, json!({ "ok": false, "error": "Audio payload is too short." }));
    }
    if bytes.len() > VOICE_AUDIO_MAX_BYTES {
        return (413, json!({ "ok": false, "error": "Audio exceeds 6 MB limit." }));
    }
    if &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return (400, json!({ "ok": false, "error": "Invalid WAV header." }));
    }
    let Some(dir) = voice_audio_dir() else {
        return (500, json!({ "ok": false, "error": "AppData directory unavailable." }));
    };
    if fs::create_dir_all(&dir).is_err() {
        return (500, json!({ "ok": false, "error": "Could not create voice_audio directory." }));
    }
    // Opportunistically prune old temporary recordings (> 2 hours)
    let cutoff = now_ms() - VOICE_AUDIO_MAX_AGE_MS;
    if let Ok(entries) = fs::read_dir(&dir) {
        for ent in entries.flatten() {
            let p = ent.path();
            if p.extension().and_then(|s| s.to_str()) == Some("wav") {
                if let Ok(meta) = ent.metadata() {
                    if let Ok(mod_t) = meta.modified() {
                        if let Ok(dur) = mod_t.duration_since(std::time::UNIX_EPOCH) {
                            if (dur.as_millis() as i64) < cutoff {
                                let _ = fs::remove_file(&p);
                            }
                        }
                    }
                }
            }
        }
    }
    let mut rnd = [0u8; 4];
    rand::thread_rng().fill_bytes(&mut rnd);
    let rnd_hex: String = rnd.iter().map(|b| format!("{:02x}", b)).collect();
    let file_name = format!("{}-{}.wav", now_ms(), rnd_hex);
    let full = dir.join(&file_name);
    if let Err(e) = fs::write(&full, bytes) {
        return (500, json!({ "ok": false, "error": e.to_string() }));
    }
    (
        200,
        json!({
            "ok": true,
            "audioId": file_name,
            "bytes": bytes.len(),
        }),
    )
}

pub fn resolve_voice_audio_path(audio_id: &str) -> Option<(PathBuf, PathBuf)> {
    let clean = audio_id.trim();
    if !is_valid_voice_audio_id(clean) {
        return None;
    }
    let dir = voice_audio_dir()?;
    let full = dir.join(clean);
    if !full.is_file() || !within_dir(&dir, &full) {
        return None;
    }
    Some((dir, full))
}

pub fn urlencoding_simple(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.' || b == b'~' {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

pub fn read_upload_preview(file_name: &str) -> Result<(String, Vec<u8>), (u16, String)> {
    static RE: OnceLock<Regex> = OnceLock::new();
    if !RE
        .get_or_init(|| Regex::new(r"^\d+-[0-9a-f]{8}-[A-Za-z0-9._-]+$").unwrap())
        .is_match(file_name)
    {
        return Err((400, "Invalid upload filename".into()));
    }
    let Some(dir) = uploads_dir() else {
        return Err((404, "Uploads directory missing".into()));
    };
    let full = dir.join(file_name);
    if !full.is_file() || !within_dir(&dir, &full) {
        return Err((404, "Upload not found".into()));
    }
    let meta = fs::metadata(&full).map_err(|_| (404, "Upload not found".into()))?;
    if meta.len() as usize > UPLOAD_MAX_BYTES {
        return Err((413, "File too large".into()));
    }
    let bytes = fs::read(&full).map_err(|_| (500, "Failed to read file".into()))?;
    let lower = file_name.to_lowercase();
    let ct = if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".gif") {
        "image/gif"
    } else if lower.ends_with(".svg") {
        "image/svg+xml"
    } else {
        "application/octet-stream"
    };
    Ok((ct.to_string(), bytes))
}

fn parse_skill_frontmatter(path: &Path, fallback_name: &str) -> Option<Value> {
    let mut f = File::open(path).ok()?;
    let mut buf = vec![0u8; 2048];
    let n = f.read(&mut buf).ok()?;
    let raw = String::from_utf8_lossy(&buf[..n]);
    let mut name = fallback_name.to_string();
    let mut desc = String::new();
    static FM_RE: OnceLock<Regex> = OnceLock::new();
    if let Some(cap) = FM_RE
        .get_or_init(|| Regex::new(r"(?s)^---\r?\n(.*?)\r?\n---").unwrap())
        .captures(&raw)
    {
        let fm = cap.get(1).unwrap().as_str();
        let mut reading_desc = false;
        let mut acc = Vec::new();
        for line in fm.lines() {
            if reading_desc {
                if line.starts_with(' ') || line.starts_with('\t') {
                    acc.push(line.trim());
                    continue;
                } else if !line.trim().is_empty() {
                    reading_desc = false;
                }
            }
            if let Some(v) = line.strip_prefix("name:") {
                let u = unquote(v);
                if !u.is_empty() {
                    name = u;
                }
            } else if let Some(v) = line.strip_prefix("description:") {
                let t = v.trim();
                if t == ">" || t == ">-" || t == "|" || t.is_empty() {
                    reading_desc = true;
                } else {
                    desc = unquote(t);
                }
            }
        }
        if desc.is_empty() && !acc.is_empty() {
            desc = acc.join(" ");
        }
    }
    Some(json!({
        "cmd": format!("/{}", name),
        "name": name,
        "description": one_line(if desc.is_empty() { "Installed skill" } else { &desc }, 140),
        "category": "skill",
        "ptyOnly": false,
    }))
}

pub fn list_slash_commands() -> Value {
    let commands = json!([
        { "cmd": "/btw", "name": "btw", "description": "Ask a quick parallel side question right inside Workspace (no terminal popup)", "category": "command", "ptyOnly": false },
        { "cmd": "/plan", "name": "plan", "description": "Create a careful step-by-step plan before making edits", "category": "command", "ptyOnly": false },
        { "cmd": "/swarm", "name": "swarm", "description": "Coordinate multiple parallel agents on a shared board", "category": "command", "ptyOnly": false },
        { "cmd": "/boost", "name": "boost", "description": "Deep thinking, strategic planning, and rigorous verification", "category": "command", "ptyOnly": false },
        { "cmd": "/goal", "name": "goal", "description": "Autonomously work until the goal is fully achieved", "category": "command", "ptyOnly": false },
        { "cmd": "/grill-me", "name": "grill-me", "description": "Align on design decisions through an interactive interview", "category": "command", "ptyOnly": false },
        { "cmd": "/compact", "name": "compact", "description": "Summarize long context to free up the context window", "category": "command", "ptyOnly": false },
        { "cmd": "/schedule", "name": "schedule", "description": "Run an instruction on a recurring schedule or one-time timer", "category": "command", "ptyOnly": false },
        { "cmd": "/learn", "name": "learn", "description": "Persist lessons or setup instructions for future tasks", "category": "command", "ptyOnly": false },
        { "cmd": "/teamwork", "name": "teamwork", "description": "Delegate a large project across a team of autonomous agents", "category": "command", "ptyOnly": false },
        { "cmd": "/browser", "name": "browser", "description": "Browse, search, or interact with live web pages", "category": "command", "ptyOnly": false },
        { "cmd": "/model", "name": "model", "description": "Switch the active model mid-session (agy PTY)", "category": "command", "ptyOnly": true },
        { "cmd": "/effort", "name": "effort", "description": "Adjust reasoning effort level: low/medium/high/xhigh/max (agy PTY)", "category": "command", "ptyOnly": true },
        { "cmd": "/usage", "name": "usage", "description": "Show plan quota and usage summary (agy PTY)", "category": "command", "ptyOnly": true },
        { "cmd": "/clear", "name": "clear", "description": "Start a fresh session in agy CLI (agy PTY)", "category": "command", "ptyOnly": true },
    ]);

    let mut seen = HashSet::new();
    let mut skills = Vec::new();
    let cfg = home_dir().join(".gemini").join("config");

    let mut scan = |root: PathBuf| {
        for entry in safe_readdir(&root) {
            if entry.starts_with('.') {
                continue;
            }
            let sf = root.join(&entry).join("SKILL.md");
            if sf.is_file() {
                if let Some(obj) = parse_skill_frontmatter(&sf, &entry) {
                    if let Some(nm) = obj.get("name").and_then(|v| v.as_str()) {
                        if seen.insert(nm.to_string()) {
                            skills.push(obj);
                        }
                    }
                }
            }
        }
    };
    scan(cfg.join("skills"));
    let plugins_dir = cfg.join("plugins");
    for p in safe_readdir(&plugins_dir) {
        if !p.starts_with('.') {
            scan(plugins_dir.join(p).join("skills"));
        }
    }
    skills.sort_by(|a, b| {
        let an = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let bn = b.get("name").and_then(|v| v.as_str()).unwrap_or("");
        an.cmp(bn)
    });
    json!({ "commands": commands, "skills": skills })
}

pub fn find_agy_binary() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    #[cfg(windows)]
    {
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            candidates.push(PathBuf::from(local).join("agy").join("bin").join("agy.exe"));
        }
        candidates.push(home_dir().join("AppData").join("Local").join("agy").join("bin").join("agy.exe"));
    }
    #[cfg(not(windows))]
    {
        candidates.push(home_dir().join(".local").join("bin").join("agy"));
        candidates.push(PathBuf::from("/usr/local/bin/agy"));
        candidates.push(PathBuf::from("/opt/homebrew/bin/agy"));
    }
    for c in candidates {
        if c.is_file() {
            return Some(c);
        }
    }
    let path_env = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_env) {
        #[cfg(windows)]
        let full = dir.join("agy.exe");
        #[cfg(not(windows))]
        let full = dir.join("agy");
        if full.is_file() {
            return Some(full);
        }
    }
    None
}

pub fn create_project(folder_path: &str, create_dir: bool) -> (u16, Value) {
    hydrate_meta_cache();
    let raw = folder_path.trim();
    if raw.is_empty() || raw.contains('\0') {
        return (400, json!({ "ok": false, "error": "Project folder path is required." }));
    }
    let p = Path::new(raw);
    if !p.is_absolute() {
        return (400, json!({ "ok": false, "error": "Folder path must be absolute." }));
    }
    if p.components().any(|c| matches!(c, Component::ParentDir)) {
        return (400, json!({ "ok": false, "error": "Path traversal (..) is not allowed." }));
    }
    if !p.exists() {
        if create_dir {
            if let Err(e) = fs::create_dir_all(p) {
                return (400, json!({ "ok": false, "error": e.to_string() }));
            }
        } else {
            return (400, json!({ "ok": false, "error": "Folder does not exist. Check 'Create folder if missing'." }));
        }
    }
    if !p.is_dir() {
        return (400, json!({ "ok": false, "error": "Selected path is not a directory." }));
    }
    let resolved = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    // Strip Windows verbatim prefix `\\?\` for cleaner UI display
    let disp = {
        let s = resolved.to_string_lossy().to_string();
        s.strip_prefix(r"\\?\").map(|x| x.to_string()).unwrap_or(s)
    };
    let norm = disp.replace('\\', "/").to_lowercase();
    let mut hasher = Sha256::new();
    hasher.update(norm.as_bytes());
    let hex = format!("{:x}", hasher.finalize());
    let project_id = format!("local-{}", &hex[..12]);
    let name = Path::new(&disp)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(&disp)
        .to_string();

    {
        let mut st = meta_cache().lock().unwrap();
        st.projects.insert(
            project_id.clone(),
            ProjectMeta {
                name: name.clone(),
                workspace_path: disp.clone(),
            },
        );
        save_meta_cache_locked(&st);
    }

    (
        200,
        json!({
            "ok": true,
            "project": {
                "id": project_id,
                "name": name,
                "workspacePath": disp,
                "count": 0,
                "runningCount": 0,
                "btwCount": 0,
                "latestUpdatedAt": now_ms(),
            }
        }),
    )
}

pub fn pick_folder_native() -> (u16, Value) {
    match rfd::FileDialog::new()
        .set_title("Select project folder for Swarm Studio")
        .pick_folder()
    {
        Some(path) => (200, json!({ "ok": true, "path": path.to_string_lossy() })),
        None => (200, json!({ "ok": false, "cancelled": true })),
    }
}

fn usage_cache() -> &'static Mutex<(i64, Option<Value>)> {
    static CACHE: OnceLock<Mutex<(i64, Option<Value>)>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new((0, None)))
}

pub async fn get_model_usage(force: bool) -> Value {
    const TTL_MS: i64 = 30_000;
    let now = now_ms();
    if !force {
        if let Ok(guard) = usage_cache().lock() {
            if let Some(ref payload) = guard.1 {
                if now - guard.0 < TTL_MS {
                    return payload.clone();
                }
            }
        }
    }
    let Some(agy_bin) = find_agy_binary() else {
        return json!({ "ok": false, "error": "agy CLI not found", "groups": [] });
    };
    let mut cmd = tokio::process::Command::new(&agy_bin);
    cmd.args(["usage", "--json"]);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let output = match tokio::time::timeout(std::time::Duration::from_secs(10), cmd.output()).await {
        Ok(Ok(out)) => out,
        Ok(Err(e)) => return json!({ "ok": false, "error": e.to_string(), "groups": [] }),
        Err(_) => return json!({ "ok": false, "error": "agy usage timed out", "groups": [] }),
    };
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let err = if stderr.is_empty() {
            "agy usage returned an error".to_string()
        } else {
            stderr.chars().take(260).collect()
        };
        return json!({ "ok": false, "error": err, "groups": [] });
    }
    let Ok(parsed) = serde_json::from_slice::<Value>(&output.stdout) else {
        return json!({ "ok": false, "error": "Invalid JSON from agy usage", "groups": [] });
    };
    let data = parsed
        .get("command")
        .and_then(|c| c.get("data"))
        .cloned()
        .unwrap_or_else(|| json!({}));
    let raw_groups = data
        .get("groups")
        .and_then(|g| g.as_array())
        .cloned()
        .unwrap_or_default();
    let groups: Vec<Value> = raw_groups
        .into_iter()
        .map(|g| {
            let name = g.get("name").and_then(|v| v.as_str()).unwrap_or("Models").to_string();
            let desc = g.get("description").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let raw_buckets = g.get("buckets").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let buckets: Vec<Value> = raw_buckets
                .into_iter()
                .map(|b| {
                    let win = b.get("window").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let label = match win.as_str() {
                        "weekly" => "Weekly limit".to_string(),
                        "5h" => "5h limit".to_string(),
                        _ => b.get("name").and_then(|v| v.as_str()).unwrap_or("Limit").to_string(),
                    };
                    let disabled = b.get("disabled").and_then(|v| v.as_bool()).unwrap_or(false);
                    let frac = b
                        .get("remaining_fraction")
                        .and_then(|v| v.as_f64())
                        .unwrap_or(0.0)
                        .clamp(0.0, 1.0);
                    let pct = (frac * 100.0).round() as i64;
                    let reset_time = b.get("reset_time").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let reset_ts = parse_rfc3339_ms(&reset_time);
                    json!({
                        "id": b.get("id").and_then(|v| v.as_str()).unwrap_or(""),
                        "window": win,
                        "label": label,
                        "remainingFraction": frac,
                        "remainingPct": pct,
                        "resetTime": reset_time,
                        "resetTs": reset_ts,
                        "disabled": disabled,
                        "description": b.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                    })
                })
                .collect();
            json!({ "name": name, "description": desc, "buckets": buckets })
        })
        .collect();
    let payload = json!({
        "ok": true,
        "fetchedAt": now,
        "description": data.get("description").and_then(|v| v.as_str()).unwrap_or(""),
        "groups": groups,
    });
    if let Ok(mut guard) = usage_cache().lock() {
        *guard = (now, Some(payload.clone()));
    }
    payload
}

fn agy_models_cache() -> &'static Mutex<(i64, Option<Value>)> {
    static CACHE: OnceLock<Mutex<(i64, Option<Value>)>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new((0, None)))
}

pub async fn get_agy_models(force: bool) -> Value {
    let now = now_ms();
    if !force {
        if let Ok(guard) = agy_models_cache().lock() {
            if let Some(ref cached) = guard.1 {
                if now - guard.0 < 5 * 60 * 1000 {
                    return cached.clone();
                }
            }
        }
    }
    let Some(bin) = find_agy_binary() else {
        return json!({ "ok": false, "error": "agy CLI not found", "models": [] });
    };
    let mut cmd = tokio::process::Command::new(&bin);
    cmd.arg("models");
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = match tokio::time::timeout(std::time::Duration::from_secs(12), cmd.output()).await {
        Ok(Ok(o)) => o,
        Ok(Err(e)) => return json!({ "ok": false, "error": e.to_string(), "models": [] }),
        Err(_) => return json!({ "ok": false, "error": "agy models timed out", "models": [] }),
    };
    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut models = Vec::new();
    for raw_line in stdout.lines() {
        let line = raw_line.trim();
        if line.is_empty() || !line.contains('\t') {
            continue;
        }
        let mut parts = line.splitn(2, '\t');
        let id = parts.next().unwrap_or("").trim();
        let label = parts.next().unwrap_or(id).trim();
        if !id.is_empty() {
            models.push(json!({ "id": id, "label": if label.is_empty() { id } else { label } }));
        }
    }
    let payload = json!({
        "ok": !models.is_empty(),
        "fetchedAt": now,
        "models": models,
    });
    if !models.is_empty() {
        if let Ok(mut guard) = agy_models_cache().lock() {
            *guard = (now, Some(payload.clone()));
        }
    }
    payload
}

pub async fn get_agy_server_status() -> Value {
    let Some(bin) = find_agy_binary() else {
        return json!({ "ok": false, "running": false, "statusText": "agy CLI not found" });
    };
    let mut cmd = tokio::process::Command::new(&bin);
    cmd.arg("server").arg("status");
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    match tokio::time::timeout(std::time::Duration::from_secs(8), cmd.output()).await {
        Ok(Ok(out)) => {
            let text = format!(
                "{} {}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            );
            let lower = text.to_lowercase();
            let running = lower.contains("running") || (lower.contains("active") && !lower.contains("inactive"));
            json!({
                "ok": true,
                "running": running,
                "statusText": one_line(if text.trim().is_empty() { "inactive" } else { text.trim() }, 180),
            })
        }
        Ok(Err(e)) => json!({ "ok": false, "running": false, "statusText": e.to_string() }),
        Err(_) => json!({ "ok": false, "running": false, "statusText": "agy server status timed out" }),
    }
}

pub async fn control_agy_server(action: &str) -> (u16, Value) {
    let clean = action.trim().to_ascii_lowercase();
    if clean == "status" {
        return (200, get_agy_server_status().await);
    }
    if !matches!(clean.as_str(), "start" | "stop" | "restart") {
        return (400, json!({ "ok": false, "error": "Unsupported server action (use start, stop, or restart)." }));
    }
    let Some(bin) = find_agy_binary() else {
        return (404, json!({ "ok": false, "error": "agy CLI not found." }));
    };
    let mut cmd = tokio::process::Command::new(&bin);
    cmd.arg("server").arg(&clean);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    match tokio::time::timeout(std::time::Duration::from_secs(15), cmd.output()).await {
        Ok(Ok(out)) => {
            let note = one_line(
                &format!(
                    "{} {}",
                    String::from_utf8_lossy(&out.stdout),
                    String::from_utf8_lossy(&out.stderr)
                ),
                180,
            );
            let mut st = get_agy_server_status().await;
            if let Some(obj) = st.as_object_mut() {
                obj.insert("action".into(), json!(clean));
                obj.insert("note".into(), json!(note));
            }
            (200, st)
        }
        Ok(Err(e)) => (500, json!({ "ok": false, "error": e.to_string() })),
        Err(_) => (504, json!({ "ok": false, "error": format!("agy server {} timed out", clean) })),
    }
}

// ---------------------------------------------------------------------------
// Workspace & Brain file preview (realpath-contained + secret blocklist)
// ---------------------------------------------------------------------------

const FILE_PREVIEW_TEXT_MAX_BYTES: usize = 512 * 1024;
const FILE_PREVIEW_IMG_MAX_BYTES: usize = 8 * 1024 * 1024;

const BLOCKED_SECRET_FILENAMES: &[&str] = &[
    "auth_config.json",
    "ca_key.pem",
    "server_key.pem",
    ".poseavsc-credentials.json",
    "id_rsa",
    "id_ed25519",
    "id_ecdsa",
    "id_dsa",
];

fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn decode_file_uri(raw: &str) -> (String, Option<usize>, Option<usize>) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (String::new(), None, None);
    }

    let (before_hash, hash_part) = match trimmed.split_once('#') {
        Some((b, h)) => (b, Some(h)),
        None => (trimmed, None),
    };

    let mut start_line: Option<usize> = None;
    let mut end_line: Option<usize> = None;
    if let Some(h) = hash_part {
        static LINE_RE: OnceLock<Regex> = OnceLock::new();
        let re = LINE_RE.get_or_init(|| Regex::new(r"(?i)^L(\d+)(?:-L?(\d+))?$").unwrap());
        if let Some(caps) = re.captures(h.trim()) {
            let s = caps.get(1).and_then(|m| m.as_str().parse::<usize>().ok()).filter(|&n| n > 0);
            let e = caps.get(2).and_then(|m| m.as_str().parse::<usize>().ok()).filter(|&n| n > 0);
            if let Some(sn) = s {
                start_line = Some(sn);
                end_line = Some(e.map(|en| en.max(sn)).unwrap_or(sn));
            }
        }
    }

    let without_query = before_hash.split('?').next().unwrap_or(before_hash);
    let lower = without_query.to_ascii_lowercase();
    let is_file_uri = lower.starts_with("file://");
    let stripped = if lower.starts_with("file://localhost/") {
        &without_query[16..] // keep leading '/'
    } else if lower.starts_with("file:///") {
        &without_query[7..] // keep leading '/'
    } else if lower.starts_with("file://") {
        &without_query[7..]
    } else {
        without_query
    };

    let mut decoded = if is_file_uri {
        percent_decode_utf8(stripped)
    } else {
        stripped.to_string()
    };

    #[cfg(windows)]
    {
        let bytes = decoded.as_bytes();
        if bytes.len() >= 3
            && bytes[0] == b'/'
            && bytes[1].is_ascii_alphabetic()
            && bytes[2] == b':'
        {
            decoded = decoded[1..].to_string();
        }
        decoded = decoded.replace('/', "\\");
    }
    #[cfg(not(windows))]
    {
        let _ = is_file_uri;
    }

    (decoded, start_line, end_line)
}

fn strip_windows_verbatim(p: &Path) -> String {
    let s = p.to_string_lossy().to_string();
    s.strip_prefix(r"\\?\").map(|x| x.to_string()).unwrap_or(s)
}

fn is_blocked_secret_filename(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    BLOCKED_SECRET_FILENAMES.iter().any(|b| *b == lower)
}

pub fn list_allowed_file_roots() -> Vec<PathBuf> {
    hydrate_meta_cache();
    let mut roots: Vec<PathBuf> = Vec::new();
    let mut push_unique = |p: PathBuf| {
        if p.as_os_str().is_empty() || !p.is_dir() {
            return;
        }
        if !roots.iter().any(|e| e == &p) {
            roots.push(p);
        }
    };

    if let Ok(guard) = meta_cache().lock() {
        for info in guard.projects.values() {
            if !info.workspace_path.trim().is_empty() {
                push_unique(PathBuf::from(info.workspace_path.trim()));
            }
        }
    }
    for app_dir in find_app_data_dirs() {
        push_unique(app_dir.join("brain"));
        push_unique(app_dir.join("sidecar_data").join("swarm-studio").join("uploads"));
    }
    if let Ok(cwd) = std::env::current_dir() {
        push_unique(cwd);
    }
    roots
}

fn image_content_type(ext: &str) -> Option<&'static str> {
    match ext {
        ".png" => Some("image/png"),
        ".jpg" | ".jpeg" => Some("image/jpeg"),
        ".webp" => Some("image/webp"),
        ".gif" => Some("image/gif"),
        ".svg" => Some("image/svg+xml"),
        ".bmp" => Some("image/bmp"),
        ".ico" => Some("image/x-icon"),
        _ => None,
    }
}

pub fn read_workspace_file(raw_uri_or_path: &str) -> Result<Value, (u16, String)> {
    let raw = raw_uri_or_path.trim();
    if raw.is_empty() || raw.contains('\0') {
        return Err((400, "File URI or path is required.".into()));
    }
    let (decoded, start_line, end_line) = decode_file_uri(raw);
    if decoded.is_empty() || decoded.contains('\0') {
        return Err((400, "Invalid file URI or path.".into()));
    }
    let p = Path::new(&decoded);
    if !p.is_absolute() {
        return Err((400, "File path must be absolute.".into()));
    }
    let file_name = p
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();
    if is_blocked_secret_filename(&file_name) {
        return Err((403, "Access to sensitive credential/key files is blocked.".into()));
    }
    if !p.exists() {
        return Err((404, "File not found.".into()));
    }
    if !p.is_file() {
        return Err((400, "Target path is not a regular file.".into()));
    }
    let real = fs::canonicalize(p).map_err(|_| (404, "File could not be resolved.".into()))?;
    let real_name = real
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(&file_name);
    if is_blocked_secret_filename(real_name) {
        return Err((403, "Access to sensitive credential/key files is blocked.".into()));
    }

    let roots = list_allowed_file_roots();
    if !roots.iter().any(|r| within_dir(r, &real)) {
        return Err((403, "Path is outside allowed project workspaces and brain directories.".into()));
    }

    let meta = fs::metadata(&real).map_err(|_| (404, "File metadata unavailable.".into()))?;
    let size = meta.len() as usize;
    let disp_path = strip_windows_verbatim(&real);
    let ext = real
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| format!(".{}", s.to_ascii_lowercase()))
        .unwrap_or_default();

    if let Some(ct) = image_content_type(&ext) {
        if size > FILE_PREVIEW_IMG_MAX_BYTES {
            return Err((413, "Image too large to preview (max 8 MB).".into()));
        }
        return Ok(json!({
            "kind": "image",
            "name": real_name,
            "path": disp_path,
            "ext": ext,
            "contentType": ct,
            "size": size,
            "_path": disp_path,
        }));
    }

    let truncated = size > FILE_PREVIEW_TEXT_MAX_BYTES;
    let mut f = File::open(&real).map_err(|_| (500, "Failed to open file.".into()))?;
    let read_len = size.min(FILE_PREVIEW_TEXT_MAX_BYTES);
    let mut buf = vec![0u8; read_len];
    let n = f.read(&mut buf).map_err(|_| (500, "Failed to read file.".into()))?;
    buf.truncate(n);

    if buf.iter().take(4096).any(|&b| b == 0) {
        return Ok(json!({
            "kind": "binary",
            "name": real_name,
            "path": disp_path,
            "ext": ext,
            "size": size,
            "truncated": truncated,
            "text": "",
            "totalLines": 0,
            "startLine": start_line,
            "endLine": end_line,
        }));
    }

    let text = String::from_utf8_lossy(&buf).into_owned();
    let total_lines = if text.is_empty() { 0 } else { text.lines().count() };
    let clamped_start = start_line.map(|s| if total_lines > 0 { s.min(total_lines) } else { s });
    let clamped_end = end_line.map(|e| {
        let base = clamped_start.unwrap_or(e);
        if total_lines > 0 { e.max(base).min(total_lines) } else { e.max(base) }
    });

    Ok(json!({
        "kind": "text",
        "name": real_name,
        "path": disp_path,
        "ext": ext,
        "size": size,
        "truncated": truncated,
        "text": text,
        "totalLines": total_lines,
        "startLine": clamped_start,
        "endLine": clamped_end,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_file_uri_handles_utf8_and_line_anchors() {
        let (p, s, e) = decode_file_uri(
            "file:///c:/Users/Ulmo/OneDrive/Masa%C3%BCst%C3%BC/Projects/ERP/includes/db.php#L10-L25",
        );
        assert!(p.contains("Masaüstü"));
        assert!(p.ends_with("db.php"));
        assert_eq!(s, Some(10));
        assert_eq!(e, Some(25));

        let (p2, s2, e2) = decode_file_uri(
            "file://localhost/c:/Users/Ulmo/OneDrive/Masaüstü/ag/swarmui/rust/src/tls.rs#L7",
        );
        assert!(p2.contains("Masaüstü"));
        assert!(p2.ends_with("tls.rs"));
        assert_eq!(s2, Some(7));
        assert_eq!(e2, Some(7));
    }

    #[test]
    fn read_workspace_file_blocks_secrets_and_outside_paths() {
        let err_secret = read_workspace_file("file:///c:/Users/Ulmo/.gemini/antigravity/sidecar_data/swarm-studio/auth_config.json");
        assert_eq!(err_secret.unwrap_err().0, 403);

        let err_key = read_workspace_file("file:///c:/Users/Ulmo/.ssh/id_ed25519");
        assert_eq!(err_key.unwrap_err().0, 403);

        #[cfg(windows)]
        {
            let err_out = read_workspace_file("C:\\Windows\\System32\\drivers\\etc\\hosts");
            assert_eq!(err_out.unwrap_err().0, 403);
        }
    }

    #[test]
    fn save_and_resolve_voice_audio_validates_wav_and_id() {
        let (bad_code, _) = save_voice_audio(b"not a valid wav header at all and definitely over forty four bytes long!!");
        assert_eq!(bad_code, 400);
        assert!(resolve_voice_audio_path("../evil.wav").is_none());
        assert!(resolve_voice_audio_path("bad.mp3").is_none());

        let mut wav = vec![0u8; 64];
        wav[0..4].copy_from_slice(b"RIFF");
        wav[8..12].copy_from_slice(b"WAVE");
        let (ok_code, val) = save_voice_audio(&wav);
        assert_eq!(ok_code, 200);
        let id = val.get("audioId").and_then(|v| v.as_str()).expect("audioId");
        assert!(is_valid_voice_audio_id(id));
        let resolved = resolve_voice_audio_path(id).expect("resolve saved wav");
        assert!(resolved.1.is_file());
        let _ = fs::remove_file(&resolved.1);
    }
}
