//! Tasks and the import from Linear, Jira and Peshbar that feeds them.
//!
//! As with the rest of the commands, the rules live in `convoy-core`: which
//! request to send, how to read the answer, how an issue becomes a task. The
//! only thing done here is the HTTP call itself, off the main thread.

use convoy_core::integrations::{
    self, Connection, HttpRequest, Integrations, Issue, IssueSource, ProjectLink, ProjectLinks,
    Scope, TrackerAuth, TrackerKind,
};
use convoy_core::planning::ImportOptions;
use convoy_core::workspace::model::PublishMode;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::Duration;
use tauri::State;

use crate::commands::Workspace;

/// Saved connections, loaded on first use from beside `workspace.json`.
#[derive(Default)]
pub struct Trackers {
    inner: Mutex<Option<Integrations>>,
    links: Mutex<Option<ProjectLinks>>,
}

impl Trackers {
    fn with<T>(
        &self,
        workspace: &Workspace,
        action: impl FnOnce(&mut Integrations) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut guard = self.inner.lock().map_err(|_| "Integrations unavailable.")?;
        if guard.is_none() {
            let loaded = Integrations::load(workspace.storage.integrations())
                .map_err(|error| error.to_string())?;
            *guard = Some(loaded);
        }
        action(guard.as_mut().expect("just loaded"))
    }

    pub(crate) fn with_links<T>(
        &self,
        workspace: &Workspace,
        action: impl FnOnce(&mut ProjectLinks) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut guard = self.links.lock().map_err(|_| "Integrations unavailable.")?;
        if guard.is_none() {
            let loaded = ProjectLinks::load(workspace.storage.integration_links())
                .map_err(|error| error.to_string())?;
            *guard = Some(loaded);
        }
        action(guard.as_mut().expect("just loaded"))
    }

    /// Drops the cached copies, so the next call reads what is on disk now.
    pub fn forget(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            *guard = None;
        }
        if let Ok(mut guard) = self.links.lock() {
            *guard = None;
        }
    }
}

/// A connection as the page sees it: never the secret, only whether one is saved.
#[derive(Serialize)]
pub struct ConnectionView {
    id: String,
    kind: TrackerKind,
    auth: TrackerAuth,
    name: String,
    site: Option<String>,
    username: Option<String>,
    has_secret: bool,
    /// What its workspace and project levels are called (`TrackerKind::levels`).
    levels: (&'static str, Option<&'static str>),
    /// The one project it serves; `None` serves them all.
    project_id: Option<String>,
}

impl From<&Connection> for ConnectionView {
    fn from(connection: &Connection) -> Self {
        ConnectionView {
            id: connection.id.clone(),
            kind: connection.kind,
            auth: connection.auth,
            name: connection.name.clone(),
            site: connection.site.clone(),
            username: connection.username.clone(),
            has_secret: !connection.secret.is_empty(),
            levels: connection.kind.levels(),
            project_id: connection.project_id.clone(),
        }
    }
}

#[derive(Deserialize)]
pub struct ConnectionInput {
    #[serde(default)]
    id: String,
    kind: TrackerKind,
    auth: TrackerAuth,
    name: String,
    #[serde(default)]
    site: Option<String>,
    #[serde(default)]
    username: Option<String>,
    /// Empty keeps the saved secret.
    #[serde(default)]
    secret: String,
    /// The one project it serves; empty or `None` serves them all.
    #[serde(default)]
    project_id: Option<String>,
}

/// Every connection, or with `project_id` only those that project may use.
#[tauri::command]
pub fn integrations_list(
    project_id: Option<String>,
    trackers: State<'_, Trackers>,
    workspace: State<'_, Workspace>,
) -> Result<Vec<ConnectionView>, String> {
    trackers.with(&workspace, |integrations| {
        Ok(integrations
            .connections()
            .iter()
            .filter(|connection| {
                project_id
                    .as_deref()
                    .is_none_or(|project| connection.serves(project))
            })
            .map(ConnectionView::from)
            .collect())
    })
}

