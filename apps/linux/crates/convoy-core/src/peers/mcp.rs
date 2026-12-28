//! `convoy --session-mcp`: the tools Convoy mounts in every agent it starts.
//!
//! The agent runs this as an MCP server on stdio. It speaks for the session
//! it was started in: `CONVOY_SESSION` and `CONVOY_TOKEN` name it, and each
//! call becomes one of its requests ([`crate::helpers`]). It is not the
//! server an outside agent connects to ([`crate::mcp`]), which the person
//! allows by hand and which reaches every project.

use crate::helpers::cli::{ask, final_statuses, Context, Failure, Timing};
use crate::helpers::{Command, HelperStatus, HelperView, Spawn};
use crate::mcp::Forward;
use crate::provider::mcp::SessionServer;
use serde_json::{json, Value};
use std::time::{Duration, Instant};

/// The argument that starts it.
pub const FLAG: &str = "--session-mcp";
/// The server's name, as agents show it.
pub const NAME: &str = "convoy";
/// The longest `wait_for_helpers` blocks; agents cut a tool call off later.
const MAX_WAIT: u64 = 110;
/// What an agent is told a call may take.
pub const TOOL_TIMEOUT: u64 = 180;

pub fn server(launch: &crate::helpers::ManagerLaunch, session: &str) -> SessionServer {
    SessionServer {
        name: NAME.into(),
        command: launch.bin.to_string_lossy().into_owned(),
        args: vec![FLAG.into()],
        env: launch.env(session),
    }
}

pub fn tools() -> Value {
    let object = |properties: Value, required: &[&str]| json!({"type": "object", "properties": properties, "required": required, "additionalProperties": false});
    let text = |about: &str| json!({"type": "string", "description": about});
    let session = || text("A session's id, from list_sessions.");
    let look = json!({"readOnlyHint": true, "openWorldHint": false});
    let act = json!({"readOnlyHint": false, "destructiveHint": false, "openWorldHint": false});
    json!([
        {
            "name": "where_am_i",
            "description": "Your own place in Convoy: your part (builder, reviewer, …), your task, each of its steps (checks, review, QA, publishing) with its status, who does it and what it found, and what happens after you finish.",
            "inputSchema": object(json!({}), &[]),
            "annotations": look,
        },
        {
            "name": "list_sessions",
            "description": "The other sessions of this project: title, agent, part, state (working, waiting for the person, idle, closed, not_started), branch, task, and whether it works in your folder.",
            "inputSchema": object(json!({}), &[]),
            "annotations": look,
        },
        {
            "name": "read_session",
            "description": "The last answer another session of this project gave.",
            "inputSchema": object(json!({"session_id": session()}), &["session_id"]),
            "annotations": look,
        },
        {
            "name": "message_session",
            "description": "Sends a message to another session of this project; it is told that you sent it. A running agent gets it at once, or when it can take one. A closed one gets it when it is next opened, or now with wake set. Its answer, if any, comes to you as a message: do not wait for it in a loop.",
            "inputSchema": object(json!({
                "session_id": session(),
                "text": text("The message. Say what you need and give the context: it has not seen your conversation."),
                "wake": {"type": "boolean", "description": "Open a closed session now to read it. This spends the person's usage: only when you need the answer."},
            }), &["session_id", "text"]),
            "annotations": act,
        },
        {
            "name": "request_review",
            "description": "Starts a reviewer on your work in this folder. Its findings come to you as a message. Not needed when your task's steps already include a review.",
            "inputSchema": object(json!({}), &[]),
            "annotations": act,
        },
        {
            "name": "start_helper",
            "description": "Starts another agent on a part of your work, in this project. Returns its id. It sees nothing of your conversation, so give it a complete task.",
            "inputSchema": object(json!({
                "prompt": text("The whole task."),
                "agent": text("claude, codex or acp:<id>."),
                "title": text("A short title."),
                "model": text("A model of that agent; its default when left out."),
                "own_worktree": {"type": "boolean", "description": "Give it its own git worktree and branch. Set it when it edits files."},
                "terminal": {"type": "boolean", "description": "Run it in its own terminal instead of as a chat. Claude only. Set it for what Claude Code does only there, such as publishing an artifact."},
            }), &["prompt", "agent"]),
            "annotations": act,
        },
        {
            "name": "wait_for_helpers",
            "description": "Waits until these helpers finish their turn, and gives each one's status and answer. Call it again for one still running. One that is waiting asks the person something in its own session: tell them.",
            "inputSchema": object(json!({
                "ids": {"type": "array", "items": {"type": "string"}, "minItems": 1},
                "seconds": {"type": "integer", "minimum": 1, "maximum": MAX_WAIT},
            }), &["ids"]),
            "annotations": look,
        },
        {
            "name": "create_task",
            "description": "Adds a task to this project's list for the person to start: for work you found that is outside your own task. The person starts it, or the project's queue when that runs.",
            "inputSchema": object(json!({
                "title": text("A short title."),
                "details": text("What to do and how to tell it is done."),
            }), &["title", "details"]),
            "annotations": act,
        },
    ])
}

