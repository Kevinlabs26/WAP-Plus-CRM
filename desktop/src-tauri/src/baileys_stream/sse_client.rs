// Incremental Server-Sent Events (SSE) parser and signal decoder for Baileys streams.

use serde::Deserialize;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseFrame {
    pub event: String,
    pub data: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StreamSignal {
    Ready {
        seq: u64,
        live_seq: u64,
        status_rev: u64,
        connection: String,
    },
    Wake {
        seq: u64,
        live_seq: u64,
        status_rev: u64,
    },
    Status {
        status_rev: u64,
        connection: String,
        seq: u64,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadyPayload {
    #[serde(default)]
    seq: u64,
    #[serde(default)]
    live_seq: u64,
    #[serde(default)]
    status_rev: u64,
    #[serde(default)]
    connection: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WakePayload {
    #[serde(default)]
    seq: u64,
    #[serde(default)]
    live_seq: u64,
    #[serde(default)]
    status_rev: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StatusPayload {
    #[serde(default)]
    status_rev: u64,
    #[serde(default)]
    connection: String,
    #[serde(default)]
    seq: u64,
}

#[derive(Default)]
pub struct SseParser {
    byte_buffer: Vec<u8>,
    event_name: String,
    data_lines: Vec<String>,
}

impl SseParser {
    pub fn push_bytes(&mut self, chunk: &[u8]) -> Vec<SseFrame> {
        self.byte_buffer.extend_from_slice(chunk);
        let mut frames = Vec::new();
        while let Some(newline_pos) = self.byte_buffer.iter().position(|&b| b == b'\n') {
            let mut raw_line = self.byte_buffer.drain(..=newline_pos).collect::<Vec<u8>>();
            if raw_line.last() == Some(&b'\n') {
                raw_line.pop();
            }
            if raw_line.last() == Some(&b'\r') {
                raw_line.pop();
            }
            let line = String::from_utf8_lossy(&raw_line);
            self.process_line(line.as_ref(), &mut frames);
        }
        frames
    }

    fn process_line(&mut self, line: &str, frames: &mut Vec<SseFrame>) {
        if line.is_empty() {
            if !self.data_lines.is_empty() {
                let event = if self.event_name.is_empty() {
                    "message".to_string()
                } else {
                    std::mem::take(&mut self.event_name)
                };
                let data = self.data_lines.join("\n");
                self.data_lines.clear();
                frames.push(SseFrame { event, data });
            } else {
                self.event_name.clear();
            }
            return;
        }
        if line.starts_with(':') {
            return;
        }
        if let Some(value) = line.strip_prefix("event:") {
            self.event_name = value.trim_start().to_string();
        } else if let Some(value) = line.strip_prefix("data:") {
            self.data_lines.push(value.strip_prefix(' ').unwrap_or(value).to_string());
        }
    }
}

pub fn parse_stream_signal(frame: &SseFrame) -> Option<StreamSignal> {
    match frame.event.as_str() {
        "ready" => serde_json::from_str::<ReadyPayload>(&frame.data)
            .ok()
            .map(|payload| StreamSignal::Ready {
                seq: payload.seq,
                live_seq: payload.live_seq,
                status_rev: payload.status_rev,
                connection: payload.connection,
            }),
        "wake" => serde_json::from_str::<WakePayload>(&frame.data)
            .ok()
            .map(|payload| StreamSignal::Wake {
                seq: payload.seq,
                live_seq: payload.live_seq,
                status_rev: payload.status_rev,
            }),
        "status" => serde_json::from_str::<StatusPayload>(&frame.data)
            .ok()
            .map(|payload| StreamSignal::Status {
                status_rev: payload.status_rev,
                connection: payload.connection,
                seq: payload.seq,
            }),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_fragmented_sse_chunks_with_crlf_and_comments() {
        let mut parser = SseParser::default();
        assert!(parser.push_bytes(b": ping\r\n\r\n").is_empty());

        let part1 = b"event: ready\r\ndata: {\"seq\":10,\"liveSeq\":4,";
        let part2 = b"\"statusRev\":2,\"connection\":\"connected\"}\r\n\r\n";
        assert!(parser.push_bytes(part1).is_empty());
        let frames = parser.push_bytes(part2);
        assert_eq!(frames.len(), 1);
        assert_eq!(
            parse_stream_signal(&frames[0]),
            Some(StreamSignal::Ready {
                seq: 10,
                live_seq: 4,
                status_rev: 2,
                connection: "connected".into(),
            })
        );
    }

    #[test]
    fn parses_wake_and_status_signals() {
        let mut parser = SseParser::default();
        let payload = concat!(
            "event: wake\n",
            "data: {\"seq\":15,\"liveSeq\":15,\"statusRev\":2}\n\n",
            "event: status\n",
            "data: {\"statusRev\":3,\"connection\":\"reconnecting\",\"seq\":15}\n\n",
        );
        let frames = parser.push_bytes(payload.as_bytes());
        assert_eq!(frames.len(), 2);
        assert_eq!(
            parse_stream_signal(&frames[0]),
            Some(StreamSignal::Wake {
                seq: 15,
                live_seq: 15,
                status_rev: 2,
            })
        );
        assert_eq!(
            parse_stream_signal(&frames[1]),
            Some(StreamSignal::Status {
                status_rev: 3,
                connection: "reconnecting".into(),
                seq: 15,
            })
        );
    }
}
