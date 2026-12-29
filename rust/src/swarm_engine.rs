use crate::brain::{
    brain_path, find_app_data_dirs, humanize_model, is_valid_id, now_ms, ok_brain_file, one_line,
    parse_rfc3339_ms, safe_readdir, stat_of, summarize_transcript, swarm_dir, TranscriptSummary,
};
use regex::Regex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const STUCK_MS: i64 = 10 * 60 * 1000;
const STEP_ERROR_SETTLE_MS: i64 = 60 * 1000;
const BOARD_RAW_MAX_BYTES: u64 = 180 * 1024;
const SPAN_MERGE_GAP_MS: i64 = 3 * 60 * 1000;
const DEFAULT_SPAN_MIN_MS: i64 = 60 * 1000;
const MAX_POSTED_FRAMES: usize = 24;

#[derive(Debug, Clone)]
pub struct BoardMsg {
    pub seq: i64,
    pub agent: String,
    pub text: String,
    pub time: String,
    pub ts: Option<i64>,
    pub channel: String,
    pub kind: String,
    pub control: bool,
}

fn read_json_file(app_data: &Path, path: &Path) -> Option<Value> {
    if !ok_brain_file(app_data, path) {
        return None;
    }
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str::<Value>(&text).ok()
}

fn read_board_msgs(app_data: &Path, path: &Path) -> (Vec<BoardMsg>, String, i64) {
    if !ok_brain_file(app_data, path) {
        return (Vec::new(), String::new(), 0);
    }
    let st = stat_of(path);
    if st.size <= 0 {
        return (Vec::new(), st.sig, st.mtime);
    }
    let Ok(raw) = fs::read_to_string(path) else {
        return (Vec::new(), st.sig, st.mtime);
    };
    let mut msgs = Vec::new();
    for line in raw.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        let Ok(m) = serde_json::from_str::<Value>(t) else {
            continue;
        };
        let Some(obj) = m.as_object() else {
            continue;
        };
        let seq = obj
            .get("seq")
            .and_then(|v| v.as_i64())
            .unwrap_or((msgs.len() + 1) as i64);
        let agent = obj
            .get("agent")
            .or_else(|| obj.get("from"))
            .and_then(|v| v.as_str())
            .unwrap_or("unknown")
            .to_string();
        let text = obj
            .get("text")
            .or_else(|| obj.get("body"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let time = obj
            .get("time")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let ts = obj
            .get("ts")
            .and_then(|v| v.as_i64())
            .or_else(|| {
                let p = parse_rfc3339_ms(&time);
                if p > 0 { Some(p) } else { None }
            });
        let channel = obj
            .get("channel")
            .and_then(|v| v.as_str())
            .unwrap_or("main")
            .to_string();
        let control = obj
            .get("control")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
            || obj.get("kind").and_then(|v| v.as_str()) == Some("control");
        let kind = if control {
            "control".into()
        } else {
            obj.get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or("post")
                .to_string()
        };
        msgs.push(BoardMsg {
            seq,
            agent,
            text,
            time,
            ts,
            channel,
            kind,
            control,
        });
    }
    (msgs, st.sig, st.mtime)
}

pub fn get_swarm_registry_sets() -> (HashSet<String>, HashSet<String>) {
    let mut swarm_ids = HashSet::new();
    let mut worker_ids = HashSet::new();
    for app_data in find_app_data_dirs() {
        let brain_root = app_data.join("brain");
        for entry in safe_readdir(&brain_root) {
            if entry.starts_with('.') || !is_valid_id(&entry) {
                continue;
            }
            let Some(dir) = swarm_dir(&app_data, &entry) else {
                continue;
            };
            let mp = dir.join("members.json");
            if !ok_brain_file(&app_data, &mp) {
                continue;
            }
            swarm_ids.insert(entry.clone());
            if let Some(roster) = read_json_file(&app_data, &mp) {
                if let Some(members) = roster.get("members").and_then(|v| v.as_object()) {
                    for m in members.values() {
                        if let Some(cid) = m.get("conversation_id").and_then(|v| v.as_str()) {
                            if is_valid_id(cid) && cid != entry {
                                worker_ids.insert(cid.to_string());
                            }
                        }
                    }
                }
            }
        }
    }
    (swarm_ids, worker_ids)
}

fn locate_swarm(swarm_id: &str) -> Option<(PathBuf, String)> {
    if !is_valid_id(swarm_id) {
        return None;
    }
    for app_data in find_app_data_dirs() {
        if let Some(dir) = swarm_dir(&app_data, swarm_id) {
            if ok_brain_file(&app_data, &dir.join("members.json")) {
                return Some((app_data, swarm_id.to_string()));
            }
        }
    }
    None
}

fn is_role_worker(name: &str, m: &Value) -> bool {
    let role = m.get("role").and_then(|v| v.as_str()).unwrap_or("");
    if role == "narrator" || role == "monitor" {
        return true;
    }
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^(?:narrator|monitor)(?:-\d+)?$").unwrap())
        .is_match(name)
}

fn role_of(name: &str, m: &Value) -> String {
    if name == "coordinator" {
        return "coordinator".into();
    }
    if let Some(r) = m.get("role").and_then(|v| v.as_str()) {
        if !r.is_empty() {
            return r.to_string();
        }
    }
    "worker".into()
}

fn member_status_of(m: &Value, tr: &TranscriptSummary) -> &'static str {
    if m.get("killed").and_then(|v| v.as_bool()).unwrap_or(false) {
        return "killed";
    }
    if tr.key != "none" {
        return if tr.idle { "waiting" } else { "working" };
    }
    if m.get("wake_mode").and_then(|v| v.as_str()) == Some("working") {
        "working"
    } else {
        "waiting"
    }
}

