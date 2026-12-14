use serde::{Deserialize, Serialize};
use std::{collections::HashMap, sync::Mutex, time::Duration};
use tauri::{ipc::Channel, State, WebviewWindow};
use tokio::sync::oneshot;

const OLLAMA: &str = "http://127.0.0.1:11434";
const RESPONSE_LIMIT: usize = 1_000_000;

#[derive(Default)]
pub struct OllamaRequests(Mutex<HashMap<String, oneshot::Sender<()>>>);

#[derive(Serialize, Clone)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum OllamaEvent {
    Started,
    Data { bytes: Vec<u8> },
    Finished,
}

#[derive(Serialize)]
pub struct OllamaResponse {
    status: u16,
    body: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SetupPull {
    model: String,
    stream: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeleteModel {
    model: String,
}

async fn request(
    route: &str,
    body: Option<String>,
    on_event: &Channel<OllamaEvent>,
) -> Result<OllamaResponse, String> {
    if route == "/api/pull" {
        let pull: SetupPull = serde_json::from_str(body.as_deref().unwrap_or_default())
            .map_err(|error| error.to_string())?;
        if !pull.stream {
            return Err("Local model download requires streaming".into());
        }
        tauri::async_runtime::spawn_blocking(move || {
            crate::ollama_hardware::check_download(&pull.model)
        })
        .await
        .map_err(|error| error.to_string())??;
    }
    request_loopback(route, body, on_event).await
}

async fn request_loopback(
    route: &str,
    body: Option<String>,
    on_event: &Channel<OllamaEvent>,
) -> Result<OllamaResponse, String> {
    let read_timeout = if route == "/api/chat" { 420 } else { 120 };
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(3))
        .read_timeout(Duration::from_secs(read_timeout))
        .build()
        .map_err(|error| error.to_string())?;
    let url = format!("{OLLAMA}{route}");
    let request = match body {
        Some(body) => client
            .request(
                if route == "/api/delete" {
                    reqwest::Method::DELETE
                } else {
                    reqwest::Method::POST
                },
                url,
            )
            .header("Content-Type", "application/json")
            .body(body),
        None => client.get(url),
    };
    let mut response = request.send().await.map_err(ollama_request_error)?;
    let status = response.status();
    if status.is_redirection() {
        return Err("Ollama redirected the local request".into());
    }
    let streaming = route == "/api/pull" && status.is_success();
    let limit = if streaming {
        16_000_000
    } else {
        RESPONSE_LIMIT
    };
    let mut received = 0;
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(ollama_request_error)? {
        received += chunk.len();
        if received > limit {
            return Err("Ollama response exceeded its size limit".into());
        }
        if streaming {
            on_event
                .send(OllamaEvent::Data {
                    bytes: chunk.to_vec(),
                })
                .map_err(|error| error.to_string())?;
        } else {
            data.extend_from_slice(&chunk);
        }
    }
    let body = String::from_utf8(data).map_err(|error| error.to_string())?;
    if streaming {
        on_event
            .send(OllamaEvent::Finished)
            .map_err(|error| error.to_string())?;
    }
    Ok(OllamaResponse {
        status: status.as_u16(),
        body,
    })
}

fn ollama_request_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "Ollama request timed out".into()
    } else {
        error.to_string()
    }
}

#[tauri::command]
pub async fn ollama_local_request(
    window: WebviewWindow,
    state: State<'_, OllamaRequests>,
    id: String,
    route: String,
    body: Option<String>,
    on_event: Channel<OllamaEvent>,
) -> Result<OllamaResponse, String> {
    let valid_route = match (route.as_str(), body.as_deref()) {
        ("/api/tags", None) => true,
        ("/api/chat", Some(body)) => body.len() <= RESPONSE_LIMIT,
        ("/api/pull", Some(body)) => body.len() <= 256,
        ("/api/delete", Some(body)) if body.len() <= 512 => {
            serde_json::from_str::<DeleteModel>(body).is_ok_and(|request| {
                !request.model.is_empty()
                    && request
                        .model
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || b"-_.:/".contains(&byte))
            })
        }
        _ => false,
    };
    if window.label() != "main" || !valid_route || uuid::Uuid::parse_str(&id).is_err() {
        return Err("Invalid local Ollama request".into());
    }
    let (cancel, cancelled) = oneshot::channel();
    {
        let mut requests = state.0.lock().map_err(|error| error.to_string())?;
        if requests.len() >= 32 || requests.contains_key(&id) {
            return Err("Too many local Ollama requests".into());
        }
        requests.insert(id.clone(), cancel);
    }
    let result = match on_event.send(OllamaEvent::Started) {
        Ok(()) => tokio::select! {
            biased;
            _ = cancelled => Err("Ollama request cancelled".into()),
            result = request(&route, body, &on_event) => result,
        },
        Err(error) => Err(error.to_string()),
    };
    state
        .0
        .lock()
        .map_err(|error| error.to_string())?
        .remove(&id);
    result
}

#[tauri::command]
pub fn ollama_local_cancel(window: WebviewWindow, state: State<'_, OllamaRequests>, id: String) {
    if window.label() != "main" {
        return;
    }
    if let Ok(mut requests) = state.0.lock() {
        if let Some(cancel) = requests.remove(&id) {
            let _ = cancel.send(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires a local Ollama server and WAP_OLLAMA_SMOKE_MODEL"]
    async fn ollama_loopback_generates_real_reply() {
        let model = std::env::var("WAP_OLLAMA_SMOKE_MODEL").expect("set the installed test model");
        let progress = std::sync::Arc::new(Mutex::new(Vec::new()));
        let events = progress.clone();
        let channel = Channel::new(move |message| {
            let event: serde_json::Value = message.deserialize().expect("valid download event");
            events.lock().unwrap().push(event);
            Ok(())
        });
        let installed = async || {
            let tags = request("/api/tags", None, &channel)
                .await
                .expect("list local models");
            assert_eq!(tags.status, 200);
            let tags: serde_json::Value =
                serde_json::from_str(&tags.body).expect("valid model list");
            tags["models"]
                .as_array()
                .unwrap()
                .iter()
                .any(|entry| entry["name"] == model)
        };
        if !installed().await {
            let body = serde_json::json!({"model": model, "stream": true}).to_string();
            // The runners have less RAM than the download policy requires for the recommended models.
            let pull = request_loopback("/api/pull", Some(body), &channel)
                .await
                .expect("download a real model");
            assert_eq!(pull.status, 200, "{}", pull.body);
            let events = progress.lock().unwrap();
            assert!(events.iter().any(|event| event["kind"] == "data"));
            assert_eq!(
                events.last().expect("download completion event")["kind"],
                "finished"
            );
        }
        assert!(installed().await, "model available after download");

        let body = serde_json::json!({
            "model": model,
            "messages": [{"role": "user", "content": "Say hello."}],
            "stream": false,
            "keep_alive": 0,
            "options": {"num_predict": 32},
        });
        let reply = request("/api/chat", Some(body.to_string()), &channel)
            .await
            .expect("generate a real local reply");
        assert_eq!(reply.status, 200, "{}", reply.body);
        let reply: serde_json::Value =
            serde_json::from_str(&reply.body).expect("valid chat response");
        assert_eq!(reply["done"], true);
        assert!(reply["message"]["content"]
            .as_str()
            .is_some_and(|text| !text.trim().is_empty()));
    }
}