/// Sends the session's tool calls to the app.
pub struct Session {
    pub context: Context,
    pub timing: Timing,
    /// What the agent is told in place of the general words, for one that
    /// takes instructions from its servers only.
    pub told: Option<String>,
}

fn string(args: &Value, key: &str) -> Option<String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn need(args: &Value, key: &str) -> Result<String, String> {
    string(args, key).ok_or_else(|| format!("{key} is required."))
}

fn yes(args: &Value, key: &str) -> bool {
    args.get(key).and_then(Value::as_bool) == Some(true)
}

impl Session {
    fn ask(&self, command: Command, patience: Duration) -> Result<Value, String> {
        ask(&self.context, command, patience, &self.timing)
            .map_err(|Failure { message, .. }| message)
    }

    fn quick(&self, command: Command) -> Result<Value, String> {
        self.ask(command, self.timing.quick)
    }

    fn answer_of(&self, id: &str) -> Result<Value, String> {
        self.quick(Command::Output { id: id.into() })
            .map(|value| value["text"].clone())
    }

    fn wait(&self, args: &Value) -> Result<Value, String> {
        let ids: Vec<String> = args
            .get("ids")
            .and_then(Value::as_array)
            .map(|ids| {
                ids.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let limit = args
            .get("seconds")
            .and_then(Value::as_u64)
            .map(|seconds| Duration::from_secs(seconds.clamp(1, MAX_WAIT)))
            .unwrap_or(self.timing.wait_default);
        let deadline = Instant::now() + limit;
        loop {
            let value = self.quick(Command::Status { ids: ids.clone() })?;
            let mut list: Vec<HelperView> = serde_json::from_value(value)
                .map_err(|_| "Convoy sent an unexpected answer.".to_string())?;
            let settled = list.iter().all(|view| view.status.settled());
            let late = Instant::now() >= deadline;
            if settled || late {
                final_statuses(&mut list, !settled);
                let done = list
                    .iter()
                    .map(|view| {
                        let mut item =
                            json!({"id": view.id, "title": view.title, "status": view.status});
                        // What it said before is no answer while it works.
                        if !matches!(view.status, HelperStatus::Timeout | HelperStatus::Waiting) {
                            if let Ok(answer) = self.answer_of(&view.id) {
                                item["answer"] = answer;
                            }
                        }
                        item
                    })
                    .collect::<Vec<_>>();
                return Ok(json!(done));
            }
            std::thread::sleep(self.timing.wait_step);
        }
    }
}

impl Forward for Session {
    fn tools(&self) -> Value {
        tools()
    }

    fn instructions(&self) -> String {
        if let Some(told) = &self.told {
            return told.clone();
        }
        "Convoy runs you beside other coding agents. where_am_i tells what checks your work next and what the checks found; list_sessions, read_session and message_session reach the project's other sessions.".into()
    }

    fn call(&self, _client: &str, tool: &str, args: Value) -> Result<Value, String> {
        match tool {
            "where_am_i" => self.quick(Command::Place),
            "list_sessions" => self.quick(Command::Peers),
            "read_session" => self.answer_of(&need(&args, "session_id")?),
            "message_session" => self.ask(
                Command::Message {
                    id: need(&args, "session_id")?,
                    text: need(&args, "text")?,
                    wake: yes(&args, "wake"),
                },
                self.timing.spawn,
            ),
            "request_review" => self.ask(Command::Review, self.timing.spawn),
            "start_helper" => self.ask(
                Command::Spawn(Spawn {
                    agent: need(&args, "agent")?,
                    prompt: need(&args, "prompt")?,
                    title: string(&args, "title"),
                    model: string(&args, "model"),
                    worktree_auto: yes(&args, "own_worktree"),
                    terminal: yes(&args, "terminal"),
                    ..Default::default()
                }),
                self.timing.spawn,
            ),
            "wait_for_helpers" => self.wait(&args),
            "create_task" => self.quick(Command::Task {
                title: need(&args, "title")?,
                details: need(&args, "details")?,
            }),
            _ => Err(format!("Unknown tool: {tool}")),
        }
    }
}

/// `--session-mcp [file]`: serves the session's tools on stdin and stdout. The
/// file holds what the agent is told.
pub fn run_stdio(rest: &[String]) -> i32 {
    let context = match Context::from_env(&|key| std::env::var(key).ok()) {
        Ok(context) => context,
        Err(failure) => {
            eprintln!("convoy {FLAG}: {}", failure.message);
            return failure.code;
        }
    };
    let forward = Session {
        context,
        timing: Timing::default(),
        told: rest
            .first()
            .and_then(|file| std::fs::read_to_string(file).ok()),
    };
    let stdin = std::io::stdin();
    match crate::mcp::serve(stdin.lock(), std::io::stdout().lock(), &forward) {
        Ok(()) => 0,
        Err(_) => 1,
    }
}