#[tauri::command]
pub fn integration_save(
    input: ConnectionInput,
    trackers: State<'_, Trackers>,
    workspace: State<'_, Workspace>,
) -> Result<ConnectionView, String> {
    let blank = |value: Option<String>| {
        value
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    };
    let connection = Connection {
        id: input.id,
        kind: input.kind,
        auth: input.auth,
        name: input.name.trim().to_string(),
        site: blank(input.site),
        username: blank(input.username),
        secret: input.secret,
        project_id: blank(input.project_id),
    };
    trackers.with(&workspace, |integrations| {
        integrations
            .save(connection)
            .map(ConnectionView::from)
            .map_err(|error| error.to_string())
    })
}

#[tauri::command]
pub fn integration_remove(
    id: String,
    trackers: State<'_, Trackers>,
    workspace: State<'_, Workspace>,
) -> Result<(), String> {
    trackers.with(&workspace, |integrations| {
        integrations.remove(&id).map_err(|error| error.to_string())
    })?;
    trackers.with_links(&workspace, |links| {
        links
            .forget_connection(&id)
            .map_err(|error| error.to_string())
    })
}

/// Sends a request and returns the body of a successful answer; a failed
/// one is read as the tracker's own error message.
pub(crate) fn send(connection: &Connection, request: &HttpRequest) -> Result<String, String> {
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(30))
        .build();
    let mut call = agent.request(request.method, &request.url);
    for (name, value) in &request.headers {
        call = call.set(name, value);
    }
    let answer = match &request.body {
        Some(body) => call.send_string(body),
        None => call.call(),
    };
    match answer {
        Ok(response) => response.into_string().map_err(|error| error.to_string()),
        Err(ureq::Error::Status(status, response)) => {
            let body = response.into_string().unwrap_or_default();
            Err(integrations::http_error(connection, status, &body).to_string())
        }
        Err(error) => Err(format!(
            "Could not reach {}: {error}",
            connection.kind.label()
        )),
    }
}

fn fetch(
    connection: &Connection,
    link: Option<&ProjectLink>,
    query: &str,
    mine_only: bool,
    raw_jql: bool,
) -> Result<Vec<Issue>, String> {
    let request = integrations::search_request_in(connection, link, query, mine_only, raw_jql)
        .map_err(|error| error.to_string())?;
    let body = send(connection, &request)?;
    integrations::parse_issues(connection.kind, &body, connection.site_url().as_deref())
        .map(|issues| integrations::narrow(connection.kind, issues, link))
        .map(|issues| integrations::with_origins(issues, connection))
        .map_err(|error| error.to_string())
}

/// Searches a connection: free text, an issue key or link, or Jira JQL;
/// `raw_jql` sends the query to Jira as written.
/// Searching from a project that is linked to this connection stays inside
/// the linked workspace and project.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn issues_search(
    connection_id: String,
    query: String,
    mine_only: bool,
    raw_jql: bool,
    project_id: Option<String>,
    trackers: State<'_, Trackers>,
    workspace: State<'_, Workspace>,
) -> Result<Vec<Issue>, String> {
    let connection = match project_id.as_deref() {
        Some(project) => project_connection(&trackers, &workspace, project, &connection_id)?,
        None => connection(&trackers, &workspace, &connection_id)?,
    };
    let link = match project_id {
        Some(project_id) => trackers.with_links(&workspace, |links| {
            Ok(links
                .get(&project_id)
                .filter(|link| link.connection_id == connection_id)
                .cloned())
        })?,
        None => None,
    };
    tauri::async_runtime::spawn_blocking(move || {
        fetch(&connection, link.as_ref(), &query, mine_only, raw_jql)
    })
    .await
    .map_err(|error| error.to_string())?
}

pub(crate) fn connection(
    trackers: &Trackers,
    workspace: &Workspace,
    id: &str,
) -> Result<Connection, String> {
    trackers.with(workspace, |integrations| {
        integrations
            .get(id)
            .cloned()
            .map_err(|error| error.to_string())
    })
}

/// A connection, if `project` may use it: one that belongs to another
/// project is not there for it.
pub(crate) fn project_connection(
    trackers: &Trackers,
    workspace: &Workspace,
    project: &str,
    id: &str,
) -> Result<Connection, String> {
    let connection = connection(trackers, workspace, id)?;
    if !connection.serves(project) {
        return Err(format!("{} belongs to another project.", connection.name));
    }
    Ok(connection)
}

