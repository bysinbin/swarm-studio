use crate::agy_pty::AgyManager;
use crate::agy_stream::AgyStreamManager;
use crate::brain::{
    brain_path, describe_tool_call, find_app_data_dirs, format_attachments_suffix,
    get_cached_conv_meta, get_cached_project, humanize_model, hydrate_meta_cache,
    infer_cli_btw_workspace, infer_project_from_path, is_ui_only_system_message, is_valid_id,
    is_valid_pty_id, now_ms, ok_brain_file, one_line, parse_checklist_steps, parse_rfc3339_ms,
    resolve_or_register_workspace_project, safe_readdir, stat_of, summarize_checklist,
    summarize_transcript, thinking_heading, transcript_path, urlencoding_simple, value_str,
    within_dir, ChecklistItem, TranscriptSummary,
};
use crate::bridge_client::BridgeClient;
use crate::swarm_engine::get_swarm_registry_sets;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const DISK_ACTIVE_MAX_AGE_MS: i64 = 5 * 60 * 1000;
const HEAD_READ_BYTES: usize = 12 * 1024;
const MAX_FULL_READ_BYTES: u64 = 12 * 1024 * 1024;
const LARGE_TAIL_BYTES: u64 = 2 * 1024 * 1024;
const RAW_TAIL_BYTES: u64 = 180 * 1024;
const TASK_LOG_MAX_BYTES: u64 = 120 * 1024;
const ARTIFACT_TEXT_MAX_BYTES: usize = 512 * 1024;
const ARTIFACT_IMG_MAX_BYTES: u64 = 8 * 1024 * 1024;
const SESSION_MEDIA_MAX_BYTES: u64 = 16 * 1024 * 1024;
const STEP_TEXT_CAP: usize = 4000;
const STEP_THINKING_CAP: usize = 2500;

fn media_mime_and_kind(path_str: &str) -> Option<(&'static str, &'static str)> {
    let low = path_str.trim().to_ascii_lowercase();
    if low.ends_with(".png") {
        Some(("image/png", "image"))
    } else if low.ends_with(".jpg") || low.ends_with(".jpeg") {
        Some(("image/jpeg", "image"))
    } else if low.ends_with(".webp") {
        Some(("image/webp", "image"))
    } else if low.ends_with(".gif") {
        Some(("image/gif", "image"))
    } else if low.ends_with(".svg") {
        Some(("image/svg+xml", "image"))
    } else if low.ends_with(".mp4") {
        Some(("video/mp4", "video"))
    } else if low.ends_with(".webm") {
        Some(("video/webm", "video"))
    } else if low.ends_with(".mp3") {
        Some(("audio/mpeg", "audio"))
    } else if low.ends_with(".wav") {
        Some(("audio/wav", "audio"))
    } else if low.ends_with(".ogg") {
        Some(("audio/ogg", "audio"))
    } else if low.ends_with(".m4a") {
        Some(("audio/mp4", "audio"))
    } else if low.ends_with(".opus") {
        Some(("audio/opus", "audio"))
    } else {
        None
    }
}

pub fn read_session_media(conv_id: &str, rel_ref: &str) -> Result<(&'static str, Vec<u8>), (u16, String)> {
    if !is_valid_id(conv_id) {
        return Err((400, "Invalid sessionId".into()));
    }
    let clean = rel_ref.trim().replace('\\', "/");
    if clean.is_empty() || clean.starts_with('/') || clean.contains('\0') || clean.contains(':') {
        return Err((400, "Invalid media path".into()));
    }
    let segs: Vec<&str> = clean.split('/').filter(|s| !s.is_empty()).collect();
    if segs.is_empty() || segs.iter().any(|s| *s == ".." || *s == ".") {
        return Err((400, "Invalid media path".into()));
    }
    let Some((mime, _)) = media_mime_and_kind(&clean) else {
        return Err((400, "Unsupported media type".into()));
    };
    let Some((app_data, _)) = locate_conv_app_data(conv_id) else {
        return Err((404, "Conversation not found".into()));
    };
    let conv_root = app_data.join("brain").join(conv_id);
    let mut target = conv_root.clone();
    for s in &segs {
        target.push(s);
    }
    if !ok_brain_file(&app_data, &target) || !within_dir(&conv_root, &target) {
        return Err((404, "Media not found".into()));
    }
    let meta = fs::metadata(&target).map_err(|_| (404, "Media not found".into()))?;
    if meta.len() > SESSION_MEDIA_MAX_BYTES {
        return Err((413, "Media exceeds 16 MB limit".into()));
    }
    let buf = fs::read(&target).map_err(|_| (500, "Could not read media".into()))?;
    Ok((mime, buf))
}

fn uploads_dir_root() -> Option<PathBuf> {
    find_app_data_dirs()
        .first()
        .map(|d| d.join("sidecar_data").join("swarm-studio").join("uploads"))
}

fn extract_step_media(app_data: &Path, conv_id: &str, raw_text: &str) -> Vec<Value> {
    if raw_text.is_empty() {
        return Vec::new();
    }
    static UPLOAD_RE: OnceLock<Regex> = OnceLock::new();
    let upload_re = UPLOAD_RE.get_or_init(|| {
        Regex::new(r"(?i)sidecar_data/swarm-studio/uploads/(\d+-[0-9a-f]{8}-[A-Za-z0-9._-]+)").unwrap()
    });
    let norm = raw_text.replace('\\', "/").replace("file:///", "");
    let low = norm.to_ascii_lowercase();
    let conv_root = app_data.join("brain").join(conv_id);
    let needle = format!("/brain/{}/", conv_id.to_ascii_lowercase());
    let mut out = Vec::new();
    let mut seen = HashSet::new();

    // 1. Conversation brain media (.user_uploaded, browser_evidence, artifacts, etc.)
    let mut pos = 0usize;
    while let Some(rel_idx) = low[pos..].find(&needle) {
        if out.len() >= 12 {
            break;
        }
        let start = pos + rel_idx + needle.len();
        let rest = &norm[start..];
        let end_off = rest
            .find(|c: char| matches!(c, '\n' | '\r' | '\t' | ' ' | '"' | '\'' | ')' | ']' | '>' | ',' | '`'))
            .unwrap_or(rest.len());
        let rel_raw = rest[..end_off].trim().trim_end_matches('.');
        pos = start + end_off.max(1);
        if rel_raw.is_empty() || rel_raw.contains("..") || rel_raw.contains(':') {
            continue;
        }
        let Some((_, kind)) = media_mime_and_kind(rel_raw) else {
            continue;
        };
        let mut target = conv_root.clone();
        let mut bad = false;
        for s in rel_raw.split('/').filter(|s| !s.is_empty()) {
            if s == ".." || s == "." {
                bad = true;
                break;
            }
            target.push(s);
        }
        if bad || !ok_brain_file(app_data, &target) || !within_dir(&conv_root, &target) {
            continue;
        }
        let url = format!(
            "/api/session/media?sessionId={}&ref={}",
            urlencoding_simple(conv_id),
            urlencoding_simple(rel_raw)
        );
        if !seen.insert(url.clone()) {
            continue;
        }
        let name = rel_raw.rsplit('/').next().unwrap_or(rel_raw).to_string();
        out.push(json!({ "kind": kind, "name": name, "ref": rel_raw, "url": url }));
    }

    // 2. Swarm Studio uploaded attachments
    if let Some(up_root) = uploads_dir_root() {
        for cap in upload_re.captures_iter(&norm) {
            if out.len() >= 12 {
                break;
            }
            let fname = cap[1].trim_end_matches('.');
            let target = up_root.join(fname);
            if !target.is_file() || !within_dir(&up_root, &target) {
                continue;
            }
            let kind = media_mime_and_kind(fname).map(|(_, k)| k).unwrap_or("file");
            if kind == "file" {
                continue;
            }
            let url = format!("/api/uploads/preview?name={}", urlencoding_simple(fname));
            if !seen.insert(url.clone()) {
                continue;
            }
            let display_name = fname
                .splitn(3, '-')
                .nth(2)
                .unwrap_or(fname)
                .to_string();
            out.push(json!({ "kind": kind, "name": display_name, "url": url }));
        }
    }
    out
}

fn strip_rendered_upload_lines(text: &str) -> String {
    let mut kept = Vec::new();
    for line in text.lines() {
        let t = line.trim();
        let low = t.to_ascii_lowercase().replace('\\', "/");
        if t.starts_with("[Attached file:") && low.contains("sidecar_data/swarm-studio/uploads/") {
            continue;
        }
        kept.push(line);
    }
    kept.join("\n").trim().to_string()
}