fn named_token(lower_text: &str, lower_name: &str) -> bool {
    let needle = format!("@{}", lower_name);
    let mut start = 0;
    while let Some(pos) = lower_text[start..].find(&needle) {
        let abs = start + pos;
        let after = abs + needle.len();
        let next_ok = match lower_text[after..].chars().next() {
            None => true,
            Some(c) => !(c.is_alphanumeric() || c == '_' || c == '-'),
        };
        if next_ok {
            return true;
        }
        start = after;
    }
    false
}

fn mentions_of(text: &str, names: &[String]) -> (Vec<String>, bool) {
    let lower = text.to_lowercase();
    let mut mentions = Vec::new();
    for n in names {
        let ln = n.to_lowercase();
        let hit = named_token(&lower, &ln) || {
            static SUF_RE: OnceLock<Regex> = OnceLock::new();
            SUF_RE
                .get_or_init(|| Regex::new(r"^(.+)-\d+$").unwrap())
                .captures(&ln)
                .and_then(|c| c.get(1))
                .map(|m| named_token(&lower, m.as_str()))
                .unwrap_or(false)
        };
        if hit {
            mentions.push(n.clone());
        }
    }
    let all = named_token(&lower, "all");
    (mentions, all)
}

fn extract_seq_refs(text: &str, self_seq: i64, max_seq: i64) -> Vec<i64> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"#(\d{1,6})\b").unwrap());
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for cap in re.captures_iter(text) {
        if let Ok(n) = cap[1].parse::<i64>() {
            if n > 0 && n != self_seq && n <= max_seq && seen.insert(n) {
                out.push(n);
                if out.len() >= 12 {
                    break;
                }
            }
        }
    }
    out
}

fn failure_of(status: &str, tr: &TranscriptSummary, now: i64) -> Option<Value> {
    if status == "killed" || tr.key == "none" {
        return None;
    }
    static QUOTA_RE: OnceLock<Regex> = OnceLock::new();
    let qre = QUOTA_RE.get_or_init(|| {
        Regex::new(r"(?i)RESOURCE_EXHAUSTED|quota|\b429\b|exhausted your capacity|rate.?limit").unwrap()
    });
    if let Some(last) = &tr.last {
        if last.step_type == "ERROR_MESSAGE" {
            let kind = if qre.is_match(&last.error) { "quota" } else { "error" };
            let detail = if last.error.is_empty() {
                "Model returned an error"
            } else {
                &last.error
            };
            return Some(json!({ "kind": kind, "detail": detail, "since": tr.mtime }));
        }
        if last.status == "ERROR" && tr.mtime > 0 && now - tr.mtime >= STEP_ERROR_SETTLE_MS {
            let kind = if qre.is_match(&last.error) { "quota" } else { "error" };
            let detail = if last.error.is_empty() {
                "Last tool step failed"
            } else {
                &last.error
            };
            return Some(json!({ "kind": kind, "detail": detail, "since": tr.mtime }));
        }
    }
    if status == "working" && tr.mtime > 0 && now - tr.mtime > STUCK_MS {
        return Some(json!({ "kind": "stuck", "detail": "No transcript updates in >10m", "since": tr.mtime }));
    }
    None
}

fn done_tag_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)\[\s*done\s*\]").unwrap())
}

fn done_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\[\s*done\s*\]|\b(?:100%\s+PASS|ALL\s+PASS|verified\s+complete|ready\s+to\s+ship|completed\s+successfully)\b").unwrap()
    })
}

fn blocked_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\[\s*blocked\s*\]|\b(?:BLOCKED|FATAL)\s*:|\bfailed\s+twice\b|\bcannot\s+proceed\b").unwrap()
    })
}