/// A connection's workspaces, or with `parent` the projects inside one.
#[tauri::command]
pub async fn integration_scopes(
    connection_id: String,
    parent: Option<Scope>,
    trackers: State<'_, Trackers>,
    workspace: State<'_, Workspace>,
) -> Result<Vec<Scope>, String> {
    let connection = connection(&trackers, &workspace, &connection_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let request = integrations::scopes_request(&connection, parent.as_ref())
            .map_err(|error| error.to_string())?;
        let body = send(&connection, &request)?;
        integrations::parse_scopes(connection.kind, parent.is_some(), &body)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Where a project imports from, if it is linked.
#[tauri::command]
pub fn project_link_get(
    project_id: String,
    trackers: State<'_, Trackers>,
    workspace: State<'_, Workspace>,
) -> Result<Option<ProjectLink>, String> {
    trackers.with_links(&workspace, |links| Ok(links.get(&project_id).cloned()))
}

/// Links a project to a connection and, optionally, a workspace and project
/// in it; `None` unlinks it.
#[tauri::command]
pub fn project_link_save(
    project_id: String,
    link: Option<ProjectLink>,
    trackers: State<'_, Trackers>,
    workspace: State<'_, Workspace>,
) -> Result<(), String> {
    if let Some(link) = &link {
        project_connection(&trackers, &workspace, &project_id, &link.connection_id)?;
    }
    trackers.with_links(&workspace, |links| {
        links
            .set(&project_id, link)
            .map_err(|error| error.to_string())
    })
}

/// Keys and links typed for an MCP connection, parsed by the core rules.
#[tauri::command]
pub fn issues_parse_keys(
    connection_id: String,
    text: String,
    trackers: State<'_, Trackers>,
    workspace: State<'_, Workspace>,
) -> Result<Vec<Issue>, String> {
    trackers.with(&workspace, |integrations| {
        let connection = integrations
            .get(&connection_id)
            .map_err(|error| error.to_string())?;
        Ok(integrations::with_origins(
            integrations::manual_issues(&text),
            connection,
        ))
    })
}

#[derive(Deserialize)]
pub struct Pick {
    agent: String,
    #[serde(default)]
    model: String,
}

#[derive(Deserialize)]
pub struct ImportInput {
    agent: String,
    #[serde(default)]
    model: String,
    mode: String,
    #[serde(default)]
    auto_review: bool,
    #[serde(default)]
    overrides: BTreeMap<String, Pick>,
}

#[derive(Serialize)]
pub struct Imported {
    created: Vec<String>,
    skipped: usize,
}

fn mode(value: &str) -> Result<PublishMode, String> {
    PublishMode::parse(value).ok_or_else(|| format!("Unknown publish mode: {value}"))
}

/// A Notion page's text lives in its blocks, which the search does not
/// return: each page is read here, before it becomes a task. A page that
/// cannot be read keeps the properties the search showed.
fn with_page_text(connection: &Connection, issues: Vec<Issue>) -> Vec<Issue> {
    issues
        .into_iter()
        .map(|mut issue| {
            let text = issue.url.as_deref().and_then(|url| {
                let request = integrations::notion::content_request(connection, url).ok()?;
                let body = send(connection, &request).ok()?;
                integrations::notion::parse_content(&body).ok()
            });
            if let Some(text) = text.filter(|text| !text.trim().is_empty()) {
                issue.details = if issue.details.is_empty() {
                    text
                } else {
                    format!("{text}\n\n{}", issue.details)
                };
            }
            issue
        })
        .collect()
}

#[tauri::command]
pub async fn issues_import(
    project_id: String,
    connection_id: String,
    issues: Vec<Issue>,
    options: ImportInput,
    trackers: State<'_, Trackers>,
    workspace: State<'_, Workspace>,
) -> Result<Imported, String> {
    let connection = project_connection(&trackers, &workspace, &project_id, &connection_id)?;
    let issues = if connection.kind == TrackerKind::Notion && connection.auth != TrackerAuth::Mcp {
        let reader = connection.clone();
        tauri::async_runtime::spawn_blocking(move || with_page_text(&reader, issues))
            .await
            .map_err(|error| error.to_string())?
    } else {
        issues
    };
    // `claude`, `codex`, `acp:<id>` or a provider such as `deepseek`.
    let profiles = workspace.with(|core| Ok::<_, String>(core.state().profiles.clone()))?;
    let resolve = |key: &str| {
        convoy_core::provider::api::resolve_key(&profiles, key).map_err(|error| error.to_string())
    };
    let mut overrides = BTreeMap::new();
    let mut acp_overrides = BTreeMap::new();
    let mut profile_overrides = BTreeMap::new();
    for (key, pick) in options.overrides {
        let (agent, acp, profile) = resolve(&pick.agent)?;
        if let Some(acp) = acp {
            acp_overrides.insert(key.clone(), acp);
        }
        if let Some(profile) = profile {
            profile_overrides.insert(key.clone(), profile);
        }
        overrides.insert(key, (agent, pick.model));
    }
    let (agent, acp_agent, profile_id) = resolve(&options.agent)?;
    let skills = crate::skills::resolve(&workspace.storage, &project_id, None, None)?;
    let options = ImportOptions {
        skills,
        agent,
        model: options.model,
        mode: mode(&options.mode)?,
        auto_review: options.auto_review,
        overrides,
        acp_agent,
        acp_overrides,
        profile_id,
        profile_overrides,
    };
    let (created, skipped) = import_into(&workspace, &project_id, &connection, &issues, &options)?;
    download_attachments(&workspace, &connection, &created, &issues).await;
    Ok(Imported { created, skipped })
}

/// Downloads the images, PDFs and text files of the issues just imported,
/// into Convoy's data, for their agents to open. A file that cannot be
/// downloaded stays a link in the task's details.
async fn download_attachments(
    workspace: &Workspace,
    connection: &Connection,
    created: &[String],
    issues: &[Issue],
) {
    let Ok(wanted) = workspace.with(|core| {
        Ok(created
            .iter()
            .filter_map(|id| {
                let task = core.state().tasks.iter().find(|task| &task.id == id)?;
                let key = task.source.as_ref()?.key.clone();
                let issue = issues.iter().find(|issue| issue.key == key)?;
                let files: Vec<_> = issue
                    .attachments
                    .iter()
                    .filter(|file| file.downloadable())
                    .take(10)
                    .cloned()
                    .collect();
                (!files.is_empty()).then(|| (id.clone(), files))
            })
            .collect::<Vec<_>>())
    }) else {
        return;
    };
    let root = workspace.storage.root().join("attachments");
    for (task_id, files) in wanted {
        let (reader, folder) = (connection.clone(), root.join(&task_id));
        let saved = tauri::async_runtime::spawn_blocking(move || {
            let mut saved = Vec::new();
            for file in files {
                let Ok(request) = integrations::download_request(&reader, &file.url) else {
                    continue;
                };
                let Ok(bytes) = download(&request) else {
                    continue;
                };
                let path = folder.join(integrations::safe_file_name(&file.name));
                if std::fs::create_dir_all(&folder).is_ok() && std::fs::write(&path, bytes).is_ok()
                {
                    saved.push(convoy_core::model::TaskAttachment {
                        name: file.name.clone(),
                        path,
                    });
                }
            }
            saved
        })
        .await
        .unwrap_or_default();
        if !saved.is_empty() {
            let _ = workspace.act(|core| core.set_task_attachments(&task_id, saved).map(|_| ()));
        }
    }
}

/// A file's bytes, refused past the attachment limit.
fn download(request: &HttpRequest) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(60))
        .build();
    let mut call = agent.request(request.method, &request.url);
    for (name, value) in &request.headers {
        call = call.set(name, value);
    }
    let response = call.call().map_err(|error| error.to_string())?;
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(integrations::ATTACHMENT_LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.len() as u64 > integrations::ATTACHMENT_LIMIT {
        return Err("Too large.".into());
    }
    Ok(bytes)
}

/// Makes tasks of the issues not imported yet. Returns the new tasks, in
/// issue order, so "run immediately" starts exactly these, and how many
/// were skipped.
fn import_into(
    workspace: &Workspace,
    project_id: &str,
    connection: &Connection,
    issues: &[Issue],
    options: &ImportOptions,
) -> Result<(Vec<String>, usize), String> {
    workspace.with(|workspace| {
        let before: std::collections::HashSet<String> = workspace
            .state()
            .tasks
            .iter()
            .map(|task| task.id.clone())
            .collect();
        let (_, skipped) = workspace
            .import_issues(project_id, connection, issues, options)
            .map_err(|error| error.to_string())?;
        let created = workspace
            .state()
            .tasks
            .iter()
            .filter(|task| !before.contains(&task.id))
            .map(|task| task.id.clone())
            .collect();
        Ok((created, skipped))
    })
}

/// What one project's scheduled search did.
#[derive(Serialize)]
pub struct IntakeResult {
    project_id: String,
    created: Vec<String>,
    /// Whether its queue should run them.
    run: bool,
    error: Option<String>,
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|since| since.as_secs() as i64)
        .unwrap_or(0)
}