fn parse_ask_questions(raw_q: Option<&Value>) -> Vec<Value> {
    let owned;
    let arr_opt = match raw_q {
        Some(Value::Array(a)) => Some(a),
        Some(Value::String(s)) => {
            if let Ok(Value::Array(a)) = serde_json::from_str::<Value>(s.trim()) {
                owned = a;
                Some(&owned)
            } else {
                None
            }
        }
        _ => None,
    };
    let Some(arr) = arr_opt else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let q_text = obj
            .get("question")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let is_multi = obj
            .get("is_multi_select")
            .or_else(|| obj.get("isMultiSelect"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let options: Vec<String> = obj
            .get("options")
            .and_then(|v| v.as_array())
            .map(|oa| {
                oa.iter()
                    .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        if !q_text.is_empty() || !options.is_empty() {
            out.push(json!({
                "question": q_text,
                "isMultiSelect": is_multi,
                "options": options,
            }));
        }
    }
    out
}

fn parse_ask_answers(content: &str) -> serde_json::Map<String, Value> {
    static ANS_RE: OnceLock<Regex> = OnceLock::new();
    let re = ANS_RE.get_or_init(|| Regex::new(r"^A(\d+):\s*(.+)$").unwrap());
    let mut map = serde_json::Map::new();
    for line in content.lines() {
        let t = line.trim();
        if let Some(cap) = re.captures(t) {
            map.insert(cap[1].to_string(), json!(cap[2].trim()));
        }
    }
    map
}

#[derive(Debug, Clone, Default)]
struct SessionHead {
    title: String,
    first_model: String,
    created_at: i64,
    has_user_input: bool,
    first_step_index: usize,
    inferred_path: String,
}

fn is_meta_tool(name: &str) -> bool {
    name == "update_focus" || name == "update_steps"
}

fn finalize_checklist_value(cl: &mut Value) {
    let Some(obj) = cl.as_object_mut() else {
        return;
    };
    let Some(items) = obj.get_mut("items").and_then(|v| v.as_array_mut()) else {
        return;
    };
    let mut done = 0usize;
    let mut in_progress = 0usize;
    let mut pending = 0usize;
    let mut failed = 0usize;
    for it in items.iter() {
        match it.get("status").and_then(|v| v.as_str()).unwrap_or("") {
            "done" => done += 1,
            "in_progress" => in_progress += 1,
            "failed" => failed += 1,
            "skipped" => {}
            _ => pending += 1,
        }
    }
    if in_progress > 0 && pending == 0 && failed == 0 {
        for it in items.iter_mut() {
            if let Some(io) = it.as_object_mut() {
                if io.get("status").and_then(|v| v.as_str()) == Some("in_progress") {
                    io.insert("status".into(), json!("done"));
                }
            }
        }
        obj.insert("done".into(), json!(done + in_progress));
        obj.insert("inProgress".into(), json!(0));
        obj.insert("currentTitle".into(), json!("All steps completed"));
    }
}

fn btw_index_cache() -> &'static Mutex<Vec<Value>> {
    static CACHE: OnceLock<Mutex<Vec<Value>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(Vec::new()))
}

fn clip_text(s: &str, cap: usize) -> String {
    if s.chars().count() <= cap {
        return s.to_string();
    }
    let head: String = s.chars().take(cap).collect();
    let rem = s.chars().count() - cap;
    format!("{}\n… [truncated {} chars]", head, rem)
}

fn strip_user_request_wrapper(raw: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let mut cleaned = if let Some(cap) = RE
        .get_or_init(|| Regex::new(r"(?is)<USER_REQUEST>\s*([\s\S]*?)\s*</USER_REQUEST>").unwrap())
        .captures(raw)
    {
        cap[1].trim().to_string()
    } else if let Some(idx) = raw.find("<ADDITIONAL_METADATA>") {
        raw[..idx].trim().to_string()
    } else {
        raw.trim().to_string()
    };

    if cleaned.starts_with("[Swarm Studio Canlı Sesli Asistan")
        || cleaned.starts_with("[Swarm Studio Live Voice Assistant")
    {
        let lower = cleaned.to_ascii_lowercase();
        if let Some(pos) = lower.rfind("\nuser:") {
            let after = cleaned[pos + 6..].trim();
            if !after.is_empty() {
                cleaned = format!("🎙️ {}", after);
            }
        } else if lower.contains("\naudio:") {
            cleaned = "🎙️ Sesli mesaj".into();
        }
    } else if cleaned.starts_with("[Swarm Studio Voice Bridge") {
        let lower = cleaned.to_ascii_lowercase();
        if let Some(pos) = lower.rfind("\nuser:") {
            let after = cleaned[pos + 6..].trim();
            if !after.is_empty() {
                cleaned = after.to_string();
            }
        } else if lower.contains("\naudio:") {
            cleaned = "Sesli mesaj".into();
        }
    } else if cleaned.starts_with("[Parallel /btw side question") {
        let lower = cleaned.to_ascii_lowercase();
        if let Some(pos) = lower.rfind("\nquestion:") {
            let after = cleaned[pos + 10..].trim();
            if !after.is_empty() {
                cleaned = format!("/btw {}", after);
            }
        }
    }

    cleaned
}

pub fn summarize_turn_disk_steps(conv_id: &str, since_ms: i64) -> Value {
    if !is_valid_id(conv_id) {
        return Value::Null;
    }
    let Some((_app_data, tr_path)) = locate_conv_app_data(conv_id) else {
        return Value::Null;
    };
    let st = stat_of(&tr_path);
    if st.size <= 0 {
        return Value::Null;
    }
    let size_u = st.size as u64;
    let (lines, _partial) = crate::brain::read_tail_lines(&tr_path, size_u, 64 * 1024);
    let mut parsed_steps: Vec<Value> = Vec::with_capacity(lines.len());
    for line in &lines {
        if let Ok(v) = serde_json::from_str::<Value>(line) {
            parsed_steps.push(v);
        }
    }
    if parsed_steps.is_empty() {
        return Value::Null;
    }

    // Isolate the current turn starting right after the last USER_INPUT (fallback: timestamp >= since_ms - 3000)
    let start_idx = if let Some(last_u) = parsed_steps
        .iter()
        .rposition(|s| s.get("type").and_then(|v| v.as_str()) == Some("USER_INPUT"))
    {
        last_u + 1
    } else if since_ms > 0 {
        parsed_steps
            .iter()
            .position(|s| {
                let ts = s
                    .get("created_at")
                    .and_then(|v| v.as_str())
                    .map(parse_rfc3339_ms)
                    .unwrap_or(0);
                ts >= since_ms - 3000
            })
            .unwrap_or(0)
    } else {
        0
    };

    let turn_slice = &parsed_steps[start_idx..];
    let total_turn_steps = turn_slice.len();
    let mut tool_items: Vec<Value> = Vec::new();
    let mut pending_indices: Vec<usize> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    let mut focus = String::new();
    let mut thinking_title = String::new();
    let mut checklist: Value = Value::Null;

    let clean_err = |msg: &str| -> String {
        let trimmed_raw = match msg.find("Do not attempt to circumvent") {
            Some(idx) => msg[..idx].trim(),
            None => msg.trim(),
        };
        one_line(trimmed_raw, 200)
    };
    let mut push_err = |msg: String| {
        let trimmed = clean_err(&msg);
        if trimmed.is_empty() {
            return;
        }
        if !errors.iter().any(|e| e == &trimmed) && errors.len() < 5 {
            errors.push(trimmed);
        }
    };

    for step in turn_slice {
        if is_ui_only_system_message(step) {
            continue;
        }
        let typ = step.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let status = step.get("status").and_then(|v| v.as_str()).unwrap_or("DONE");
        let step_err = step
            .get("error")
            .and_then(|v| v.as_str())
            .map(clean_err)
            .unwrap_or_default();

        match typ {
            "PLANNER_RESPONSE" => {
                pending_indices.clear();
                if let Some(th) = step.get("thinking").and_then(|v| v.as_str()) {
                    let h = thinking_heading(th);
                    if !h.is_empty() {
                        thinking_title = h;
                    }
                }
                if let Some(calls) = step.get("tool_calls").and_then(|v| v.as_array()) {
                    for tc in calls {
                        let name = tc.get("name").and_then(|v| v.as_str()).unwrap_or("").trim();
                        if name.is_empty() {
                            continue;
                        }
                        if name == "update_focus" {
                            let f = value_str(tc.get("args").and_then(|a| a.get("focus")));
                            if !f.is_empty() {
                                focus = one_line(&f, 100);
                            }
                            continue;
                        }
                        if name == "update_steps" {
                            let items = parse_checklist_steps(tc.get("args").and_then(|a| a.get("steps")));
                            if let Some(sum) = summarize_checklist(&items) {
                                checklist = json!({
                                    "done": sum.done,
                                    "total": sum.total,
                                    "currentTitle": sum.current_title,
                                });
                            }
                            continue;
                        }
                        let label = describe_tool_call(tc);
                        let idx = tool_items.len();
                        tool_items.push(json!({
                            "name": name,
                            "label": if label.is_empty() { name.to_string() } else { label },
                            "status": "RUNNING",
                            "error": "",
                        }));
                        pending_indices.push(idx);
                    }
                }
            }
            "GENERIC" => {
                if let Some(idx) = pending_indices.first().copied() {
                    pending_indices.remove(0);
                    if let Some(obj) = tool_items.get_mut(idx).and_then(|v| v.as_object_mut()) {
                        obj.insert("status".into(), json!(status));
                        if !step_err.is_empty() {
                            obj.insert("error".into(), json!(step_err));
                        }
                    }
                }
                if status == "ERROR" && !step_err.is_empty() {
                    push_err(step_err);
                }
            }
            "ERROR_MESSAGE" => {
                if !step_err.is_empty() {
                    push_err(step_err);
                } else if let Some(c) = step.get("content").and_then(|v| v.as_str()) {
                    push_err(c.to_string());
                }
            }
            _ => {}
        }
    }

    let active_label = tool_items
        .iter()
        .rev()
        .find(|t| t.get("status").and_then(|v| v.as_str()) == Some("RUNNING"))
        .or_else(|| tool_items.last())
        .and_then(|t| t.get("label").and_then(|v| v.as_str()))
        .unwrap_or("")
        .to_string();

    let kept_steps: Vec<Value> = if tool_items.len() > 10 {
        tool_items[tool_items.len() - 10..].to_vec()
    } else {
        tool_items
    };

    json!({
        "steps": kept_steps,
        "errors": errors,
        "activeLabel": active_label,
        "focus": focus,
        "checklist": checklist,
        "thinkingTitle": thinking_title,
        "totalTurnSteps": total_turn_steps,
    })
}

fn resolve_session_status(tr: Option<&TranscriptSummary>, now: i64) -> &'static str {
    if let Some(t) = tr {
        if t.key != "none" {
            if t.background {
                return "working";
            }
            if !t.idle && t.mtime > 0 && now - t.mtime <= DISK_ACTIVE_MAX_AGE_MS {
                return "working";
            }
            if let Some(ref last) = t.last {
                if last.step_type == "ERROR_MESSAGE" || last.status == "ERROR" {
                    return "error";
                }
            }
        }
    }
    "waiting"
}

fn source_of_app_data(app_data: &Path) -> &'static str {
    let name = app_data
        .file_name()
        .map(|s| s.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if name.contains("cli") {
        "cli"
    } else {
        "desktop"
    }
}

pub fn conversation_source(conv_id: &str) -> Option<&'static str> {
    let (app_data, _) = locate_conv_app_data(conv_id)?;
    Some(source_of_app_data(&app_data))
}

fn locate_conv_app_data(conv_id: &str) -> Option<(PathBuf, PathBuf)> {
    if !is_valid_id(conv_id) {
        return None;
    }
    for app_data in find_app_data_dirs() {
        if let Some(tp) = transcript_path(&app_data, conv_id) {
            if ok_brain_file(&app_data, &tp) {
                return Some((app_data, tp));
            }
        }
    }
    None
}

fn read_session_head(tr_path: &Path) -> SessionHead {
    let Ok(mut f) = File::open(tr_path) else {
        return SessionHead::default();
    };
    let mut buf = vec![0u8; HEAD_READ_BYTES];
    let n = f.read(&mut buf).unwrap_or(0);
    let raw = String::from_utf8_lossy(&buf[..n]);
    static WS_RE: OnceLock<Regex> = OnceLock::new();
    let ws_re = WS_RE.get_or_init(|| {
        Regex::new(r#"([A-Za-z]:[\\/][^\s"'`<>|]{3,80}|/(?:Users|home|workspace|projects)/[^\s"'`<>|]{2,80})"#).unwrap()
    });
    let mut head = SessionHead::default();
    let mut saw_idx = false;
    for line in raw.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        let Ok(step) = serde_json::from_str::<Value>(t) else {
            continue;
        };
        if !saw_idx {
            if let Some(si) = step.get("step_index").and_then(|v| v.as_i64()) {
                head.first_step_index = si.max(0) as usize;
                saw_idx = true;
            }
        }
        if head.created_at == 0 {
            if let Some(ca) = step.get("created_at").and_then(|v| v.as_str()) {
                head.created_at = parse_rfc3339_ms(ca);
            }
        }
        if head.title.is_empty() && step.get("type").and_then(|v| v.as_str()) == Some("USER_INPUT") {
            if let Some(c) = step.get("content").and_then(|v| v.as_str()) {
                let cleaned = strip_user_request_wrapper(c);
                if !cleaned.is_empty() {
                    head.title = one_line(&cleaned, 96);
                    head.has_user_input = true;
                }
            }
        }
        if head.first_model.is_empty() {
            if let Some(m) = step.get("model").and_then(|v| v.as_str()) {
                if !m.is_empty() {
                    head.first_model = m.to_string();
                }
            }
        }
        if head.inferred_path.is_empty() {
            if let Some(cap) = ws_re.captures(line) {
                head.inferred_path = cap[1].to_string();
            }
        }
        if !head.title.is_empty() && !head.first_model.is_empty() && head.created_at > 0 && saw_idx && !head.inferred_path.is_empty() {
            break;
        }
    }
    head
}