pub fn list_all_swarms(current_conv_id: &str) -> Value {
    let mut swarms = Vec::new();
    let mut seen = HashSet::new();
    let mut current_swarm_id: Option<String> = None;

    for app_data in find_app_data_dirs() {
        let brain_root = app_data.join("brain");
        for entry in safe_readdir(&brain_root) {
            if entry.starts_with('.') || !is_valid_id(&entry) || !seen.insert(entry.clone()) {
                continue;
            }
            let Some(dir) = swarm_dir(&app_data, &entry) else {
                continue;
            };
            let mp = dir.join("members.json");
            let Some(roster) = read_json_file(&app_data, &mp) else {
                continue;
            };
            let plan = read_json_file(&app_data, &dir.join("plan.json"));
            let (msgs, _, board_mtime) = read_board_msgs(&app_data, &dir.join("board.jsonl"));
            let members_obj = roster.get("members").and_then(|v| v.as_object());
            let mut total = 0;
            let mut active = 0;
            let mut waiting = 0;
            let mut killed = 0;
            if let Some(map) = members_obj {
                for (nm, m) in map {
                    total += 1;
                    let is_killed = m.get("killed").and_then(|v| v.as_bool()).unwrap_or(false);
                    if is_killed {
                        killed += 1;
                    } else {
                        let cid = m.get("conversation_id").and_then(|v| v.as_str()).unwrap_or("");
                        if cid == current_conv_id && !current_conv_id.is_empty() {
                            current_swarm_id = Some(entry.clone());
                        }
                        let tr = summarize_transcript(&app_data, cid, false);
                        if member_status_of(m, &tr) == "working" {
                            active += 1;
                        } else {
                            waiting += 1;
                        }
                    }
                    let _ = nm;
                }
            }
            if entry == current_conv_id && !current_conv_id.is_empty() {
                current_swarm_id = Some(entry.clone());
            }
            let archived = total > 0 && killed == total;
            let title = roster
                .get("title")
                .and_then(|v| v.as_str())
                .or_else(|| plan.as_ref().and_then(|p| p.get("title")).and_then(|v| v.as_str()))
                .unwrap_or(&entry[..entry.len().min(8)])
                .to_string();
            let goal_title = plan
                .as_ref()
                .and_then(|p| p.get("goal"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let m_st = stat_of(&mp);
            let updated_at = m_st.mtime.max(board_mtime);

            swarms.push((
                archived,
                updated_at,
                json!({
                    "id": entry,
                    "title": title,
                    "goalTitle": goal_title,
                    "archived": archived,
                    "isCurrent": current_swarm_id.as_deref() == Some(entry.as_str()),
                    "totalMessages": msgs.len(),
                    "head": msgs.last().map(|m| m.seq).unwrap_or(0),
                    "updatedAt": updated_at,
                    "memberCounts": {
                        "total": total,
                        "active": active,
                        "waiting": waiting,
                        "killed": killed,
                    }
                }),
            ));
        }
    }

    swarms.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.cmp(&a.1)));
    let out: Vec<Value> = swarms.into_iter().map(|x| x.2).collect();
    json!({
        "currentSwarmId": current_swarm_id,
        "swarms": out,
    })
}

fn build_hierarchy(members: &[Value]) -> Value {
    if members.is_empty() {
        return json!([]);
    }
    let by_name: HashMap<String, &Value> = members
        .iter()
        .filter_map(|m| m.get("name").and_then(|v| v.as_str()).map(|n| (n.to_string(), m)))
        .collect();
    let root_name = members
        .iter()
        .find(|m| m.get("role").and_then(|v| v.as_str()) == Some("coordinator"))
        .or_else(|| members.first())
        .and_then(|m| m.get("name").and_then(|v| v.as_str()))
        .unwrap_or("")
        .to_string();

    let mut children_map: HashMap<String, Vec<String>> = HashMap::new();
    let mut has_parent: HashSet<String> = HashSet::new();

    for m in members {
        let nm = m.get("name").and_then(|v| v.as_str()).unwrap_or("");
        if nm.is_empty() || nm == root_name {
            continue;
        }
        let added_by = m.get("added_by").and_then(|v| v.as_str()).unwrap_or("");
        let parent_cand = if !added_by.is_empty() && added_by != nm && by_name.contains_key(added_by) {
            added_by
        } else {
            root_name.as_str()
        };
        if parent_cand.is_empty() || parent_cand == nm {
            continue;
        }
        // Guard against cycles
        let mut cursor = Some(parent_cand);
        let mut seen = HashSet::new();
        seen.insert(nm);
        let mut cycle = false;
        while let Some(cur) = cursor {
            if !seen.insert(cur) {
                cycle = true;
                break;
            }
            cursor = by_name
                .get(cur)
                .and_then(|pm| pm.get("added_by").and_then(|v| v.as_str()))
                .filter(|ab| !ab.is_empty() && by_name.contains_key(*ab));
        }
        let target_parent = if cycle { root_name.as_str() } else { parent_cand };
        if !target_parent.is_empty() && target_parent != nm && by_name.contains_key(target_parent) {
            children_map.entry(target_parent.to_string()).or_default().push(nm.to_string());
            has_parent.insert(nm.to_string());
        }
    }

    let order_rank = |name: &str| -> u8 {
        let Some(m) = by_name.get(name) else { return 9 };
        if m.get("role").and_then(|v| v.as_str()) == Some("coordinator") {
            return 0;
        }
        match m.get("status").and_then(|v| v.as_str()).unwrap_or("") {
            "working" => 1,
            "waiting" => 2,
            _ => 3,
        }
    };

    fn build_node(
        name: &str,
        children_map: &HashMap<String, Vec<String>>,
        order_rank: &dyn Fn(&str) -> u8,
    ) -> Value {
        let mut kids = children_map.get(name).cloned().unwrap_or_default();
        kids.sort_by(|a, b| order_rank(a).cmp(&order_rank(b)).then_with(|| a.cmp(b)));
        let child_vals: Vec<Value> = kids
            .iter()
            .map(|k| build_node(k, children_map, order_rank))
            .collect();
        json!({ "name": name, "children": child_vals })
    }

    let mut root_names: Vec<String> = members
        .iter()
        .filter_map(|m| m.get("name").and_then(|v| v.as_str()))
        .filter(|nm| !has_parent.contains(*nm))
        .map(|s| s.to_string())
        .collect();
    root_names.sort_by(|a, b| order_rank(a).cmp(&order_rank(b)).then_with(|| a.cmp(b)));
    let roots: Vec<Value> = root_names
        .iter()
        .map(|nm| build_node(nm, &children_map, &order_rank))
        .collect();
    json!(roots)
}