/// Searches every linked project whose intake is due and imports what is
/// new, with the project's own defaults. The window asks every minute.
#[tauri::command]
pub async fn intake_tick(
    trackers: State<'_, Trackers>,
    workspace: State<'_, Workspace>,
) -> Result<Vec<IntakeResult>, String> {
    let now = now();
    let due: Vec<(String, ProjectLink)> = trackers.with_links(&workspace, |links| {
        Ok(links
            .all()
            .iter()
            .filter(|(_, link)| link.intake.as_ref().is_some_and(|intake| intake.due(now)))
            .map(|(id, link)| (id.clone(), link.clone()))
            .collect())
    })?;
    let mut results = Vec::new();
    for (project_id, link) in due {
        let intake = link.intake.clone().unwrap_or_default();
        let outcome = intake_one(&trackers, &workspace, &project_id, &link).await;
        let summary = match &outcome {
            Ok(created) if created.is_empty() => "Nothing new.".to_string(),
            Ok(created) => format!("Imported {}.", created.len()),
            Err(error) => error.clone(),
        };
        trackers.with_links(&workspace, |links| {
            links
                .record_intake(&project_id, now, &summary)
                .map_err(|error| error.to_string())
        })?;
        results.push(match outcome {
            Ok(created) => IntakeResult {
                project_id,
                created,
                run: intake.run,
                error: None,
            },
            Err(error) => IntakeResult {
                project_id,
                created: Vec::new(),
                run: false,
                error: Some(error),
            },
        });
    }
    Ok(results)
}