fn read_subagent_registry(app_data: &Path, conv_id: &str) -> Vec<Value> {
    let Some(dir) = brain_path(app_data, conv_id, &[".system_generated", "subagents"]) else {
        return Vec::new();
    };
    if !dir.is_dir() || !within_dir(&app_data.join("brain"), &dir) {
        return Vec::new();
    }
    let mut out = Vec::new();
    for f in safe_readdir(&dir) {
        if !f.ends_with(".json") {
            continue;
        }
        let fp = dir.join(&f);
        if !ok_brain_file(app_data, &fp) {
            continue;
        }
        if let Ok(raw) = fs::read_to_string(&fp) {
            if let Ok(j) = serde_json::from_str::<Value>(&raw) {
                let id = j
                    .get("conversationId")
                    .and_then(|v| v.as_str())
                    .unwrap_or(&f[..f.len() - 5]);
                if is_valid_id(id) {
                    let desc = j.get("subagentDescriptor");
                    let role = desc
                        .and_then(|d| d.get("role").or_else(|| d.get("typeName")))
                        .and_then(|v| v.as_str())
                        .unwrap_or(&id[..id.len().min(8)]);
                    let type_name = desc
                        .and_then(|d| d.get("typeName"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    out.push(json!({ "id": id, "role": role, "typeName": type_name }));
                }
            }
        }
    }
    out
}

fn get_all_subagent_conv_ids() -> HashSet<String> {
    let mut set = HashSet::new();
    for app_data in find_app_data_dirs() {
        let brain_root = app_data.join("brain");
        for entry in safe_readdir(&brain_root) {
            if !is_valid_id(&entry) {
                continue;
            }
            for s in read_subagent_registry(&app_data, &entry) {
                if let Some(id) = s.get("id").and_then(|v| v.as_str()) {
                    set.insert(id.to_string());
                }
            }
        }
    }
    set
}

fn read_live_swarm_workers(app_data: &Path, conv_id: &str, now: i64) -> Vec<Value> {
    let Some(mp) = brain_path(app_data, conv_id, &[".system_generated", "swarm", "members.json"]) else {
        return Vec::new();
    };
    if !ok_brain_file(app_data, &mp) {
        return Vec::new();
    }
    let Ok(raw) = fs::read_to_string(&mp) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    let Some(members) = parsed.get("members").and_then(|v| v.as_object()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (name, m) in members {
        if m.get("killed").and_then(|v| v.as_bool()).unwrap_or(false) {
            continue;
        }
        let cid = m.get("conversation_id").and_then(|v| v.as_str()).unwrap_or("");
        if cid.is_empty() || cid == conv_id {
            continue;
        }
        let wtr = summarize_transcript(app_data, cid, false);
        let status = resolve_session_status(Some(&wtr), now);
        let task = m.get("task").and_then(|v| v.as_str()).unwrap_or("");
        let act = if wtr.activity.is_empty() {
            one_line(task, 90)
        } else {
            wtr.activity
        };
        out.push(json!({
            "id": cid,
            "role": name,
            "typeName": m.get("role").and_then(|v| v.as_str()).unwrap_or("worker"),
            "kind": "swarm-worker",
            "status": status,
            "steps": wtr.steps,
            "activity": act,
            "checklist": wtr.checklist_summary,
            "focus": wtr.focus,
            "modelLabel": humanize_model(m.get("model").and_then(|v| v.as_str()).unwrap_or("")),
            "updatedAt": wtr.mtime,
        }));
    }
    out.sort_by(|a, b| {
        let rank = |s: &str| match s {
            "working" => 0,
            "error" => 1,
            _ => 2,
        };
        rank(a.get("status").and_then(|v| v.as_str()).unwrap_or(""))
            .cmp(&rank(b.get("status").and_then(|v| v.as_str()).unwrap_or("")))
            .then_with(|| {
                b.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0)
                    .cmp(&a.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0))
            })
    });
    out
}

pub fn list_sessions(
    current_conv_id: &str,
    include_swarms: bool,
    include_btw: bool,
    include_subagents: bool,
    limit: usize,
    agy: &AgyManager,
) -> Value {
    hydrate_meta_cache();
    let safe_limit = limit.clamp(10, 250);
    let (swarm_ids, worker_ids) = get_swarm_registry_sets();
    let global_sub_ids = get_all_subagent_conv_ids();
    let now = now_ms();

    let mut seen = HashSet::new();
    let mut disk_entries = Vec::new();
    for app_data in find_app_data_dirs() {
        let brain_root = app_data.join("brain");
        for entry in safe_readdir(&brain_root) {
            if entry.starts_with('.') || entry == "tempmediaStorage" || !is_valid_id(&entry) || !seen.insert(entry.clone()) {
                continue;
            }
            let Some(tp) = transcript_path(&app_data, &entry) else {
                continue;
            };
            if !ok_brain_file(&app_data, &tp) {
                continue;
            }
            let st = stat_of(&tp);
            if st.size > 0 {
                disk_entries.push((app_data.clone(), entry, tp, st));
            }
        }
    }
    disk_entries.sort_by(|a, b| b.3.mtime.cmp(&a.3.mtime));

    let mut sessions = Vec::new();
    let mut trashed = Vec::new();
    let trash_map = load_trash_map();
    let mut projects_map: HashMap<String, (String, String, usize, usize, usize, i64)> = HashMap::new();
    let mut btw_index = Vec::new();
    let mut running = 0usize;
    let mut idle = 0usize;
    let mut error = 0usize;
    let mut btw_count = 0usize;

    for (app_data, id, tp, st) in disk_entries {
        if let Some(tentry) = trash_map.get(&id) {
            let head = read_session_head(&tp);
            let tr = summarize_transcript(&app_data, &id, false);
            let is_swarm = swarm_ids.contains(&id);
            let is_btw = !is_swarm && head.has_user_input && head.first_step_index > 0;
            let persisted = get_cached_conv_meta(&id);
            let proj_id = if !tentry.project_id.is_empty() {
                tentry.project_id.clone()
            } else {
                persisted
                    .as_ref()
                    .map(|c| c.project_id.clone())
                    .filter(|s| !s.is_empty() && s != "default-cli-project")
                    .unwrap_or_else(|| "outside-of-project".into())
            };
            let proj_info = get_cached_project(&proj_id);
            let title = if !tentry.title.is_empty() {
                tentry.title.clone()
            } else {
                persisted
                    .as_ref()
                    .map(|c| c.title.clone())
                    .filter(|s| !s.is_empty())
                    .or_else(|| if !head.title.is_empty() { Some(head.title.clone()) } else { None })
                    .unwrap_or_else(|| format!("Conversation {}", &id[..id.len().min(8)]))
            };
            trashed.push(json!({
                "id": id,
                "projectId": proj_id,
                "projectName": if !tentry.project_name.is_empty() { tentry.project_name.clone() } else { proj_info.name },
                "workspacePath": proj_info.workspace_path,
                "title": title,
                "source": source_of_app_data(&app_data),
                "steps": tr.steps,
                "modelLabel": humanize_model(&head.first_model),
                "isSwarm": is_swarm,
                "isBtw": is_btw,
                "updatedAt": st.mtime,
                "deletedAt": tentry.deleted_at,
                "archivedOnLs": tentry.archived_on_ls,
                "trashed": true,
            }));
            continue;
        }
        if sessions.len() >= safe_limit {
            continue;
        }
        let is_swarm = swarm_ids.contains(&id);
        let is_swarm_worker = !is_swarm && worker_ids.contains(&id);
        let is_known_sub = global_sub_ids.contains(&id) || is_swarm_worker;
        if !include_swarms && (is_swarm || is_swarm_worker) {
            continue;
        }
        if !include_subagents && is_known_sub && id != current_conv_id {
            continue;
        }

        let head = read_session_head(&tp);
        if !include_subagents && !head.has_user_input && !is_swarm && id != current_conv_id {
            continue;
        }
        let is_btw = !is_swarm && !is_known_sub && head.has_user_input && head.first_step_index > 0;
        if !include_btw && is_btw && id != current_conv_id {
            continue;
        }

        let tr = summarize_transcript(&app_data, &id, false);
        let mut status = resolve_session_status(Some(&tr), now);
        let mut activity = tr.activity.clone();
        let mut activity_kind = tr.activity_kind.clone();
        let mut eff_updated_at = st.mtime;
        let mut active_workers_count = 0usize;
        let mut live_workers_count = 0usize;

        if is_swarm {
            let lw = read_live_swarm_workers(&app_data, &id, now);
            live_workers_count = lw.len();
            let active_w: Vec<&Value> = lw
                .iter()
                .filter(|w| w.get("status").and_then(|v| v.as_str()) == Some("working"))
                .collect();
            active_workers_count = active_w.len();
            if !active_w.is_empty() {
                status = "working";
                for w in &active_w {
                    eff_updated_at = eff_updated_at.max(w.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0));
                }
                if activity.is_empty() || is_meta_tool(&activity) {
                    let role = active_w[0].get("role").and_then(|v| v.as_str()).unwrap_or("worker");
                    let wact = active_w[0].get("activity").and_then(|v| v.as_str()).unwrap_or("Working…");
                    activity = format!("@{}: {}", role, wact);
                    activity_kind = "worker".into();
                }
            }
        }

        match status {
            "working" => running += 1,
            "error" => error += 1,
            _ => idle += 1,
        }
        if is_btw {
            btw_count += 1;
        }

        let persisted = get_cached_conv_meta(&id);
        let source = source_of_app_data(&app_data);
        let mut project_id = persisted
            .as_ref()
            .map(|c| c.project_id.clone())
            .filter(|s| !s.is_empty() && s != "default-cli-project")
            .unwrap_or_else(|| "outside-of-project".into());
        let title = persisted
            .as_ref()
            .map(|c| c.title.clone())
            .filter(|s| !s.is_empty())
            .or_else(|| if !head.title.is_empty() { Some(head.title.clone()) } else { None })
            .unwrap_or_else(|| format!("Conversation {}", &id[..id.len().min(8)]));
        if project_id == "outside-of-project" && source == "cli" && is_btw {
            if let Some(ws) = infer_cli_btw_workspace(&title, head.created_at) {
                let (pid, _) = resolve_or_register_workspace_project(&ws);
                project_id = pid;
            }
        }
        if project_id == "outside-of-project" && !head.inferred_path.is_empty() {
            if let Some((pid, _)) = infer_project_from_path(&head.inferred_path) {
                project_id = pid;
            }
        }
        let proj_info = get_cached_project(&project_id);
        let fork_step_index = if is_btw { head.first_step_index } else { 0 };
        let own_steps = if is_btw && tr.steps > fork_step_index {
            tr.steps - fork_step_index
        } else {
            tr.steps
        };

        if is_btw {
            btw_index.push(json!({
                "id": id,
                "projectId": project_id,
                "title": title,
                "status": status,
                "steps": own_steps,
                "forkStepIndex": fork_step_index,
                "activity": activity,
                "updatedAt": eff_updated_at,
            }));
        }

        let entry = projects_map
            .entry(project_id.clone())
            .or_insert_with(|| (proj_info.name.clone(), proj_info.workspace_path.clone(), 0, 0, 0, 0));
        entry.2 += 1;
        if status == "working" {
            entry.3 += 1;
        }
        if is_btw {
            entry.4 += 1;
        }
        entry.5 = entry.5.max(eff_updated_at);

        sessions.push(json!({
            "id": id,
            "projectId": project_id,
            "projectName": proj_info.name,
            "workspacePath": proj_info.workspace_path,
            "title": title,
            "summary": "",
            "status": status,
            "runState": "",
            "steps": own_steps,
            "totalTrajectorySteps": tr.steps,
            "forkStepIndex": fork_step_index,
            "activity": activity,
            "activityKind": activity_kind,
            "checklist": tr.checklist_summary,
            "focus": tr.focus,
            "activeWorkersCount": active_workers_count,
            "liveWorkersCount": live_workers_count,
            "modelLabel": humanize_model(&head.first_model),
            "pinned": false,
            "starred": false,
            "tags": [],
            "isCurrent": !current_conv_id.is_empty() && id == current_conv_id,
            "isSwarm": is_swarm,
            "isSwarmWorker": is_swarm_worker,
            "isSubagent": is_known_sub,
            "isBtw": is_btw,
            "source": source_of_app_data(&app_data),
            "parentId": "",
            "createdAt": head.created_at,
            "updatedAt": eff_updated_at,
            "transcriptBytes": st.size,
        }));
    }

    // Inject / annotate live agy ConPTY sessions in the left Conversations list
    agy.sync_linked_conversations();
    let agy_sessions = agy.list_all_meta();
    let mut pty_count = 0usize;
    for pty in agy_sessions {
        pty_count += 1;
        let mut matched_existing = false;
        if !pty.linked_conv_id.is_empty() {
            for item in sessions.iter_mut() {
                if item.get("id").and_then(|v| v.as_str()) == Some(pty.linked_conv_id.as_str()) {
                    if let Some(obj) = item.as_object_mut() {
                        obj.insert("ptyId".into(), json!(pty.id));
                        obj.insert("ptyRunning".into(), json!(pty.running));
                        if pty.running {
                            let prev_status = obj.get("status").and_then(|v| v.as_str()).unwrap_or("waiting").to_string();
                            if prev_status != "working" {
                                obj.insert("status".into(), json!("working"));
                                running += 1;
                                if prev_status == "error" {
                                    error = error.saturating_sub(1);
                                } else {
                                    idle = idle.saturating_sub(1);
                                }
                            }
                            let prev_up = obj.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0);
                            obj.insert("updatedAt".into(), json!(prev_up.max(pty.last_output_at)));
                            let prev_act = obj.get("activity").and_then(|v| v.as_str()).unwrap_or("");
                            if prev_act.is_empty() && !pty.last_line.is_empty() {
                                obj.insert("activity".into(), json!(pty.last_line));
                            }
                        }
                    }
                    matched_existing = true;
                    break;
                }
            }
        }
        if matched_existing {
            continue;
        }
        let (proj_id, proj_meta) = resolve_or_register_workspace_project(&pty.cwd);
        let st_str = if pty.running { "working" } else { "waiting" };
        if pty.running {
            running += 1;
        } else {
            idle += 1;
        }
        let eff_up = pty.last_output_at.max(pty.created_at);
        let entry = projects_map
            .entry(proj_id.clone())
            .or_insert_with(|| (proj_meta.name.clone(), proj_meta.workspace_path.clone(), 0, 0, 0, 0));
        entry.2 += 1;
        if pty.running {
            entry.3 += 1;
        }
        entry.5 = entry.5.max(eff_up);

        sessions.push(json!({
            "id": pty.id,
            "ptyId": pty.id,
            "isPty": true,
            "ptyRunning": pty.running,
            "linkedConvId": pty.linked_conv_id,
            "projectId": proj_id,
            "projectName": proj_meta.name,
            "workspacePath": pty.cwd,
            "title": format!("agy PTY · {}", pty.title),
            "summary": if pty.cwd.is_empty() { "Interactive agy terminal".to_string() } else { pty.cwd.clone() },
            "status": st_str,
            "runState": "",
            "steps": 0,
            "totalTrajectorySteps": 0,
            "forkStepIndex": 0,
            "activity": if !pty.last_line.is_empty() { pty.last_line } else if pty.running { "Interactive agy PTY ready".into() } else { "PTY stopped".into() },
            "activityKind": "pty",
            "checklist": Value::Null,
            "focus": "",
            "activeWorkersCount": 0,
            "liveWorkersCount": 0,
            "modelLabel": humanize_model(&pty.model),
            "pinned": pty.running,
            "starred": false,
            "tags": ["pty"],
            "isCurrent": false,
            "isSwarm": false,
            "isSwarmWorker": false,
            "isSubagent": false,
            "isBtw": false,
            "source": "cli",
            "parentId": "",
            "createdAt": pty.created_at,
            "updatedAt": eff_up,
            "transcriptBytes": 0,
        }));
    }

    if !btw_index.is_empty() {
        if let Ok(mut g) = btw_index_cache().lock() {
            *g = btw_index;
        }
    }

    let mut projects: Vec<Value> = projects_map
        .into_iter()
        .map(|(id, (name, ws, count, run, btw, latest))| {
            json!({
                "id": id,
                "name": name,
                "workspacePath": ws,
                "count": count,
                "runningCount": run,
                "btwCount": btw,
                "latestUpdatedAt": latest,
            })
        })
        .collect();
    projects.sort_by(|a, b| {
        let ar = a.get("runningCount").and_then(|v| v.as_u64()).unwrap_or(0) > 0;
        let br = b.get("runningCount").and_then(|v| v.as_u64()).unwrap_or(0) > 0;
        if ar != br {
            return br.cmp(&ar);
        }
        let ag = a.get("id").and_then(|v| v.as_str()) == Some("outside-of-project");
        let bg = b.get("id").and_then(|v| v.as_str()) == Some("outside-of-project");
        if ag != bg {
            return ag.cmp(&bg);
        }
        b.get("latestUpdatedAt").and_then(|v| v.as_i64()).unwrap_or(0)
            .cmp(&a.get("latestUpdatedAt").and_then(|v| v.as_i64()).unwrap_or(0))
    });

    sessions.sort_by(|a, b| {
        let ac = a.get("isCurrent").and_then(|v| v.as_bool()).unwrap_or(false);
        let bc = b.get("isCurrent").and_then(|v| v.as_bool()).unwrap_or(false);
        if ac != bc {
            return bc.cmp(&ac);
        }
        let ar = a.get("status").and_then(|v| v.as_str()) == Some("working");
        let br = b.get("status").and_then(|v| v.as_str()) == Some("working");
        if ar != br {
            return br.cmp(&ar);
        }
        b.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0)
            .cmp(&a.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0))
    });

    trashed.sort_by(|a, b| {
        b.get("deletedAt").and_then(|v| v.as_i64()).unwrap_or(0)
            .cmp(&a.get("deletedAt").and_then(|v| v.as_i64()).unwrap_or(0))
    });

    json!({
        "currentConvId": current_conv_id,
        "lsConnected": false,
        "counts": { "running": running, "idle": idle, "error": error, "btw": btw_count, "pty": pty_count, "trashed": trashed.len(), "total": sessions.len() },
        "projects": projects,
        "sessions": sessions,
        "trashed": trashed,
    })
}