fn build_plan_threads(
    plan: Option<&Value>,
    fallback_title: &str,
    members: &[Value],
    done_agents: &HashSet<String>,
    posted_agents: &HashSet<String>,
    archived: bool,
) -> Value {
    let title = plan
        .and_then(|p| p.get("title"))
        .and_then(|v| v.as_str())
        .unwrap_or(fallback_title);
    let goal = plan.and_then(|p| p.get("goal")).and_then(|v| v.as_str()).unwrap_or("");
    let tasks = plan.and_then(|p| p.get("tasks")).cloned().unwrap_or_else(|| json!({}));

    let member_map: HashMap<&str, &Value> = members
        .iter()
        .filter_map(|m| m.get("name").and_then(|v| v.as_str()).map(|n| (n, m)))
        .collect();

    let mut threads = Vec::new();
    if let Some(raw_threads) = plan.and_then(|p| p.get("threads")).and_then(|v| v.as_array()) {
        for t in raw_threads {
            let task_names: Vec<String> = t
                .get("tasks")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            let mut done = 0;
            let mut active = 0;
            for n in &task_names {
                if done_agents.contains(n) || (archived && posted_agents.contains(n)) {
                    done += 1;
                } else if member_map
                    .get(n.as_str())
                    .and_then(|m| m.get("status"))
                    .and_then(|s| s.as_str())
                    == Some("working")
                {
                    active += 1;
                }
            }
            let total = task_names.len();
            let pct = if total > 0 { ((done as f64 / total as f64) * 100.0).round() as i64 } else { 0 };
            let status = if total > 0 && done == total {
                "done"
            } else if active > 0 {
                "active"
            } else {
                "waiting"
            };
            threads.push(json!({
                "id": t.get("id").or_else(|| t.get("title")).and_then(|v| v.as_str()).unwrap_or(""),
                "title": t.get("title").or_else(|| t.get("id")).and_then(|v| v.as_str()).unwrap_or("Thread"),
                "goal": t.get("goal").and_then(|v| v.as_str()).unwrap_or(""),
                "tasks": task_names,
                "done": done,
                "total": total,
                "pct": pct,
                "status": status,
            }));
        }
    }
    json!({
        "title": title,
        "goal": goal,
        "tasks": tasks,
        "threads": threads,
    })
}

fn build_timeline(members: &[Value], msgs: &[Value]) -> Value {
    let mut min_ts: i64 = i64::MAX;
    let mut max_ts: i64 = 0;
    let mut by_agent: HashMap<String, Vec<&Value>> = HashMap::new();
    for m in msgs {
        let ts = m.get("ts").and_then(|v| v.as_i64()).unwrap_or(0);
        if ts > 0 {
            min_ts = min_ts.min(ts);
            max_ts = max_ts.max(ts);
        }
        if let Some(ag) = m.get("agent").and_then(|v| v.as_str()) {
            by_agent.entry(ag.to_string()).or_default().push(m);
        }
    }
    if min_ts == i64::MAX {
        let n = now_ms();
        min_ts = n - 60_000;
        max_ts = n;
    } else if max_ts <= min_ts {
        max_ts = min_ts + 60_000;
    }

    let bucket_count = 36usize;
    let span = (max_ts - min_ts).max(1);
    let mut buckets = vec![0i64; bucket_count];
    for m in msgs {
        let ts = m.get("ts").and_then(|v| v.as_i64()).unwrap_or(0);
        if ts >= min_ts {
            let idx = (((ts - min_ts) as f64 / span as f64) * (bucket_count - 1) as f64).round() as usize;
            buckets[idx.min(bucket_count - 1)] += 1;
        }
    }

    let mut lanes = Vec::new();
    for mem in members {
        let nm = mem.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let agent_msgs = by_agent.get(nm).map(|v| v.as_slice()).unwrap_or(&[]);
        let mut spans: Vec<Value> = Vec::new();
        let mut cur_start: Option<i64> = None;
        let mut cur_end: i64 = 0;
        let mut posts = Vec::new();
        for msg in agent_msgs {
            let ts = msg.get("ts").and_then(|v| v.as_i64()).unwrap_or(0);
            if ts > 0 {
                match cur_start {
                    Some(_cs) if ts - cur_end <= SPAN_MERGE_GAP_MS => {
                        cur_end = ts.max(cur_end);
                    }
                    Some(cs) => {
                        let e = cur_end.max(cs + DEFAULT_SPAN_MIN_MS);
                        spans.push(json!({ "start": cs, "end": e, "status": "active" }));
                        cur_start = Some(ts);
                        cur_end = ts;
                    }
                    None => {
                        cur_start = Some(ts);
                        cur_end = ts;
                    }
                }
            }
            posts.push(json!({
                "seq": msg.get("seq").cloned().unwrap_or(json!(0)),
                "ts": msg.get("ts").cloned().unwrap_or(Value::Null),
                "time": msg.get("time").cloned().unwrap_or(json!("")),
                "isDone": msg.get("isDone").cloned().unwrap_or(json!(false)),
                "isBlocked": msg.get("isBlocked").cloned().unwrap_or(json!(false)),
                "mentions": msg.get("mentions").cloned().unwrap_or(json!([])),
                "channel": msg.get("channel").cloned().unwrap_or(json!("main")),
                "preview": one_line(msg.get("text").and_then(|v| v.as_str()).unwrap_or(""), 96),
            }));
        }
        if let Some(cs) = cur_start {
            spans.push(json!({ "start": cs, "end": cur_end.max(cs + DEFAULT_SPAN_MIN_MS), "status": "active" }));
        }
        lanes.push(json!({
            "name": nm,
            "role": mem.get("role").cloned().unwrap_or(json!("worker")),
            "status": mem.get("status").cloned().unwrap_or(json!("waiting")),
            "modelLabel": mem.get("modelLabel").cloned().unwrap_or(json!("")),
            "spans": spans,
            "posts": posts,
        }));
    }
    json!({
        "minTs": min_ts,
        "maxTs": max_ts,
        "activityBuckets": buckets,
        "lanes": lanes,
    })
}

