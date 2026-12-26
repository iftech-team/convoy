//! The frames of Convoy Remote, as `docs/remote.md` describes them.
//!
//! Hosts, clients and the relay all use these types, so a frame one of them
//! writes is a frame the others read. Every frame is a JSON object tagged by
//! `t`.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The event names a host forwards to its clients.
pub const FORWARDED_EVENTS: &[&str] = &[
    "session:changed",
    "session:spawned",
    "terminal:data",
    "terminal:exit",
    "terminal:trouble",
    "chat:event",
    "automation:changed",
    "automation:finished",
    "skills:changed",
    "task:qa",
    "task:qa-check",
    "task:sync",
    "usage:updated",
    "agent:state",
    "queue:changed",
    "tasks:changed",
];

/// The one event sent only to clients watching its terminal.
pub const TERMINAL_DATA: &str = "terminal:data";

/// How long the relay waits for a host's answer.
pub const INVOKE_TIMEOUT_SECS: u64 = 120;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DeviceKind {
    Desktop,
    Server,
    Phone,
}

/// Which events a client takes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Events {
    #[default]
    All,
    Notify,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HostInfo {
    pub name: String,
    pub kind: DeviceKind,
    pub version: String,
    pub platform: String,
}

/// A host as clients see it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Host {
    pub id: String,
    pub name: String,
    pub kind: DeviceKind,
    pub version: String,
    pub platform: String,
    pub online: bool,
    /// Unix seconds.
    pub last_seen: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NotifyKind {
    Waiting,
    Done,
    Automation,
    Failed,
}

/// What a device sends.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum Up {
    Hello {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        host: Option<HostInfo>,
        #[serde(default)]
        client: bool,
        #[serde(default)]
        events: Events,
    },
    Subscribe {
        events: Events,
    },
    Watch {
        host: String,
        terminals: Vec<String>,
    },
    Invoke {
        id: u64,
        host: String,
        cmd: String,
        #[serde(default)]
        args: Value,
    },
    Result {
        id: String,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    Event {
        name: String,
        #[serde(default)]
        payload: Value,
    },
    Notify {
        kind: NotifyKind,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project_id: Option<String>,
        title: String,
        body: String,
    },
}

/// What the relay sends.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum Down {
    Welcome {
        device_id: String,
        server_version: String,
    },
    Hosts {
        hosts: Vec<Host>,
    },
    Invoke {
        id: String,
        from: String,
        cmd: String,
        #[serde(default)]
        args: Value,
    },
    Result {
        id: u64,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    Event {
        host: String,
        name: String,
        #[serde(default)]
        payload: Value,
    },
    Notify {
        host: String,
        kind: NotifyKind,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project_id: Option<String>,
        title: String,
        body: String,
        /// Unix seconds.
        at: u64,
    },
    Error {
        message: String,
    },
}

impl Up {
    pub fn ok(id: String, value: Value) -> Self {
        Up::Result {
            id,
            ok: true,
            value: Some(value),
            error: None,
        }
    }

    pub fn err(id: String, error: impl Into<String>) -> Self {
        Up::Result {
            id,
            ok: false,
            value: None,
            error: Some(error.into()),
        }
    }
}

impl Down {
    pub fn err(id: u64, error: impl Into<String>) -> Self {
        Down::Result {
            id,
            ok: false,
            value: None,
            error: Some(error.into()),
        }
    }
}

/// The session a `terminal:data` payload belongs to.
pub fn terminal_of(payload: &Value) -> Option<&str> {
    payload.get("id").and_then(Value::as_str)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn hello_reads_with_defaults() {
        let up: Up = serde_json::from_value(json!({"t": "hello", "client": true})).unwrap();
        assert_eq!(
            up,
            Up::Hello {
                host: None,
                client: true,
                events: Events::All
            }
        );
    }

    #[test]
    fn frames_are_tagged_by_t() {
        let down = Down::Event {
            host: "h".into(),
            name: "chat:event".into(),
            payload: json!({"id": "s"}),
        };
        assert_eq!(
            serde_json::to_value(&down).unwrap(),
            json!({"t": "event", "host": "h", "name": "chat:event", "payload": {"id": "s"}})
        );
        let up = Up::err("c:1".into(), "Host is offline");
        assert_eq!(
            serde_json::to_value(&up).unwrap(),
            json!({"t": "result", "id": "c:1", "ok": false, "error": "Host is offline"})
        );
    }

    #[test]
    fn host_info_kind_is_lowercase() {
        let up: Up = serde_json::from_value(json!({
            "t": "hello",
            "host": {"name": "laptop", "kind": "desktop", "version": "0.1.0", "platform": "linux"},
            "client": true,
            "events": "notify"
        }))
        .unwrap();
        let Up::Hello {
            host: Some(host),
            events,
            ..
        } = up
        else {
            panic!()
        };
        assert_eq!(host.kind, DeviceKind::Desktop);
        assert_eq!(events, Events::Notify);
    }
}