fn summarize_tool_args(args: &serde_json::Map<String, Value>) -> String {
    let mut pairs = Vec::new();
    for (k, v) in args {
        let val_str = match v {
            Value::Null => continue,
            Value::String(s) if s.is_empty() => continue,
            Value::String(s) => s.clone(),
            _ => v.to_string(),
        };
        let short = if val_str.chars().count() > 160 {
            format!("{}…", val_str.chars().take(160).collect::<String>())
        } else {
            val_str
        };
        pairs.push(format!("{}: {}", k, short));
        if pairs.join("\n").len() > 380 {
            break;
        }
    }
    pairs.join("\n").chars().take(420).collect()
}

fn parse_system_message(raw_content: &str) -> (&'static str, String, String) {
    static HEADER_RE: OnceLock<Regex> = OnceLock::new();
    static MSG_RE: OnceLock<Regex> = OnceLock::new();
    let stripped = HEADER_RE
        .get_or_init(|| Regex::new(r"(?is)^The following is a <SYSTEM_MESSAGE>[\s\S]*?<SYSTEM_MESSAGE>\s*").unwrap())
        .replace(raw_content.trim(), "")
        .trim()
        .to_string();
    let body = stripped.trim_end_matches("</SYSTEM_MESSAGE>").trim();
    if let Some(cap) = MSG_RE
        .get_or_init(|| Regex::new(r"(?s)^\[Message\]\s*(?:timestamp=\S+\s*)?sender=(\S+)\s*(?:priority=\S+\s*)?content=([\s\S]*)$").unwrap())
        .captures(body)
    {
        let sender = &cap[1];
        let content = cap[2].trim();
        if sender.to_lowercase().contains("task-") {
            let short = sender.rsplit('/').next().unwrap_or(sender);
            return ("task", format!("Task · {}", short), content.to_string());
        }
        if is_valid_id(sender) {
            return ("subagent", format!("Subagent · {}", &sender[..sender.len().min(8)]), content.to_string());
        }
        return ("system", format!("System · {}", sender), content.to_string());
    }
    if body.to_lowercase().starts_with("[browser_host_facts") {
        return ("browser", "Browser Facts".into(), body.to_string());
    }
    if body.to_lowercase().starts_with("[plan review") || body.to_lowercase().starts_with("plan mode is") {
        return ("plan", "Plan Review".into(), body.to_string());
    }
    ("system", "System".into(), if body.is_empty() { raw_content.to_string() } else { body.to_string() })
}

fn list_session_artifacts(app_data: &Path, conv_id: &str) -> Vec<Value> {
    let Some(dir) = brain_path(app_data, conv_id, &[]) else {
        return Vec::new();
    };
    if !dir.is_dir() || !within_dir(&app_data.join("brain"), &dir) {
        return Vec::new();
    }
    let skip = [".system_generated", ".user_uploaded", "browser_sandbox", "scratch", "tempmediaStorage"];
    let mut out = Vec::new();
    for name in safe_readdir(&dir) {
        if name.starts_with('.') || name.ends_with(".metadata.json") || skip.contains(&name.as_str()) {
            continue;
        }
        let full = dir.join(&name);
        if full.is_file() {
            let st = stat_of(&full);
            out.push((st.mtime, json!({ "name": name, "size": st.size.max(0), "mtime": st.mtime })));
        }
    }
    out.sort_by(|a, b| b.0.cmp(&a.0));
    out.into_iter().take(20).map(|x| x.1).collect()
}

fn list_session_tasks(app_data: &Path, conv_id: &str) -> Vec<Value> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^task-[A-Za-z0-9_-]+\.log$").unwrap());
    let Some(dir) = brain_path(app_data, conv_id, &[".system_generated", "tasks"]) else {
        return Vec::new();
    };
    if !dir.is_dir() || !within_dir(&app_data.join("brain"), &dir) {
        return Vec::new();
    }
    let mut out = Vec::new();
    for name in safe_readdir(&dir) {
        if !re.is_match(&name) {
            continue;
        }
        let full = dir.join(&name);
        if full.is_file() {
            let st = stat_of(&full);
            out.push((st.mtime, json!({ "name": name, "size": st.size.max(0), "mtime": st.mtime })));
        }
    }
    out.sort_by(|a, b| b.0.cmp(&a.0));
    out.into_iter().take(15).map(|x| x.1).collect()
}