fn extract_frames(roster: &Value, msgs: &[BoardMsg]) -> Vec<Value> {
    static SHOT_RE: OnceLock<Regex> = OnceLock::new();
    let re = SHOT_RE.get_or_init(|| {
        Regex::new(r"(?im)^\s*(?:[-*]\s*)?screenshot:\s*`?([A-Za-z]:[\\/][^\s`|]+\.(?:png|jpe?g|webp)|/[^\s`|]+\.(?:png|jpe?g|webp))`?\s*(?:\|\s*(.+?))?\s*$").unwrap()
    });
    let mut list: Vec<Value> = Vec::new();
    let mut seen = HashSet::new();
    for m in msgs {
        let who = roster.get("members").and_then(|x| x.get(&m.agent));
        if let Some(w) = who {
            if w.get("role").and_then(|r| r.as_str()) == Some("coordinator") || is_role_worker(&m.agent, w) {
                continue;
            }
        } else {
            continue;
        }
        for cap in re.captures_iter(&m.text) {
            let p = cap[1].to_string();
            let caption = cap.get(2).map(|x| one_line(x.as_str(), 80)).unwrap_or_default();
            if seen.contains(&p) {
                list.retain(|item| item.get("path").and_then(|v| v.as_str()) != Some(&p));
            }
            seen.insert(p.clone());
            list.push(json!({ "path": p, "seq": m.seq, "caption": caption, "agent": m.agent }));
        }
    }
    if list.len() > MAX_POSTED_FRAMES {
        list.drain(0..list.len() - MAX_POSTED_FRAMES);
    }
    list
}