async fn intake_one(
    trackers: &Trackers,
    workspace: &Workspace,
    project_id: &str,
    link: &ProjectLink,
) -> Result<Vec<String>, String> {
    let intake = link.intake.clone().unwrap_or_default();
    let connection = project_connection(trackers, workspace, project_id, &link.connection_id)?;
    if connection.auth == TrackerAuth::Mcp {
        return Err("An MCP connection is searched by its agent, not by Convoy.".into());
    }
    let (reader, scope) = (connection.clone(), link.clone());
    let issues = tauri::async_runtime::spawn_blocking(move || {
        let issues = fetch(
            &reader,
            Some(&scope),
            &intake.query,
            intake.mine_only,
            intake.raw_jql,
        )?;
        Ok::<_, String>(if reader.kind == TrackerKind::Notion {
            with_page_text(&reader, issues)
        } else {
            issues
        })
    })
    .await
    .map_err(|error| error.to_string())??;
    let (agent, acp_agent, profile_id, mode, auto_review) = workspace.with(|core| {
        let project = &convoy_core::project_file::effective(
            core.project(project_id)
                .map_err(|error| error.to_string())?,
        );
        let settings = core.settings();
        // The project's default agent, or the global one, with its ACP id
        // and account.
        let (agent, acp_agent, profile_id) = match project.default_agent {
            Some(agent) => (
                agent,
                project.default_acp_agent.clone(),
                project.default_profile.clone(),
            ),
            None => (
                settings.default_agent,
                settings.default_acp_agent.clone(),
                settings.default_profile.clone(),
            ),
        };
        Ok((
            agent,
            acp_agent,
            profile_id,
            project
                .task_mode
                .as_deref()
                .and_then(PublishMode::parse)
                .unwrap_or_default(),
            project.review_auto == Some(true),
        ))
    })?;
    let options = ImportOptions {
        skills: crate::skills::resolve(&workspace.storage, project_id, None, None)?,
        agent,
        model: String::new(),
        mode,
        auto_review,
        overrides: BTreeMap::new(),
        acp_agent,
        acp_overrides: BTreeMap::new(),
        profile_id,
        profile_overrides: BTreeMap::new(),
    };
    let (created, _) = import_into(workspace, project_id, &connection, &issues, &options)?;
    download_attachments(workspace, &connection, &created, &issues).await;
    Ok(created)
}