fn get_pty_session_snapshot(pty_id: &str, agy: &AgyManager) -> Option<Value> {
    let sess = agy.get(pty_id)?;
    let info = sess.info();
    let (project_id, proj_meta) = resolve_or_register_workspace_project(&info.cwd);
    let btw_threads: Vec<Value> = if project_id == "outside-of-project" {
        Vec::new()
    } else {
        btw_index_cache()
            .lock()
            .ok()
            .map(|list| {
                list.iter()
                    .filter(|b| b.get("projectId").and_then(|v| v.as_str()) == Some(project_id.as_str()))
                    .take(15)
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    };
    let status = if info.running { "working" } else { "waiting" };
    let etag = format!("pty:{}:{}:{}", info.id, info.running, info.last_output_at);
    Some(json!({
        "sessionId": info.id,
        "ptyId": info.id,
        "isPty": true,
        "ptyRunning": info.running,
        "linkedConvId": info.linked_conv_id,
        "projectId": project_id,
        "projectName": proj_meta.name,
        "workspacePath": info.cwd,
        "title": format!("agy PTY · {}", info.title),
        "summary": if info.cwd.is_empty() { "Interactive agy ConPTY session".to_string() } else { info.cwd.clone() },
        "isCurrent": false,
        "isSwarm": false,
        "isBtw": false,
        "source": "cli",
        "forkStepIndex": 0,
        "parentConversationId": "",
        "pinned": info.running,
        "starred": false,
        "tags": ["pty"],
        "status": status,
        "runState": "",
        "activity": if !info.last_line.is_empty() { info.last_line } else if info.running { "Interactive agy PTY ready".into() } else { "PTY stopped".into() },
        "activityKind": "pty",
        "activeWorkerName": "",
        "stats": {
            "totalSteps": 0,
            "parsedSteps": 0,
            "userTurns": 0,
            "plannerTurns": 0,
            "toolCalls": 0,
            "errorCount": 0,
            "checkpointCount": 0,
            "tokens": { "input": 0, "cacheRead": 0, "output": 0, "total": 0 },
            "latestModel": humanize_model(&info.model),
            "models": if info.model.is_empty() { vec![] } else { vec![humanize_model(&info.model)] },
            "startedAt": info.created_at,
            "updatedAt": info.last_output_at.max(info.created_at),
            "toolBreakdown": [],
        },
        "contextWindow": Value::Null,
        "checklist": Value::Null,
        "checklistHistory": [],
        "liveFocus": Value::Null,
        "latestThinking": Value::Null,
        "subagents": [],
        "subagentsTotal": 0,
        "btwThreads": btw_threads,
        "tasks": [],
        "artifacts": [],
        "truncatedHead": false,
        "offset": 0,
        "before": 0,
        "totalVisibleSteps": 0,
        "steps": [],
        "etag": etag,
        "updatedAt": info.last_output_at.max(info.created_at),
    }))
}

pub fn get_session_snapshot(
    conv_id: &str,
    tail: usize,
    before: usize,
    client_etag: &str,
    current_conv_id: &str,
    agy: &AgyManager,
) -> Option<Value> {
    if is_valid_pty_id(conv_id) {
        return get_pty_session_snapshot(conv_id, agy);
    }
    hydrate_meta_cache();
    let (app_data, tr_path) = locate_conv_app_data(conv_id)?;
    let st = stat_of(&tr_path);
    if st.size <= 0 {
        return None;
    }
    let now = now_ms();
    let live_workers = read_live_swarm_workers(&app_data, conv_id, now);
    let w_sig: String = live_workers
        .iter()
        .map(|w| {
            format!(
                "{}:{}:{}",
                w.get("role").and_then(|v| v.as_str()).unwrap_or(""),
                w.get("status").and_then(|v| v.as_str()).unwrap_or(""),
                w.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0)
            )
        })
        .collect::<Vec<_>>()
        .join(",");
    let safe_tail = tail.clamp(20, 400);
    let etag = format!("{}:{}:{}:{}", st.sig, w_sig, safe_tail, before);
    if !client_etag.is_empty() && client_etag == etag {
        return Some(json!({ "unchanged": true, "etag": etag }));
    }

    let size_u = st.size as u64;
    let mut truncated_head = false;
    let raw = if size_u <= MAX_FULL_READ_BYTES {
        fs::read_to_string(&tr_path).unwrap_or_default()
    } else {
        truncated_head = true;
        let start = size_u.saturating_sub(LARGE_TAIL_BYTES);
        let len = (size_u - start) as usize;
        let mut s = String::new();
        if let Ok(mut f) = File::open(&tr_path) {
            let _ = f.seek(SeekFrom::Start(start));
            let mut buf = vec![0u8; len];
            let n = f.read(&mut buf).unwrap_or(0);
            s = String::from_utf8_lossy(&buf[..n]).into_owned();
            if let Some(nl) = s.find('\n') {
                s = s[nl + 1..].to_string();
            }
        }
        s
    };

    static EXIT_RE: OnceLock<Regex> = OnceLock::new();
    static SUB_RE: OnceLock<Regex> = OnceLock::new();
    let exit_re = EXIT_RE.get_or_init(|| Regex::new(r"(?i)Command exited with code (-?\d+)").unwrap());
    let sub_re = SUB_RE.get_or_init(|| Regex::new(r#"(?i)"conversationId"\s*:\s*"([0-9a-f-]{8,})""#).unwrap());

    let mut steps = Vec::new();
    let mut tool_freq: HashMap<String, usize> = HashMap::new();
    let mut models_seen: Vec<String> = Vec::new();
    let mut models_set: HashSet<String> = HashSet::new();
    let mut sub_meta: HashMap<String, Value> = HashMap::new();

    let mut planner_calls: Vec<Value> = Vec::new();
    let mut planner_index: Option<i64> = None;
    let mut planner_results = 0usize;

    let mut user_turns = 0usize;
    let mut planner_turns = 0usize;
    let mut total_tool_calls = 0usize;
    let mut error_count = 0usize;
    let mut checkpoint_count = 0usize;
    let mut tok_in = 0i64;
    let mut tok_cache = 0i64;
    let mut tok_out = 0i64;
    let mut latest_model = String::new();
    let mut started_at = 0i64;
    let mut updated_at = st.mtime;
    let mut max_step_index = 0usize;
    let mut first_step_index: Option<usize> = None;
    let mut prev_ts = 0i64;
    let mut fallback_title = String::new();

    let mut checklist: Option<Value> = None;
    let mut checklist_runs: Vec<(String, Value)> = Vec::new();
    let mut live_focus: Option<Value> = None;
    let mut latest_thinking: Option<Value> = None;
    let mut first_planner_in: i64 = 0;
    let mut latest_ctx: Option<(i64, String, usize)> = None;
    let mut pending_ask_pos: Option<(usize, usize, usize, i64)> = None;
    let mut last_canceled_ask_pos: Option<(usize, usize, usize, i64)> = None;

    for (i, line) in raw.lines().enumerate() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        let Ok(step) = serde_json::from_str::<Value>(t) else {
            continue;
        };
        if !step.is_object() || is_ui_only_system_message(&step) {
            continue;
        }
        let step_index = step.get("step_index").and_then(|v| v.as_i64()).unwrap_or(i as i64).max(0) as usize;
        if first_step_index.is_none() {
            first_step_index = Some(step_index);
        }
        max_step_index = max_step_index.max(step_index);
        let ts = step.get("created_at").and_then(|v| v.as_str()).map(parse_rfc3339_ms).unwrap_or(0);
        if ts > 0 {
            if started_at == 0 {
                started_at = ts;
            }
            updated_at = updated_at.max(ts);
        }
        let duration_ms = if ts > 0 && prev_ts > 0 && ts >= prev_ts { ts - prev_ts } else { 0 };
        if ts > 0 {
            prev_ts = ts;
        }

        let model_raw = step.get("model").and_then(|v| v.as_str()).unwrap_or("");
        if !model_raw.is_empty() {
            latest_model = model_raw.to_string();
            let hm = humanize_model(model_raw);
            if models_set.insert(hm.clone()) && models_seen.len() < 6 {
                models_seen.push(hm);
            }
        }

        let in_t = step.get("input_tokens").and_then(|v| v.as_i64()).unwrap_or(0);
        let cache_t = step.get("cache_read_tokens").and_then(|v| v.as_i64()).unwrap_or(0);
        let out_t = step.get("output_tokens").and_then(|v| v.as_i64()).unwrap_or(0);
        tok_in += in_t;
        tok_cache += cache_t;
        tok_out += out_t;
        let tokens_val = if in_t > 0 || cache_t > 0 || out_t > 0 {
            json!({ "input": in_t, "cacheRead": cache_t, "output": out_t })
        } else {
            Value::Null
        };

        let status = step.get("status").and_then(|v| v.as_str()).unwrap_or("DONE");
        let typ = step.get("type").and_then(|v| v.as_str()).unwrap_or("UNKNOWN");
        let error = step.get("error").and_then(|v| v.as_str()).map(|s| clip_text(s, 800)).unwrap_or_default();
        if typ == "ERROR_MESSAGE" || status == "ERROR" {
            error_count += 1;
        }

        match typ {
            "USER_INPUT" => {
                user_turns += 1;
                let raw_content = step.get("content").and_then(|v| v.as_str()).unwrap_or("");
                let media = extract_step_media(&app_data, conv_id, raw_content);
                let mut clean = strip_user_request_wrapper(raw_content);
                if !media.is_empty() {
                    clean = strip_rendered_upload_lines(&clean);
                }
                if let Some((s_idx, b_idx, _, _)) = pending_ask_pos.or(last_canceled_ask_pos) {
                    let ans = parse_ask_answers(&clean);
                    if !ans.is_empty() {
                        if let Some(badge) = steps
                            .get_mut(s_idx)
                            .and_then(|s: &mut Value| s.get_mut("toolCalls"))
                            .and_then(|tcs| tcs.get_mut(b_idx))
                            .and_then(|b| b.as_object_mut())
                        {
                            badge.insert("answered".into(), json!(true));
                            badge.insert("canceled".into(), json!(false));
                            badge.insert("answers".into(), Value::Object(ans));
                        }
                    }
                    pending_ask_pos = None;
                    last_canceled_ask_pos = None;
                }
                if fallback_title.is_empty() && !clean.is_empty() {
                    fallback_title = one_line(&clean, 96);
                }
                steps.push(json!({
                    "index": step_index,
                    "type": typ,
                    "category": "user",
                    "status": status,
                    "ts": ts,
                    "durationMs": 0,
                    "model": "",
                    "tokens": Value::Null,
                    "thinking": "",
                    "thinkingTitle": "",
                    "text": clip_text(&clean, STEP_TEXT_CAP),
                    "media": media,
                    "toolName": "",
                    "toolSummary": "",
                    "exitCode": Value::Null,
                    "toolCalls": [],
                    "subagentId": "",
                    "subagentRole": "",
                    "error": error,
                }));
            }
            "PLANNER_RESPONSE" => {
                planner_turns += 1;
                let ctx_used = in_t + cache_t + out_t;
                if ctx_used > 0 {
                    let first_sum = in_t + cache_t;
                    if first_planner_in == 0 && first_step_index == Some(0) && (4_000..=65_000).contains(&first_sum) {
                        first_planner_in = first_sum;
                    }
                    let mdl = if !model_raw.is_empty() { model_raw } else { latest_model.as_str() };
                    latest_ctx = Some((ctx_used, mdl.to_string(), step_index));
                }
                let calls = step.get("tool_calls").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                planner_calls = calls.clone();
                planner_index = Some(step_index as i64);
                planner_results = 0;

                let mut badges = Vec::new();
                let mut media_scan_buf = step
                    .get("content")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let mut ask_badge_idx: Option<usize> = None;
                for tc in &calls {
                    let name = tc.get("name").and_then(|v| v.as_str()).unwrap_or("");
                    if name.is_empty() {
                        continue;
                    }
                    total_tool_calls += 1;
                    *tool_freq.entry(name.to_string()).or_insert(0) += 1;
                    let args_obj = tc.get("args").and_then(|v| v.as_object());
                    if let Some(a) = args_obj {
                        for k in ["Path", "TargetFile", "AbsolutePath"] {
                            if let Some(pv) = a.get(k).and_then(|v| v.as_str()) {
                                media_scan_buf.push('\n');
                                media_scan_buf.push_str(pv);
                            }
                        }
                    }
                    if name == "ask_question" {
                        let qs = parse_ask_questions(args_obj.and_then(|a| a.get("questions")));
                        if !qs.is_empty() {
                            ask_badge_idx = Some(badges.len());
                            badges.push(json!({
                                "name": name,
                                "summary": format!("{} question{}", qs.len(), if qs.len() == 1 { "" } else { "s" }),
                                "role": "",
                                "argsPreview": "",
                                "questions": qs,
                                "answered": false,
                                "canceled": false,
                                "answers": {},
                            }));
                            continue;
                        }
                    }
                    if name == "update_steps" {
                        let parsed_items: Vec<ChecklistItem> = parse_checklist_steps(args_obj.and_then(|a| a.get("steps")));
                        if !parsed_items.is_empty() {
                            if let Some(sum) = summarize_checklist(&parsed_items) {
                                let cl_val = json!({
                                    "items": parsed_items,
                                    "done": sum.done,
                                    "inProgress": sum.in_progress,
                                    "failed": sum.failed,
                                    "skipped": sum.skipped,
                                    "total": sum.total,
                                    "currentTitle": sum.current_title,
                                    "stepIndex": step_index,
                                    "ts": ts,
                                });
                                checklist = Some(cl_val.clone());
                                let run_key = parsed_items.iter().map(|x| x.title.as_str()).collect::<Vec<_>>().join("\n");
                                if let Some(last) = checklist_runs.last_mut() {
                                    if last.0 == run_key {
                                        last.1 = cl_val;
                                    } else {
                                        checklist_runs.push((run_key, cl_val));
                                    }
                                } else {
                                    checklist_runs.push((run_key, cl_val));
                                }
                                if checklist_runs.len() > 8 {
                                    checklist_runs.remove(0);
                                }
                                let sum_txt = if sum.current_title.is_empty() {
                                    format!("{}/{}", sum.done, sum.total)
                                } else {
                                    format!("{}/{} · {}", sum.done, sum.total, sum.current_title)
                                };
                                badges.push(json!({
                                    "name": name,
                                    "summary": sum_txt,
                                    "role": "",
                                    "argsPreview": "",
                                    "checklist": parsed_items,
                                }));
                                continue;
                            }
                        }
                    } else if name == "update_focus" {
                        let f = value_str(args_obj.and_then(|a| a.get("focus")));
                        let fl = one_line(&f, 140);
                        if !fl.is_empty() {
                            live_focus = Some(json!({ "text": fl, "stepIndex": step_index, "ts": ts }));
                            badges.push(json!({ "name": name, "summary": fl, "role": "", "argsPreview": "" }));
                            continue;
                        }
                    }
                    let summary = describe_tool_call(tc);
                    let role = if name == "invoke_subagent" {
                        value_str(args_obj.and_then(|a| a.get("Role")))
                    } else {
                        String::new()
                    };
                    let args_preview = args_obj.map(summarize_tool_args).unwrap_or_default();
                    badges.push(json!({
                        "name": name,
                        "summary": if summary == name { "" } else { &summary },
                        "role": role,
                        "argsPreview": args_preview,
                    }));
                }

                let thinking_raw = step.get("thinking").and_then(|v| v.as_str()).unwrap_or("");
                let thinking = if thinking_raw.trim().is_empty() {
                    String::new()
                } else {
                    clip_text(thinking_raw.trim(), STEP_THINKING_CAP)
                };
                let think_title = thinking_heading(thinking_raw);
                if !thinking.is_empty() {
                    latest_thinking = Some(json!({
                        "title": if think_title.is_empty() { "Thinking" } else { &think_title },
                        "text": thinking,
                        "stepIndex": step_index,
                        "ts": ts,
                        "durationMs": duration_ms,
                    }));
                }
                let text = clip_text(step.get("content").and_then(|v| v.as_str()).unwrap_or("").trim(), STEP_TEXT_CAP);
                let media = extract_step_media(&app_data, conv_id, &media_scan_buf);
                let cat = if !error.is_empty() || status == "ERROR" { "error" } else { "model" };
                if let Some(b_idx) = ask_badge_idx {
                    last_canceled_ask_pos = None;
                    pending_ask_pos = Some((steps.len(), b_idx, step_index, ts));
                }
                steps.push(json!({
                    "index": step_index,
                    "type": typ,
                    "category": cat,
                    "status": status,
                    "ts": ts,
                    "durationMs": duration_ms,
                    "model": humanize_model(model_raw),
                    "tokens": tokens_val,
                    "thinking": thinking,
                    "thinkingTitle": think_title,
                    "text": text,
                    "media": media,
                    "toolName": "",
                    "toolSummary": "",
                    "exitCode": Value::Null,
                    "toolCalls": badges,
                    "subagentId": "",
                    "subagentRole": "",
                    "error": error,
                }));
            }
            "GENERIC" => {
                let call_idx = if let Some(pi) = planner_index {
                    (step_index as i64 - pi - 1) as isize
                } else {
                    planner_results as isize
                };
                let call = if call_idx >= 0 && (call_idx as usize) < planner_calls.len() {
                    Some(&planner_calls[call_idx as usize])
                } else {
                    None
                };
                planner_results += 1;
                let tool_name = call.and_then(|c| c.get("name")).and_then(|v| v.as_str()).unwrap_or("");
                let tool_summary = call.map(describe_tool_call).unwrap_or_default();
                let content = step.get("content").and_then(|v| v.as_str()).unwrap_or("");
                let exit_code = step
                    .get("exit_code")
                    .and_then(|v| v.as_i64())
                    .or_else(|| exit_re.captures(content).and_then(|c| c[1].parse::<i64>().ok()));

                let mut sub_id = String::new();
                let mut sub_role = String::new();
                if tool_name == "invoke_subagent" {
                    if let Some(cap) = sub_re.captures(content) {
                        sub_id = cap[1].to_string();
                        let args_obj = call.and_then(|c| c.get("args")).and_then(|v| v.as_object());
                        sub_role = value_str(args_obj.and_then(|a| a.get("Role").or_else(|| a.get("TypeName"))));
                        if sub_role.is_empty() {
                            sub_role = "Subagent".into();
                        }
                        sub_meta.insert(
                            sub_id.clone(),
                            json!({
                                "id": sub_id,
                                "role": sub_role,
                                "typeName": value_str(args_obj.and_then(|a| a.get("TypeName"))),
                                "spawnedAt": ts,
                                "spawnStep": step_index,
                            }),
                        );
                    }
                }
                let is_ask_answer = tool_name == "ask_question";
                if is_ask_answer {
                    if let Some((s_idx, b_idx, ask_step_idx, ask_ts)) = pending_ask_pos {
                        if planner_index == Some(ask_step_idx as i64) {
                            let st_up = status.to_ascii_uppercase();
                            let canceled_text = content.to_ascii_lowercase().contains("step was canceled")
                                || content.to_ascii_lowercase().contains("tool execution was canceled");
                            if st_up == "CANCELED" || st_up == "ERROR" || canceled_text {
                                if let Some(badge) = steps
                                    .get_mut(s_idx)
                                    .and_then(|s| s.get_mut("toolCalls"))
                                    .and_then(|tcs| tcs.get_mut(b_idx))
                                    .and_then(|b| b.as_object_mut())
                                {
                                    badge.insert("canceled".into(), json!(true));
                                }
                                last_canceled_ask_pos = Some((s_idx, b_idx, ask_step_idx, ask_ts));
                                pending_ask_pos = None;
                            } else if st_up == "DONE" {
                                let answers = parse_ask_answers(content);
                                if let Some(badge) = steps
                                    .get_mut(s_idx)
                                    .and_then(|s| s.get_mut("toolCalls"))
                                    .and_then(|tcs| tcs.get_mut(b_idx))
                                    .and_then(|b| b.as_object_mut())
                                {
                                    badge.insert("answered".into(), json!(true));
                                    badge.insert("canceled".into(), json!(false));
                                    badge.insert("answers".into(), Value::Object(answers));
                                }
                                pending_ask_pos = None;
                                last_canceled_ask_pos = None;
                            }
                            // If RUNNING/WAITING/PENDING, keep pending_ask_pos active!
                        }
                    }
                }
                let media = extract_step_media(&app_data, conv_id, content);
                let is_err = status == "ERROR" || exit_code.map(|c| c != 0).unwrap_or(false);
                if is_err && status != "ERROR" {
                    error_count += 1;
                }
                steps.push(json!({
                    "index": step_index,
                    "type": typ,
                    "category": if is_err { "error" } else { "tool" },
                    "status": status,
                    "ts": ts,
                    "durationMs": duration_ms,
                    "model": "",
                    "tokens": Value::Null,
                    "thinking": "",
                    "thinkingTitle": "",
                    "text": clip_text(content, STEP_TEXT_CAP),
                    "media": media,
                    "toolName": tool_name,
                    "toolSummary": tool_summary,
                    "isMetaTool": !is_err && is_meta_tool(tool_name),
                    "isAskAnswer": is_ask_answer,
                    "exitCode": exit_code,
                    "toolCalls": [],
                    "subagentId": sub_id,
                    "subagentRole": sub_role,
                    "error": error,
                }));
            }
            "CHECKPOINT" => {
                checkpoint_count += 1;
                let content = step.get("content").and_then(|v| v.as_str()).unwrap_or("Context checkpoint created");
                steps.push(json!({
                    "index": step_index,
                    "type": typ,
                    "category": "checkpoint",
                    "status": status,
                    "ts": ts,
                    "durationMs": 0,
                    "model": "",
                    "tokens": Value::Null,
                    "thinking": "",
                    "thinkingTitle": "",
                    "text": clip_text(content, 1200),
                    "toolName": "",
                    "toolSummary": "Context checkpoint",
                    "exitCode": Value::Null,
                    "toolCalls": [],
                    "subagentId": "",
                    "subagentRole": "",
                    "error": error,
                }));
            }
            "ERROR_MESSAGE" => {
                let content = step.get("content").and_then(|v| v.as_str()).unwrap_or(if error.is_empty() { "Error" } else { &error });
                let media = extract_step_media(&app_data, conv_id, content);
                steps.push(json!({
                    "index": step_index,
                    "type": typ,
                    "category": "error",
                    "status": if status.is_empty() { "ERROR" } else { status },
                    "ts": ts,
                    "durationMs": duration_ms,
                    "model": humanize_model(model_raw),
                    "tokens": Value::Null,
                    "thinking": "",
                    "thinkingTitle": "",
                    "text": clip_text(content, STEP_TEXT_CAP),
                    "media": media,
                    "toolName": "",
                    "toolSummary": "",
                    "exitCode": Value::Null,
                    "toolCalls": [],
                    "subagentId": "",
                    "subagentRole": "",
                    "error": error,
                }));
            }
            _ => {
                let content = step.get("content").and_then(|v| v.as_str()).unwrap_or("").trim();
                if content.is_empty() && error.is_empty() {
                    continue;
                }
                let media = extract_step_media(&app_data, conv_id, content);
                let (sys_kind, sys_label, sys_text) = parse_system_message(content);
                steps.push(json!({
                    "index": step_index,
                    "type": typ,
                    "category": "system",
                    "systemKind": sys_kind,
                    "toolSummary": sys_label,
                    "status": status,
                    "ts": ts,
                    "durationMs": duration_ms,
                    "model": "",
                    "tokens": Value::Null,
                    "thinking": "",
                    "thinkingTitle": "",
                    "text": clip_text(&sys_text, 2400),
                    "media": media,
                    "toolName": "",
                    "exitCode": Value::Null,
                    "toolCalls": [],
                    "subagentId": "",
                    "subagentRole": "",
                    "error": error,
                }));
            }
        }
    }

    let first_idx = first_step_index.unwrap_or(0);
    let tr = summarize_transcript(&app_data, conv_id, false);
    let (swarm_ids, worker_ids) = get_swarm_registry_sets();
    let global_subs = get_all_subagent_conv_ids();
    let is_btw = !swarm_ids.contains(conv_id) && !worker_ids.contains(conv_id) && !global_subs.contains(conv_id) && first_idx > 0;

    let mut tool_breakdown: Vec<(String, usize)> = tool_freq.into_iter().collect();
    tool_breakdown.sort_by(|a, b| b.1.cmp(&a.1));
    let tool_breakdown_json: Vec<Value> = tool_breakdown
        .into_iter()
        .take(10)
        .map(|(name, count)| json!({ "name": name, "count": count }))
        .collect();

    let raw_total_steps = steps.len().max(max_step_index + 1);
    let own_total_steps = if is_btw {
        steps.len().max(raw_total_steps.saturating_sub(first_idx))
    } else {
        raw_total_steps
    };

    let checklist_history: Vec<Value> = if checklist_runs.len() > 1 {
        checklist_runs[..checklist_runs.len() - 1]
            .iter()
            .rev()
            .take(6)
            .map(|r| {
                let mut c = r.1.clone();
                finalize_checklist_value(&mut c);
                c
            })
            .collect()
    } else {
        Vec::new()
    };

    let context_window: Value = if let Some((used, mdl, s_idx)) = latest_ctx {
        if used > 0 {
            let ml = mdl.to_lowercase();
            let limit: i64 = if ml.contains("claude") {
                200_000
            } else if ml.contains("gpt") {
                256_000
            } else {
                512_000
            };
            let instructions = if first_planner_in > 0 {
                used.min(first_planner_in)
            } else if used > 26_000 {
                26_000
            } else {
                ((used as f64) * 0.25).round() as i64
            };
            let conversation = (used - instructions).max(0);
            let free = (limit - used).max(0);
            let used_pct = (((used as f64) / (limit as f64)) * 100.0).round().clamp(0.0, 100.0) as i64;
            json!({
                "used": used,
                "limit": limit,
                "usedPct": used_pct,
                "instructions": instructions,
                "conversation": conversation,
                "free": free,
                "model": humanize_model(&mdl),
                "stepIndex": s_idx,
            })
        } else {
            Value::Null
        }
    } else {
        Value::Null
    };

    let pending_question: Value = pending_ask_pos
        .and_then(|(s_idx, b_idx, ask_step_idx, ask_ts)| {
            let qs = steps
                .get(s_idx)
                .and_then(|s| s.get("toolCalls"))
                .and_then(|tcs| tcs.get(b_idx))
                .and_then(|b| b.get("questions"))
                .cloned()?;
            Some(json!({
                "stepIndex": ask_step_idx,
                "ts": ask_ts,
                "questions": qs,
            }))
        })
        .unwrap_or(Value::Null);

    let total_visible = steps.len();
    let end = if before > 0 { before.min(total_visible) } else { total_visible };
    let start = end.saturating_sub(safe_tail);
    let slice = steps[start..end].to_vec();

    let mut seen_sub = HashSet::new();
    let mut subagents_all = Vec::new();
    for w in &live_workers {
        if let Some(id) = w.get("id").and_then(|v| v.as_str()) {
            if seen_sub.insert(id.to_string()) {
                subagents_all.push(w.clone());
            }
        }
    }
    for sub in sub_meta.values() {
        let sid = sub.get("id").and_then(|v| v.as_str()).unwrap_or("");
        if sid.is_empty() || !seen_sub.insert(sid.to_string()) {
            continue;
        }
        let sub_tr = summarize_transcript(&app_data, sid, false);
        subagents_all.push(json!({
            "id": sid,
            "role": sub.get("role").cloned().unwrap_or(json!("Subagent")),
            "typeName": sub.get("typeName").cloned().unwrap_or(json!("")),
            "kind": "subagent",
            "status": resolve_session_status(Some(&sub_tr), now),
            "steps": sub_tr.steps,
            "activity": sub_tr.activity,
            "updatedAt": if sub_tr.mtime > 0 { sub_tr.mtime } else { sub.get("spawnedAt").and_then(|v| v.as_i64()).unwrap_or(0) },
        }));
    }
    for sub in read_subagent_registry(&app_data, conv_id) {
        let sid = sub.get("id").and_then(|v| v.as_str()).unwrap_or("");
        if sid.is_empty() || !seen_sub.insert(sid.to_string()) {
            continue;
        }
        let sub_tr = summarize_transcript(&app_data, sid, false);
        subagents_all.push(json!({
            "id": sid,
            "role": sub.get("role").cloned().unwrap_or(json!("Subagent")),
            "typeName": sub.get("typeName").cloned().unwrap_or(json!("")),
            "kind": "subagent",
            "status": resolve_session_status(Some(&sub_tr), now),
            "steps": sub_tr.steps,
            "activity": sub_tr.activity,
            "updatedAt": sub_tr.mtime,
        }));
    }
    let subagents_total = subagents_all.len();
    subagents_all.truncate(30);

    let mut status = resolve_session_status(Some(&tr), now);
    let mut activity = tr.activity.clone();
    let mut activity_kind = tr.activity_kind.clone();
    let mut active_worker_name = String::new();
    if let Some(aw) = subagents_all
        .iter()
        .find(|s| s.get("status").and_then(|v| v.as_str()) == Some("working"))
    {
        if status != "working" {
            status = "working";
            active_worker_name = aw.get("role").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if activity.is_empty() || is_meta_tool(&activity) {
                let wa = aw.get("activity").and_then(|v| v.as_str()).unwrap_or("Working…");
                activity = format!("@{}: {}", active_worker_name, wa);
                activity_kind = "worker".into();
            }
        }
    }

    if status == "waiting" {
        if let Some(ref mut cl) = checklist {
            finalize_checklist_value(cl);
        }
    }

    let persisted = get_cached_conv_meta(conv_id);
    let source = source_of_app_data(&app_data);
    let mut project_id = persisted
        .as_ref()
        .map(|c| c.project_id.clone())
        .filter(|s| !s.is_empty() && s != "default-cli-project")
        .unwrap_or_else(|| "outside-of-project".into());
    let title = persisted
        .as_ref()
        .map(|c| c.title.clone())
        .filter(|s| !s.is_empty())
        .or_else(|| if !fallback_title.is_empty() { Some(fallback_title.clone()) } else { None })
        .unwrap_or_else(|| format!("Conversation {}", &conv_id[..conv_id.len().min(8)]));
    if project_id == "outside-of-project" && source == "cli" && is_btw {
        if let Some(ws) = infer_cli_btw_workspace(&title, started_at) {
            let (pid, _) = resolve_or_register_workspace_project(&ws);
            project_id = pid;
        }
    }
    let project_info = get_cached_project(&project_id);
    let linked_pty_id = agy.find_running_by_conv_id(conv_id).unwrap_or_default();
    let linked_pty_running = !linked_pty_id.is_empty();

    let btw_threads: Vec<Value> = if is_btw || project_id == "outside-of-project" {
        Vec::new()
    } else {
        btw_index_cache()
            .lock()
            .ok()
            .map(|list| {
                list.iter()
                    .filter(|b| {
                        b.get("id").and_then(|v| v.as_str()) != Some(conv_id)
                            && b.get("projectId").and_then(|v| v.as_str()) == Some(project_id.as_str())
                            && b.get("forkStepIndex").and_then(|v| v.as_u64()).unwrap_or(0) as usize <= raw_total_steps + 250
                    })
                    .take(15)
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    };

    let trash_map = load_trash_map();
    let is_trashed = trash_map.contains_key(conv_id);

    Some(json!({
        "sessionId": conv_id,
        "projectId": project_id,
        "projectName": project_info.name,
        "workspacePath": project_info.workspace_path,
        "title": title,
        "summary": "",
        "trashed": is_trashed,
        "isCurrent": !current_conv_id.is_empty() && conv_id == current_conv_id,
        "isSwarm": swarm_ids.contains(conv_id),
        "isBtw": is_btw,
        "source": source,
        "ptyId": linked_pty_id,
        "ptyRunning": linked_pty_running,
        "forkStepIndex": if is_btw { first_idx } else { 0 },
        "parentConversationId": "",
        "pinned": false,
        "starred": false,
        "tags": [],
        "status": status,
        "runState": "",
        "activity": activity,
        "activityKind": activity_kind,
        "activeWorkerName": active_worker_name,
        "stats": {
            "totalSteps": own_total_steps,
            "parsedSteps": steps.len(),
            "userTurns": user_turns,
            "plannerTurns": planner_turns,
            "toolCalls": total_tool_calls,
            "errorCount": error_count,
            "checkpointCount": checkpoint_count,
            "tokens": {
                "input": tok_in,
                "cacheRead": tok_cache,
                "output": tok_out,
                "total": tok_in + tok_out,
            },
            "latestModel": humanize_model(&latest_model),
            "models": models_seen,
            "startedAt": started_at,
            "updatedAt": updated_at,
            "toolBreakdown": tool_breakdown_json,
        },
        "contextWindow": context_window,
        "checklist": checklist,
        "checklistHistory": checklist_history,
        "liveFocus": live_focus,
        "latestThinking": latest_thinking,
        "pendingQuestion": pending_question,
        "subagents": subagents_all,
        "subagentsTotal": subagents_total,
        "btwThreads": btw_threads,
        "tasks": list_session_tasks(&app_data, conv_id),
        "artifacts": list_session_artifacts(&app_data, conv_id),
        "truncatedHead": truncated_head,
        "offset": start,
        "before": end,
        "totalVisibleSteps": total_visible,
        "steps": slice,
        "etag": etag,
        "updatedAt": updated_at,
    }))
}

pub fn get_session_raw(conv_id: &str) -> Option<Value> {
    let (_app_data, tp) = locate_conv_app_data(conv_id)?;
    let st = stat_of(&tp);
    let size_u = st.size.max(0) as u64;
    let len = size_u.min(RAW_TAIL_BYTES) as usize;
    let start = size_u.saturating_sub(len as u64);
    let truncated = start > 0;
    let mut tail = String::new();
    if len > 0 {
        if let Ok(mut f) = File::open(&tp) {
            let _ = f.seek(SeekFrom::Start(start));
            let mut buf = vec![0u8; len];
            let n = f.read(&mut buf).unwrap_or(0);
            tail = String::from_utf8_lossy(&buf[..n]).into_owned();
            if truncated {
                if let Some(nl) = tail.find('\n') {
                    tail = tail[nl + 1..].to_string();
                }
            }
        }
    }
    Some(json!({
        "sessionId": conv_id,
        "transcriptTail": tail,
        "totalBytes": size_u,
        "truncated": truncated,
    }))
}

pub fn read_session_artifact(conv_id: &str, file_name: &str) -> Result<Value, (u16, String)> {
    let safe = file_name.trim();
    if !is_valid_id(conv_id) || safe.is_empty() || safe.contains('/') || safe.contains('\\') || safe.contains("..") || safe.starts_with('.') {
        return Err((400, "Invalid artifact filename".into()));
    }
    let Some((app_data, _)) = locate_conv_app_data(conv_id) else {
        return Err((404, "Conversation not found".into()));
    };
    let Some(target) = brain_path(&app_data, conv_id, &[safe]) else {
        return Err((404, "Artifact not found".into()));
    };
    if !ok_brain_file(&app_data, &target) {
        return Err((404, "Artifact not found".into()));
    }
    let meta = fs::metadata(&target).map_err(|_| (404, "Artifact not found".into()))?;
    let lower = safe.to_lowercase();
    let img_ct = if lower.ends_with(".png") {
        Some("image/png")
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        Some("image/jpeg")
    } else if lower.ends_with(".webp") {
        Some("image/webp")
    } else if lower.ends_with(".gif") {
        Some("image/gif")
    } else if lower.ends_with(".svg") {
        Some("image/svg+xml")
    } else {
        None
    };
    if let Some(ct) = img_ct {
        if meta.len() > ARTIFACT_IMG_MAX_BYTES {
            return Err((413, "Image too large".into()));
        }
        return Ok(json!({ "kind": "image", "name": safe, "contentType": ct, "size": meta.len(), "_path": target.to_string_lossy() }));
    }
    let mut f = File::open(&target).map_err(|_| (500, "Could not read artifact".into()))?;
    let to_read = (meta.len() as usize).min(ARTIFACT_TEXT_MAX_BYTES);
    let mut buf = vec![0u8; to_read];
    let n = f.read(&mut buf).unwrap_or(0);
    let text = String::from_utf8_lossy(&buf[..n]).into_owned();
    Ok(json!({
        "kind": "text",
        "name": safe,
        "size": meta.len(),
        "truncated": meta.len() as usize > ARTIFACT_TEXT_MAX_BYTES,
        "text": text,
    }))
}

pub fn read_session_task_log(conv_id: &str, file_name: &str) -> Result<Value, (u16, String)> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let safe = file_name.trim();
    if !is_valid_id(conv_id) || !RE.get_or_init(|| Regex::new(r"^task-[A-Za-z0-9_-]+\.log$").unwrap()).is_match(safe) {
        return Err((400, "Invalid task log name".into()));
    }
    let Some((app_data, _)) = locate_conv_app_data(conv_id) else {
        return Err((404, "Conversation not found".into()));
    };
    let Some(target) = brain_path(&app_data, conv_id, &[".system_generated", "tasks", safe]) else {
        return Err((404, "Task log not found".into()));
    };
    if !ok_brain_file(&app_data, &target) {
        return Err((404, "Task log not found".into()));
    }
    let st = stat_of(&target);
    let size_u = st.size.max(0) as u64;
    let len = size_u.min(TASK_LOG_MAX_BYTES) as usize;
    let start = size_u.saturating_sub(len as u64);
    let truncated = start > 0;
    let mut text = String::new();
    if len > 0 {
        if let Ok(mut f) = File::open(&target) {
            let _ = f.seek(SeekFrom::Start(start));
            let mut buf = vec![0u8; len];
            let n = f.read(&mut buf).unwrap_or(0);
            text = String::from_utf8_lossy(&buf[..n]).into_owned();
            if truncated {
                if let Some(nl) = text.find('\n') {
                    text = text[nl + 1..].to_string();
                }
            }
        }
    }
    Ok(json!({
        "name": safe,
        "totalBytes": size_u,
        "truncated": truncated,
        "text": text,
    }))
}

fn is_valid_model_id(raw: &str) -> bool {
    let s = raw.trim();
    s.is_empty()
        || (s.len() <= 64
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.'))
}

fn has_sidecar_direct_env() -> bool {
    !std::env::var("ANTIGRAVITY_LS_ADDRESS").unwrap_or_default().is_empty()
        && !std::env::var("ANTIGRAVITY_CSRF_TOKEN").unwrap_or_default().is_empty()
        && !std::env::var("ANTIGRAVITY_EXECUTABLE_DATA_DIR").unwrap_or_default().is_empty()
}

pub async fn create_session(payload: &Value, bridge: &BridgeClient) -> (u16, Value) {
    if !bridge.is_connected() && !bridge.is_user_disconnected() {
        let _ = bridge.auto_connect_local().await;
    }
    if let Some(resp) = bridge.forward_post("/api/sessions/create", payload).await {
        return resp;
    }
    if !has_sidecar_direct_env() {
        return (503, json!({
            "ok": false,
            "needsBridge": true,
            "error": "Open Swarm Studio inside Antigravity Desktop (auto-connects) or switch Runtime to agy CLI (Live PTY)."
        }));
    }
    let addr = std::env::var("ANTIGRAVITY_LS_ADDRESS").unwrap_or_default();
    let token = std::env::var("ANTIGRAVITY_CSRF_TOKEN").unwrap_or_default();
    let attachments: Vec<String> = payload
        .get("attachments")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default();
    let suffix = format_attachments_suffix(&attachments);
    let mut body = serde_json::Map::new();
    if let Some(pid) = payload.get("projectId").and_then(|v| v.as_str()) {
        if !pid.is_empty() && pid != "outside-of-project" && !pid.starts_with("local-") && is_valid_id(pid) {
            body.insert("projectId".into(), json!(pid));
        }
    }
    if let Some(title) = payload.get("title").and_then(|v| v.as_str()) {
        if !title.trim().is_empty() {
            body.insert("title".into(), json!(title.trim()));
        }
    }
    if let Some(model) = payload.get("model").and_then(|v| v.as_str()) {
        let m = model.trim();
        if !m.is_empty() && is_valid_model_id(m) {
            body.insert("model".into(), json!(m));
        }
    }
    let prompt_txt = format!("{}{}", payload.get("prompt").and_then(|v| v.as_str()).unwrap_or("").trim(), suffix);
    if !prompt_txt.trim().is_empty() {
        body.insert("prompt".into(), json!([{ "text": prompt_txt.trim() }]));
    }
    let json_body = serde_json::to_string(&body).unwrap_or_else(|_| "{}".into());
    match ls_post_raw(&addr, &token, "CreateConversation", &json_body).await {
        Ok(val) => {
            let conv = val.get("conversation").cloned().unwrap_or(val);
            (200, json!({ "ok": true, "conversation": conv }))
        }
        Err(e) => (502, json!({ "ok": false, "error": e })),
    }
}

pub async fn send_session_message(
    payload: &Value,
    bridge: &BridgeClient,
    agy: &AgyManager,
    streams: &AgyStreamManager,
) -> (u16, Value) {
    let conv_id = payload.get("conversationId").and_then(|v| v.as_str()).unwrap_or("").trim();
    let msg = payload.get("message").and_then(|v| v.as_str()).unwrap_or("").trim();
    let model = payload.get("model").and_then(|v| v.as_str()).unwrap_or("").trim();
    let attachments: Vec<String> = payload
        .get("attachments")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default();
    if !is_valid_id(conv_id) && !is_valid_pty_id(conv_id) {
        return (400, json!({ "ok": false, "error": "Invalid conversationId." }));
    }
    let full_msg = format!("{}{}", msg, format_attachments_suffix(&attachments)).trim().to_string();
    if full_msg.is_empty() {
        return (400, json!({ "ok": false, "error": "Message cannot be empty." }));
    }
    // Priority 0: route straight into a live agy ConPTY session (supports /btw, /plan, etc.)
    if is_valid_pty_id(conv_id) {
        let (code, val) = agy.send_input(conv_id, &full_msg, true, "");
        return if code == 200 {
            (200, json!({ "ok": true, "mode": "agy-pty", "ptyId": conv_id }))
        } else {
            (code, val)
        };
    }
    if let Some(pty_id) = agy.find_running_by_conv_id(conv_id) {
        let (code, val) = agy.send_input(&pty_id, &full_msg, true, "");
        return if code == 200 {
            (200, json!({ "ok": true, "mode": "agy-pty", "ptyId": pty_id }))
        } else {
            (code, val)
        };
    }
    // Priority 1: CLI conversations always run via native agy stream-json even when Desktop Bridge is connected.
    if conversation_source(conv_id) == Some("cli") {
        let ws_cwd = get_cached_conv_meta(conv_id)
            .map(|m| get_cached_project(&m.project_id).workspace_path)
            .unwrap_or_default();
        let req_mode = payload.get("mode").and_then(|v| v.as_str()).unwrap_or("").trim();
        let mode = if matches!(req_mode, "plan" | "accept-edits" | "auto") {
            req_mode
        } else {
            "auto"
        };
        let (code, val) = streams.start_turn(
            "chat",
            &full_msg,
            msg,
            &ws_cwd,
            conv_id,
            model,
            mode,
            "",
            false,
        );
        if code == 200 {
            let run_id = val
                .get("run")
                .and_then(|r| r.get("runId"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            return (
                200,
                json!({
                    "ok": true,
                    "mode": "agy-stream",
                    "runId": run_id,
                    "run": val.get("run").cloned().unwrap_or(Value::Null),
                }),
            );
        }
        return (code, val);
    }
    // Priority 2: Desktop / Swarm conversations always prefer the connected Sidecar Desktop Bridge.
    if !bridge.is_connected() && !bridge.is_user_disconnected() {
        let _ = bridge.auto_connect_local().await;
    }
    if let Some(resp) = bridge.forward_post("/api/sessions/send", payload).await {
        return resp;
    }
    // Priority 3: Fallback only when running as an actual Antigravity sidecar.
    if !has_sidecar_direct_env() {
        return (503, json!({
            "ok": false,
            "needsBridge": true,
            "error": "Desktop conversation needs Antigravity Sidecar Bridge (click 🌐 in topbar to connect) or open 'agy PTY' for CLI chats."
        }));
    }
    let exe = std::env::var("ANTIGRAVITY_AGENTAPI_EXE").unwrap_or_default();
    let mut cmd = if exe.is_empty() {
        let mut c = tokio::process::Command::new("agentapi");
        c.arg("send-message").arg("--as-user");
        c
    } else {
        let mut c = tokio::process::Command::new(&exe);
        c.arg("agentapi").arg("send-message").arg("--as-user");
        c
    };
    if !model.is_empty() && is_valid_model_id(model) {
        cmd.arg(format!("--model={}", model));
    }
    cmd.arg(conv_id).arg(&full_msg);
    match cmd.output().await {
        Ok(out) if out.status.success() => (200, json!({ "ok": true })),
        Ok(out) => {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let msg = if !stderr.is_empty() && !stdout.is_empty() {
                format!("{} ({})", stderr, stdout)
            } else if !stderr.is_empty() {
                stderr
            } else if !stdout.is_empty() {
                stdout
            } else {
                format!("agentapi exited with status {}", out.status)
            };
            (502, json!({ "ok": false, "error": msg }))
        }
        Err(e) => (502, json!({ "ok": false, "error": e.to_string() })),
    }
}

async fn ls_post_raw(addr: &str, token: &str, method: &str, json_body: &str) -> Result<Value, String> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut stream = tokio::net::TcpStream::connect(addr)
        .await
        .map_err(|e| format!("LS connect error: {}", e))?;
    let req = format!(
        "POST /product.v1.ConversationService/{} HTTP/1.1\r\nHost: {}\r\nContent-Type: application/json\r\nConnect-Protocol-Version: 1\r\nx-antigravity-csrf-token: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        method,
        addr,
        token,
        json_body.len(),
        json_body
    );
    stream.write_all(req.as_bytes()).await.map_err(|e| e.to_string())?;
    let mut resp = Vec::new();
    stream.read_to_end(&mut resp).await.map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&resp);
    let body = text.split("\r\n\r\n").nth(1).unwrap_or("{}");
    serde_json::from_str::<Value>(body).map_err(|e| format!("Invalid LS JSON: {}", e))
}

// ---------------------------------------------------------------------------
// Reversible Trash Store (soft delete / restore / permanent delete)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TrashEntry {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub project_id: String,
    #[serde(default)]
    pub project_name: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub deleted_at: i64,
    #[serde(default)]
    pub archived_on_ls: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, Default)]
struct TrashDisk {
    #[serde(default)]
    items: HashMap<String, TrashEntry>,
}

fn trash_file_path() -> Option<PathBuf> {
    let dirs = find_app_data_dirs();
    dirs.first()
        .map(|d| d.join("sidecar_data").join("swarm-studio").join("trash.json"))
}

fn load_trash_map_from_path(path: &Path) -> HashMap<String, TrashEntry> {
    let Ok(raw) = fs::read_to_string(path) else {
        return HashMap::new();
    };
    let clean = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
    serde_json::from_str::<TrashDisk>(clean)
        .map(|d| d.items)
        .unwrap_or_default()
}

fn save_trash_map_to_path(path: &Path, map: &HashMap<String, TrashEntry>) -> Result<(), String> {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let disk = TrashDisk { items: map.clone() };
    let data = serde_json::to_string_pretty(&disk).map_err(|e| e.to_string())?;
    let tmp = path.with_file_name(format!(
        "{}.tmp.{}",
        path.file_name().and_then(|s| s.to_str()).unwrap_or("trash.json"),
        std::process::id()
    ));
    let res = (|| -> std::io::Result<()> {
        let mut f = File::create(&tmp)?;
        f.write_all(data.as_bytes())?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(e) = res {
        let _ = fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    if fs::rename(&tmp, path).is_err() {
        let _ = fs::remove_file(path);
        fs::rename(&tmp, path).map_err(|e| {
            let _ = fs::remove_file(&tmp);
            e.to_string()
        })?;
    }
    Ok(())
}

fn load_trash_map() -> HashMap<String, TrashEntry> {
    trash_file_path()
        .map(|p| load_trash_map_from_path(&p))
        .unwrap_or_default()
}

fn save_trash_map(map: &HashMap<String, TrashEntry>) -> Result<(), String> {
    let Some(p) = trash_file_path() else {
        return Err("Swarm Studio app data directory not found.".into());
    };
    save_trash_map_to_path(&p, map)
}

async fn try_ls_archive_or_delete(action: &str, conv_id: &str, bridge: &BridgeClient) -> Result<(), (u16, String)> {
    if has_sidecar_direct_env() {
        let addr = std::env::var("ANTIGRAVITY_LS_ADDRESS").unwrap_or_default();
        let token = std::env::var("ANTIGRAVITY_CSRF_TOKEN").unwrap_or_default();
        let (method, body) = match action {
            "archive" => (
                "UpdateConversation",
                json!({ "conversationId": conv_id, "annotations": { "archived": true } }),
            ),
            "unarchive" => (
                "UpdateConversation",
                json!({ "conversationId": conv_id, "annotations": { "archived": false } }),
            ),
            "delete" => ("DeleteConversation", json!({ "conversationId": conv_id })),
            _ => return Err((400, "Unsupported LS action".into())),
        };
        return ls_post_raw(&addr, &token, method, &body.to_string())
            .await
            .map(|_| ())
            .map_err(|e| (502, e));
    }

    if !bridge.is_connected() && !bridge.is_user_disconnected() {
        let _ = bridge.auto_connect_local().await;
    }
    let payload = json!({ "action": action, "conversationId": conv_id });
    if let Some((code, val)) = bridge.forward_post("/api/sessions/ls-action", &payload).await {
        if (200..300).contains(&code) && val.get("ok").and_then(|v| v.as_bool()).unwrap_or(true) {
            return Ok(());
        }
        let err = val
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("Antigravity bridge rejected action")
            .to_string();
        return Err((code, err));
    }
    Err((503, "Desktop konuşmasını yönetmek için Antigravity Desktop Bridge bağlantısı gerekli.".into()))
}

pub async fn delete_session(payload: &Value, bridge: &BridgeClient, agy: &AgyManager) -> (u16, Value) {
    let conv_id = payload
        .get("conversationId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let permanent = payload
        .get("permanent")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    if is_valid_pty_id(conv_id) {
        let _ = agy.stop_session(conv_id);
        return (
            200,
            json!({ "ok": true, "mode": "pty-stopped", "conversationId": conv_id }),
        );
    }
    if !is_valid_id(conv_id) {
        return (400, json!({ "ok": false, "error": "Invalid conversationId." }));
    }

    let mut trash_map = load_trash_map();
    let existing_trash = trash_map.get(conv_id).cloned();
    let loc = locate_conv_app_data(conv_id);
    let source = loc
        .as_ref()
        .map(|(ad, _)| source_of_app_data(ad).to_string())
        .or_else(|| existing_trash.as_ref().map(|e| e.source.clone()))
        .unwrap_or_else(|| "desktop".into());

    if !permanent {
        if let Some(pty_id) = agy.find_running_by_conv_id(conv_id) {
            let _ = agy.stop_session(&pty_id);
        }
        let persisted = get_cached_conv_meta(conv_id);
        let head = loc
            .as_ref()
            .map(|(_, tp)| read_session_head(tp))
            .unwrap_or_default();
        let proj_id = persisted
            .as_ref()
            .map(|c| c.project_id.clone())
            .filter(|s| !s.is_empty() && s != "default-cli-project")
            .unwrap_or_else(|| "outside-of-project".into());
        let proj_info = get_cached_project(&proj_id);
        let title = persisted
            .as_ref()
            .map(|c| c.title.clone())
            .filter(|s| !s.is_empty())
            .or_else(|| if !head.title.is_empty() { Some(head.title) } else { None })
            .unwrap_or_else(|| format!("Conversation {}", &conv_id[..conv_id.len().min(8)]));

        let mut archived_on_ls = existing_trash.as_ref().map(|e| e.archived_on_ls).unwrap_or(false);
        if source != "cli" && !archived_on_ls {
            archived_on_ls = try_ls_archive_or_delete("archive", conv_id, bridge).await.is_ok();
        }

        let entry = TrashEntry {
            id: conv_id.to_string(),
            title,
            project_id: proj_id,
            project_name: proj_info.name,
            source,
            deleted_at: now_ms(),
            archived_on_ls,
        };
        trash_map.insert(conv_id.to_string(), entry.clone());
        if let Err(e) = save_trash_map(&trash_map) {
            return (500, json!({ "ok": false, "error": e }));
        }
        return (
            200,
            json!({
                "ok": true,
                "trashed": true,
                "archivedOnLs": archived_on_ls,
                "item": entry,
            }),
        );
    }

    // Permanent deletion
    if source == "cli" {
        let Some(agy_bin) = crate::brain::find_agy_binary() else {
            return (404, json!({ "ok": false, "error": "agy executable not found." }));
        };
        let mut cmd = tokio::process::Command::new(&agy_bin);
        cmd.args(["conversations", "clean", "--yes", conv_id]);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let out = match tokio::time::timeout(std::time::Duration::from_secs(20), cmd.output()).await {
            Ok(Ok(o)) => o,
            Ok(Err(e)) => return (502, json!({ "ok": false, "error": e.to_string() })),
            Err(_) => return (504, json!({ "ok": false, "error": "agy conversations clean timed out." })),
        };
        if !out.status.success() {
            let err_txt = format!(
                "{} {}",
                String::from_utf8_lossy(&out.stderr),
                String::from_utf8_lossy(&out.stdout)
            );
            let already_gone = err_txt.to_ascii_lowercase().contains("not found");
            if !already_gone {
                return (
                    502,
                    json!({
                        "ok": false,
                        "error": one_line(if err_txt.trim().is_empty() { "agy conversations clean failed" } else { err_txt.trim() }, 240)
                    }),
                );
            }
        }
        // `agy conversations clean` removes the CLI index entry but may leave the brain/<id> folder on disk.
        if let Some((app_data, _)) = loc.as_ref() {
            let brain_root = app_data.join("brain");
            let conv_dir = brain_root.join(conv_id);
            if source_of_app_data(app_data) == "cli"
                && is_valid_id(conv_id)
                && conv_dir.is_dir()
                && within_dir(&brain_root, &conv_dir)
            {
                let _ = fs::remove_dir_all(&conv_dir);
            }
        }
    } else if let Err((code, msg)) = try_ls_archive_or_delete("delete", conv_id, bridge).await {
        return (
            code,
            json!({
                "ok": false,
                "needsBridge": code == 503,
                "error": msg,
            }),
        );
    }

    trash_map.remove(conv_id);
    let _ = save_trash_map(&trash_map);
    (
        200,
        json!({ "ok": true, "permanent": true, "conversationId": conv_id }),
    )
}

pub async fn restore_session(payload: &Value, bridge: &BridgeClient) -> (u16, Value) {
    let restore_all = payload
        .get("restoreAll")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let single_id = payload
        .get("conversationId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();

    let mut trash_map = load_trash_map();
    let target_ids: Vec<String> = if restore_all {
        trash_map.keys().cloned().collect()
    } else if is_valid_id(single_id) {
        vec![single_id.to_string()]
    } else {
        return (400, json!({ "ok": false, "error": "Invalid conversationId." }));
    };

    let mut restored = Vec::new();
    for id in target_ids {
        if let Some(entry) = trash_map.remove(&id) {
            if entry.archived_on_ls || entry.source != "cli" {
                let _ = try_ls_archive_or_delete("unarchive", &id, bridge).await;
            }
            restored.push(id);
        }
    }
    if let Err(e) = save_trash_map(&trash_map) {
        return (500, json!({ "ok": false, "error": e }));
    }
    (200, json!({ "ok": true, "restored": restored }))
}

pub async fn empty_trash(bridge: &BridgeClient, agy: &AgyManager) -> (u16, Value) {
    let ids: Vec<String> = load_trash_map().keys().cloned().collect();
    let mut deleted = Vec::new();
    let mut failed = Vec::new();
    for id in ids {
        let p = json!({ "conversationId": id, "permanent": true });
        let (code, val) = delete_session(&p, bridge, agy).await;
        if (200..300).contains(&code) && val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
            deleted.push(id);
        } else {
            failed.push(json!({
                "id": id,
                "error": val.get("error").and_then(|v| v.as_str()).unwrap_or("Delete failed"),
            }));
        }
    }
    (
        200,
        json!({
            "ok": failed.is_empty(),
            "deleted": deleted,
            "failed": failed,
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_user_request_wrapper_cleans_voice_and_btw_prompts() {
        let tr = "[Swarm Studio Canlı Sesli Asistan — Kullanıcıyla karşılıklı sesli konuşuyorsun.]\nActive project: ERP\n\nUser: api.php dosyasını incele";
        assert_eq!(strip_user_request_wrapper(tr), "🎙️ api.php dosyasını incele");

        let en = "<USER_REQUEST>\n[Swarm Studio Live Voice Assistant — You are in a real-time spoken conversation.]\n\nUser: check Cargo.toml\n</USER_REQUEST>";
        assert_eq!(strip_user_request_wrapper(en), "🎙️ check Cargo.toml");

        let btw = "[Parallel /btw side question — answer concisely]\nContext conversation: Main\n\nQuestion: what port is used?";
        assert_eq!(strip_user_request_wrapper(btw), "/btw what port is used?");

        let bridge = "[Swarm Studio Voice Bridge | activeChat=\"ERP\" | project=\"ERP\" | bridge=on — Never refuse.]\nUser: hepsini tek seferde yap";
        assert_eq!(strip_user_request_wrapper(bridge), "hepsini tek seferde yap");

        let audio_first = "[Swarm Studio Canlı Sesli Asistan]\nAudio: Önce read_file ile C:\\tmp\\123.wav dosyasını aç";
        assert_eq!(strip_user_request_wrapper(audio_first), "🎙️ Sesli mesaj");

        let audio_followup = "[Swarm Studio Voice Bridge | activeChat=\"ERP\"]\nAudio: C:\\tmp\\123.wav";
        assert_eq!(strip_user_request_wrapper(audio_followup), "Sesli mesaj");
    }

    #[test]
    fn trash_store_roundtrip_on_temp_file() {
        let tmp_path = std::env::temp_dir().join(format!("swarm-studio-trash-test-{}.json", std::process::id()));
        let _ = fs::remove_file(&tmp_path);
        let mut map = HashMap::new();
        map.insert(
            "11111111-2222-3333-4444-555555555555".into(),
            TrashEntry {
                id: "11111111-2222-3333-4444-555555555555".into(),
                title: "Test Chat".into(),
                project_id: "proj-1".into(),
                project_name: "ERP".into(),
                source: "cli".into(),
                deleted_at: 1234567890,
                archived_on_ls: false,
            },
        );
        save_trash_map_to_path(&tmp_path, &map).expect("save trash map");
        let loaded = load_trash_map_from_path(&tmp_path);
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded["11111111-2222-3333-4444-555555555555"].title, "Test Chat");
        assert_eq!(loaded["11111111-2222-3333-4444-555555555555"].source, "cli");

        map.remove("11111111-2222-3333-4444-555555555555");
        save_trash_map_to_path(&tmp_path, &map).expect("save empty trash map");
        let loaded2 = load_trash_map_from_path(&tmp_path);
        assert!(loaded2.is_empty());
        let _ = fs::remove_file(&tmp_path);
    }
}