pub fn get_swarm_snapshot(swarm_id: &str, viewer_conv_id: &str, tail: usize, client_etag: &str) -> Option<Value> {
    let (app_data, id) = locate_swarm(swarm_id)?;
    let dir = swarm_dir(&app_data, &id)?;
    let now = now_ms();

    let mp = dir.join("members.json");
    let pp = dir.join("plan.json");
    let roster = read_json_file(&app_data, &mp)?;
    let plan = read_json_file(&app_data, &pp);
    let anchor = read_json_file(&app_data, &dir.join("swarm.json"));
    let (msgs, board_sig, board_mtime) = read_board_msgs(&app_data, &dir.join("board.jsonl"));
    let m_st = stat_of(&mp);
    let p_st = stat_of(&pp);

    let members_obj = roster.get("members").and_then(|v| v.as_object())?;
    let mut viewer_member: Option<String> = None;
    let mut transcript_map: HashMap<String, TranscriptSummary> = HashMap::new();
    let mut tr_keys = Vec::new();
    for (name, m) in members_obj {
        let cid = m.get("conversation_id").and_then(|v| v.as_str()).unwrap_or("");
        if !viewer_conv_id.is_empty() && cid == viewer_conv_id {
            viewer_member = Some(name.clone());
        }
        let killed = m.get("killed").and_then(|v| v.as_bool()).unwrap_or(false);
        let tr = summarize_transcript(&app_data, cid, killed);
        tr_keys.push(format!("{}:{}", name, tr.key));
        transcript_map.insert(name.clone(), tr);
    }
    tr_keys.sort();

    let mut hasher = Sha256::new();
    hasher.update(format!(
        "{}|{}|{}|{}|{}|{}",
        id,
        viewer_member.as_deref().unwrap_or(""),
        m_st.sig,
        p_st.sig,
        board_sig,
        tr_keys.join(",")
    ));
    let etag = format!("{:x}", hasher.finalize())[..28].to_string();

    if !client_etag.is_empty() && client_etag == etag {
        return Some(json!({
            "unchanged": true,
            "etag": etag,
            "swarmId": id,
            "viewerMember": viewer_member,
        }));
    }

    let member_names: Vec<String> = members_obj.keys().cloned().collect();
    let max_seq = msgs.last().map(|m| m.seq).unwrap_or(0);

    let mut posts_by_agent: HashMap<String, usize> = HashMap::new();
    let mut last_post_by_agent: HashMap<String, &BoardMsg> = HashMap::new();
    let mut posted_agents: HashSet<String> = HashSet::new();
    let mut channel_counts: HashMap<String, usize> = HashMap::new();
    let mut edge_map: HashMap<(String, String), (usize, usize, usize, i64)> = HashMap::new();
    let mut enriched = Vec::with_capacity(msgs.len());

    let dr = done_re();
    let br = blocked_re();
    for m in &msgs {
        let (mentions, all) = mentions_of(&m.text, &member_names);
        let seq_refs = extract_seq_refs(&m.text, m.seq, max_seq);
        let is_done = dr.is_match(&m.text);
        let is_blocked = br.is_match(&m.text) && !is_done;

        enriched.push(json!({
            "seq": m.seq,
            "agent": m.agent,
            "text": m.text,
            "time": m.time,
            "ts": m.ts,
            "channel": m.channel,
            "kind": m.kind,
            "control": m.control,
            "mentions": mentions,
            "all": all,
            "seqRefs": seq_refs,
            "isDone": is_done,
            "isBlocked": is_blocked,
        }));

        *posts_by_agent.entry(m.agent.clone()).or_insert(0) += 1;
        last_post_by_agent.insert(m.agent.clone(), m);
        posted_agents.insert(m.agent.clone());
        *channel_counts.entry(m.channel.clone()).or_insert(0) += 1;

        if m.kind != "control" {
            let mut direct_set = HashSet::new();
            for to in &mentions {
                if to != &m.agent {
                    direct_set.insert(to.clone());
                    let e = edge_map.entry((m.agent.clone(), to.clone())).or_insert((0, 0, 0, 0));
                    e.0 += 1;
                    e.1 += 1;
                    e.3 = m.seq;
                }
            }
            if all {
                for to in &member_names {
                    if to != &m.agent && !direct_set.contains(to) {
                        let e = edge_map.entry((m.agent.clone(), to.clone())).or_insert((0, 0, 0, 0));
                        e.0 += 1;
                        e.2 += 1;
                        e.3 = m.seq;
                    }
                }
            }
        }
    }

    let dtr = done_tag_re();
    let mut done_agents = HashSet::new();
    for (ag, lp) in &last_post_by_agent {
        if dtr.is_match(&lp.text) {
            done_agents.insert(ag.clone());
        }
    }

    let mut member_thread: HashMap<String, String> = HashMap::new();
    if let Some(threads) = plan.as_ref().and_then(|p| p.get("threads")).and_then(|v| v.as_array()) {
        for t in threads {
            let tid = t.get("id").or_else(|| t.get("title")).and_then(|v| v.as_str()).unwrap_or("");
            if let Some(tasks) = t.get("tasks").and_then(|v| v.as_array()) {
                for n in tasks {
                    if let Some(ns) = n.as_str() {
                        member_thread.insert(ns.to_string(), tid.to_string());
                    }
                }
            }
        }
    }

    let mut total_steps = 0usize;
    let mut active_count = 0usize;
    let mut waiting_count = 0usize;
    let mut killed_count = 0usize;
    let mut total_killed_all = 0usize;
    let mut worker_total = 0usize;
    let mut attention = Vec::new();
    let mut members = Vec::with_capacity(members_obj.len());

    for (name, m) in members_obj {
        let tr = transcript_map.get(name).cloned().unwrap_or_default();
        let role = role_of(name, m);
        let status = member_status_of(m, &tr);
        let last_read = m.get("last_read_seq").and_then(|v| v.as_i64()).unwrap_or(max_seq);
        let killed_b = m.get("killed").and_then(|v| v.as_bool()).unwrap_or(false);
        let unread = if killed_b { 0 } else { (max_seq - last_read).max(0) };
        let lp = last_post_by_agent.get(name);
        let failure = failure_of(status, &tr, now);
        let model = m
            .get("model")
            .or_else(|| m.get("applied_model"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        total_steps += tr.steps;
        if status == "killed" {
            total_killed_all += 1;
        }
        let is_task_worker = role == "worker" && !is_role_worker(name, m);
        if is_task_worker {
            worker_total += 1;
            match status {
                "working" => active_count += 1,
                "killed" => killed_count += 1,
                _ => waiting_count += 1,
            }
        }
        if let Some(ref f) = failure {
            attention.push(json!({
                "id": format!("{}-{}", name, f.get("kind").and_then(|v| v.as_str()).unwrap_or("err")),
                "kind": f.get("kind").cloned().unwrap_or(json!("error")),
                "member": name,
                "conversation_id": m.get("conversation_id").cloned().unwrap_or(json!("")),
                "detail": f.get("detail").cloned().unwrap_or(json!("")),
                "since": f.get("since").cloned().unwrap_or(json!(0)),
            }));
        }
        members.push(json!({
            "name": name,
            "conversation_id": m.get("conversation_id").and_then(|v| v.as_str()).unwrap_or(""),
            "role": role,
            "added_by": m.get("added_by").and_then(|v| v.as_str()).unwrap_or(""),
            "model": model,
            "modelLabel": humanize_model(model),
            "workspace_mode": m.get("workspace_mode").and_then(|v| v.as_str()).unwrap_or("inherit"),
            "status": status,
            "wake_mode": m.get("wake_mode").and_then(|v| v.as_str()).unwrap_or(""),
            "steps": tr.steps,
            "posts": posts_by_agent.get(name).copied().unwrap_or(0),
            "unread": unread,
            "lastReadSeq": last_read,
            "lastPostSeq": lp.map(|x| x.seq).unwrap_or(0),
            "lastPostTime": lp.map(|x| x.time.as_str()).unwrap_or(""),
            "lastPostTs": lp.and_then(|x| x.ts),
            "activity": if status == "working" { &tr.activity } else { "" },
            "activityKind": if status == "working" { &tr.activity_kind } else { "" },
            "failure": failure,
            "isDone": done_agents.contains(name),
            "task": plan.as_ref().and_then(|p| p.get("tasks")).and_then(|t| t.get(name)).and_then(|v| v.as_str()).unwrap_or(""),
            "threadId": member_thread.get(name).map(|s| s.as_str()).unwrap_or(""),
            "transcriptMtime": tr.mtime,
            "isYou": viewer_member.as_deref() == Some(name.as_str()),
        }));
    }

    members.sort_by(|a, b| {
        let ar = a.get("role").and_then(|v| v.as_str()).unwrap_or("");
        let br = b.get("role").and_then(|v| v.as_str()).unwrap_or("");
        if ar == "coordinator" && br != "coordinator" {
            return std::cmp::Ordering::Less;
        }
        if br == "coordinator" && ar != "coordinator" {
            return std::cmp::Ordering::Greater;
        }
        let rank = |s: &str| match s {
            "working" => 0,
            "waiting" => 1,
            _ => 2,
        };
        let sr = rank(a.get("status").and_then(|v| v.as_str()).unwrap_or(""))
            .cmp(&rank(b.get("status").and_then(|v| v.as_str()).unwrap_or("")));
        if sr != std::cmp::Ordering::Equal {
            sr
        } else {
            a.get("name").and_then(|v| v.as_str()).unwrap_or("")
                .cmp(b.get("name").and_then(|v| v.as_str()).unwrap_or(""))
        }
    });

    let archived = !members.is_empty() && total_killed_all == members.len();
    let hierarchy = build_hierarchy(&members);
    let title = roster
        .get("title")
        .and_then(|v| v.as_str())
        .or_else(|| plan.as_ref().and_then(|p| p.get("title")).and_then(|v| v.as_str()))
        .unwrap_or(&id[..id.len().min(8)])
        .to_string();
    let plan_data = build_plan_threads(plan.as_ref(), &title, &members, &done_agents, &posted_agents, archived);
    let timeline = build_timeline(&members, &enriched);
    let frames = extract_frames(&roster, &msgs);

    let mut edges: Vec<Value> = edge_map
        .into_iter()
        .map(|((from, to), (count, direct, via_all, last_seq))| {
            json!({
                "from": from,
                "to": to,
                "count": count,
                "direct": direct,
                "viaAll": via_all,
                "lastSeq": last_seq,
            })
        })
        .collect();
    edges.sort_by(|a, b| {
        b.get("count").and_then(|v| v.as_u64()).unwrap_or(0)
            .cmp(&a.get("count").and_then(|v| v.as_u64()).unwrap_or(0))
    });

    let mut channels: Vec<Value> = channel_counts
        .into_iter()
        .map(|(name, count)| json!({ "name": name, "count": count }))
        .collect();
    channels.sort_by(|a, b| {
        let an = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let bn = b.get("name").and_then(|v| v.as_str()).unwrap_or("");
        if an == "main" {
            std::cmp::Ordering::Less
        } else if bn == "main" {
            std::cmp::Ordering::Greater
        } else {
            b.get("count").and_then(|v| v.as_u64()).unwrap_or(0)
                .cmp(&a.get("count").and_then(|v| v.as_u64()).unwrap_or(0))
        }
    });

    let safe_tail = tail.clamp(50, 1000);
    let messages_offset = enriched.len().saturating_sub(safe_tail);
    let messages = if messages_offset > 0 {
        enriched[messages_offset..].to_vec()
    } else {
        enriched.clone()
    };

    let created_at = anchor
        .as_ref()
        .and_then(|a| a.get("created_at"))
        .and_then(|v| v.as_str())
        .map(parse_rfc3339_ms)
        .filter(|&x| x > 0)
        .unwrap_or_else(|| enriched.first().and_then(|m| m.get("ts")).and_then(|v| v.as_i64()).unwrap_or(0));

    let stuck_cnt = attention.iter().filter(|a| a.get("kind").and_then(|v| v.as_str()) == Some("stuck")).count();
    let err_cnt = attention.len().saturating_sub(stuck_cnt);

    Some(json!({
        "unchanged": false,
        "etag": etag,
        "swarmId": id,
        "title": title,
        "viewerMember": viewer_member,
        "archived": archived,
        "createdAt": created_at,
        "updatedAt": m_st.mtime.max(p_st.mtime).max(board_mtime),
        "head": max_seq,
        "totalMessages": enriched.len(),
        "messagesOffset": messages_offset,
        "firstUnreadSeq": 0,
        "counts": {
            "active": active_count,
            "waiting": waiting_count,
            "killed": killed_count,
            "workerTotal": worker_total,
            "total": members.len(),
            "steps": total_steps,
            "stuck": stuck_cnt,
            "errors": err_cnt,
        },
        "plan": plan_data,
        "members": members,
        "hierarchy": hierarchy,
        "channels": channels,
        "edges": edges,
        "timeline": timeline,
        "frames": frames,
        "attention": attention,
        "messages": messages,
    }))
}

pub fn get_earlier_messages(swarm_id: &str, before: i64, limit: usize) -> Value {
    let Some((app_data, id)) = locate_swarm(swarm_id) else {
        return json!({ "swarmId": Value::Null, "messages": [] });
    };
    let Some(dir) = swarm_dir(&app_data, &id) else {
        return json!({ "swarmId": Value::Null, "messages": [] });
    };
    let roster = read_json_file(&app_data, &dir.join("members.json")).unwrap_or_else(|| json!({}));
    let member_names: Vec<String> = roster
        .get("members")
        .and_then(|m| m.as_object())
        .map(|o| o.keys().cloned().collect())
        .unwrap_or_default();
    let (msgs, _, _) = read_board_msgs(&app_data, &dir.join("board.jsonl"));
    let max_seq = msgs.last().map(|m| m.seq).unwrap_or(0);
    let end = if before > 0 {
        (before as usize).min(msgs.len())
    } else {
        msgs.len()
    };
    let start = end.saturating_sub(limit.clamp(20, 500));
    let dr = done_re();
    let br = blocked_re();
    let slice: Vec<Value> = msgs[start..end]
        .iter()
        .map(|m| {
            let (mentions, all) = mentions_of(&m.text, &member_names);
            let seq_refs = extract_seq_refs(&m.text, m.seq, max_seq);
            let is_done = dr.is_match(&m.text);
            let is_blocked = br.is_match(&m.text) && !is_done;
            json!({
                "seq": m.seq,
                "agent": m.agent,
                "text": m.text,
                "time": m.time,
                "ts": m.ts,
                "channel": m.channel,
                "kind": m.kind,
                "control": m.control,
                "mentions": mentions,
                "all": all,
                "seqRefs": seq_refs,
                "isDone": is_done,
                "isBlocked": is_blocked,
            })
        })
        .collect();
    json!({
        "swarmId": id,
        "offset": start,
        "messages": slice,
    })
}

pub fn get_raw_files(swarm_id: &str) -> Option<Value> {
    let (app_data, id) = locate_swarm(swarm_id)?;
    let dir = swarm_dir(&app_data, &id)?;
    let read_opt = |name: &str| {
        let p = dir.join(name);
        if ok_brain_file(&app_data, &p) {
            fs::read_to_string(p).unwrap_or_default()
        } else {
            String::new()
        }
    };
    let bp = dir.join("board.jsonl");
    let b_st = stat_of(&bp);
    let mut board_tail = String::new();
    let mut truncated = false;
    if ok_brain_file(&app_data, &bp) && b_st.size > 0 {
        let size_u = b_st.size as u64;
        let len = size_u.min(BOARD_RAW_MAX_BYTES) as usize;
        let start = size_u.saturating_sub(len as u64);
        truncated = start > 0;
        if let Ok(mut f) = File::open(&bp) {
            let _ = f.seek(SeekFrom::Start(start));
            let mut buf = vec![0u8; len];
            let n = f.read(&mut buf).unwrap_or(0);
            board_tail = String::from_utf8_lossy(&buf[..n]).into_owned();
            if truncated {
                if let Some(nl) = board_tail.find('\n') {
                    board_tail = board_tail[nl + 1..].to_string();
                }
            }
        }
    }
    Some(json!({
        "swarmId": id,
        "members": read_opt("members.json"),
        "plan": read_opt("plan.json"),
        "swarm": read_opt("swarm.json"),
        "boardTail": board_tail,
        "boardTotalBytes": b_st.size.max(0),
        "truncated": truncated,
    }))
}

pub fn read_frame_image(swarm_id: &str, target_path: &str) -> Option<(String, Vec<u8>)> {
    let (app_data, id) = locate_swarm(swarm_id)?;
    let dir = swarm_dir(&app_data, &id)?;
    let p = Path::new(target_path);
    let lower = target_path.to_lowercase();
    let ct = if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else {
        return None;
    };
    if !ok_brain_file(&app_data, p) {
        return None;
    }
    let roster = read_json_file(&app_data, &dir.join("members.json")).unwrap_or_else(|| json!({}));
    let (msgs, _, _) = read_board_msgs(&app_data, &dir.join("board.jsonl"));
    let frames = extract_frames(&roster, &msgs);
    if !frames.iter().any(|f| f.get("path").and_then(|v| v.as_str()) == Some(target_path)) {
        return None;
    }
    let st = fs::metadata(p).ok()?;
    if st.len() > 8 * 1024 * 1024 {
        return None;
    }
    let bytes = fs::read(p).ok()?;
    Some((ct.to_string(), bytes))
}

#[allow(dead_code)]
pub fn _keep_brain_path_used() {
    let _ = brain_path;
}