#[derive(Serialize)]
pub struct TaskView {
    id: String,
    title: String,
    details: String,
    agent: String,
    model: Option<String>,
    status: String,
    mode: PublishMode,
    session_id: Option<String>,
    last_error: Option<String>,
    source: Option<IssueSource>,
}

#[tauri::command]
pub fn tasks_for(
    project_id: String,
    workspace: State<'_, Workspace>,
) -> Result<Vec<TaskView>, String> {
    workspace.with(|workspace| {
        Ok(workspace
            .state()
            .tasks
            .iter()
            .filter(|task| task.project_id == project_id)
            .map(|task| TaskView {
                id: task.id.clone(),
                title: task.title.clone(),
                details: task.details.clone(),
                // A task on DeepSeek shows as DeepSeek.
                agent: convoy_core::provider::api::role_key(
                    &workspace.state().profiles,
                    task.agent,
                    task.acp_agent.as_deref(),
                    task.profile_id.as_deref(),
                ),
                model: task.model.clone(),
                status: task.status.as_str().to_string(),
                mode: task.mode,
                session_id: task.session_id.clone(),
                last_error: task.last_error.clone(),
                source: task.source.clone(),
            })
            .collect())
    })
}

#[tauri::command]
pub fn task_agent(
    id: String,
    agent: String,
    model: String,
    effort: Option<String>,
    workspace: State<'_, Workspace>,
) -> Result<(), String> {
    let (agent, acp_agent, key_profile) = crate::commands::agents::resolve(&workspace, &agent)?;
    workspace.with(|workspace| {
        // Leaving a provider (DeepSeek) for plain Claude lets its account go;
        // picking the provider takes it.
        let on_provider = workspace
            .state()
            .tasks
            .iter()
            .find(|task| task.id == id)
            .and_then(|task| task.profile_id.clone())
            .is_some_and(|profile| {
                workspace
                    .state()
                    .profiles
                    .iter()
                    .any(|item| item.id == profile && item.provider.is_some())
            });
        workspace
            .set_task_agent_with(
                &id,
                agent,
                acp_agent,
                &model,
                effort.as_deref().unwrap_or_default(),
            )
            .map_err(|error| error.to_string())?;
        if key_profile.is_some() || on_provider {
            workspace
                .set_task_account(&id, key_profile)
                .map_err(|error| error.to_string())?;
        }
        Ok(())
    })
}

/// The tracker link saved on a task. Only a link the task recorded, and only
/// HTTP or HTTPS, is ever opened.
pub fn issue_url(workspace: &Workspace, id: &str) -> Result<String, String> {
    let url = workspace.with(|workspace| {
        workspace
            .state()
            .tasks
            .iter()
            .find(|task| task.id == id)
            .and_then(|task| task.source.as_ref())
            .and_then(|source| source.url.clone())
            .ok_or_else(|| "This task has no issue link.".to_string())
    })?;
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Err("Issue links must use HTTP or HTTPS.".into());
    }
    Ok(url)
}

/// The pull request a task's session opened. `extra` picks one of the
/// requests opened in its other repositories.
pub fn pr_url(workspace: &Workspace, id: &str, extra: Option<usize>) -> Result<String, String> {
    let url = workspace.with(|workspace| {
        workspace
            .state()
            .tasks
            .iter()
            .find(|task| task.id == id)
            .and_then(|task| match extra {
                Some(index) => task.extra_pr_urls.get(index).cloned(),
                None => task.pr_url.clone(),
            })
            .ok_or_else(|| "This task has no pull request.".to_string())
    })?;
    // Self-hosted servers on a private network may still serve plain HTTP.
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Err("Pull request links must use HTTP or HTTPS.".into());
    }
    Ok(url)
}

/// Open the saved tracker link using the system browser.
#[tauri::command]
pub fn issue_open(
    id: String,
    app: tauri::AppHandle,
    workspace: State<'_, Workspace>,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(issue_url(&workspace, &id)?, None::<&str>)
        .map_err(|e| e.to_string())
}

/// Opens the pull request a task's session opened. Only the link recorded on
/// the task is opened, never one the page supplies.
#[tauri::command]
pub fn task_pr_open(
    id: String,
    extra: Option<usize>,
    app: tauri::AppHandle,
    workspace: State<'_, Workspace>,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(pr_url(&workspace, &id, extra)?, None::<&str>)
        .map_err(|e| e.to_string())
}
