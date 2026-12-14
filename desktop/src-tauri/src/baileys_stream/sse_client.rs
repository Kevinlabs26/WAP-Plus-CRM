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

const MAX_SSE_LINE_BYTES: usize = 64 * 1024;
const MAX_SSE_FRAME_BYTES: usize = 256 * 1024;

#[derive(Default)]
pub struct SseParser {
    byte_buffer: Vec<u8>,
    event_name: String,
    data_lines: Vec<String>,
    data_bytes: usize,
    discard_until_newline: bool,
    drop_current_frame: bool,
}

impl SseParser {
    pub fn push_bytes(&mut self, chunk: &[u8]) -> Vec<SseFrame> {
        let mut frames = Vec::new();
        for &byte in chunk {
            if self.discard_until_newline {
                if byte == b'\n' {
                    self.discard_until_newline = false;
                }
                continue;
            }
            if byte == b'\n' {
                if self.byte_buffer.last() == Some(&b'\r') {
                    self.byte_buffer.pop();
                }
                let raw_line = std::mem::take(&mut self.byte_buffer);
                let line = String::from_utf8_lossy(&raw_line);
                self.process_line(line.as_ref(), &mut frames);
            } else if self.byte_buffer.len() >= MAX_SSE_LINE_BYTES {
                self.byte_buffer.clear();
                self.discard_until_newline = true;
                self.drop_current_frame = true;
                self.reset_frame_payload();
            } else {
                self.byte_buffer.push(byte);
            }
        }
        frames
    }

    fn reset_frame_payload(&mut self) {
        self.event_name.clear();
        self.data_lines.clear();
        self.data_bytes = 0;
    }

    fn process_line(&mut self, line: &str, frames: &mut Vec<SseFrame>) {
        if line.is_empty() {
            if self.drop_current_frame {
                self.drop_current_frame = false;
                self.reset_frame_payload();
                return;
            }
            if !self.data_lines.is_empty() {
                let event = if self.event_name.is_empty() {
                    "message".to_string()
                } else {
                    std::mem::take(&mut self.event_name)
                };
                let data = self.data_lines.join("\n");
                self.reset_frame_payload();
                frames.push(SseFrame { event, data });
            } else {
                self.event_name.clear();
            }
            return;
        }
        if self.drop_current_frame || line.starts_with(':') {
            return;
        }
        if let Some(value) = line.strip_prefix("event:") {
            self.event_name = value.trim_start().to_string();
        } else if let Some(value) = line.strip_prefix("data:") {
            let line_value = value.strip_prefix(' ').unwrap_or(value);
            let next_bytes = self.data_bytes.saturating_add(line_value.len() + 1);
            if next_bytes > MAX_SSE_FRAME_BYTES {
                self.drop_current_frame = true;
                self.reset_frame_payload();
                return;
            }
            self.data_bytes = next_bytes;
            self.data_lines.push(line_value.to_string());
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

    #[test]
    fn drops_oversized_lines_and_frames_without_losing_subsequent_signals() {
        let mut parser = SseParser::default();
        let oversized_line = vec![b'a'; MAX_SSE_LINE_BYTES + 100];
        assert!(parser.push_bytes(b"event: wake\ndata: ").is_empty());
        assert!(parser.push_bytes(&oversized_line).is_empty());
        assert!(parser.push_bytes(b"\n\n").is_empty());

        let chunk_line = format!("data: {}\n", "b".repeat(4096));
        assert!(parser.push_bytes(b"event: wake\n").is_empty());
        for _ in 0..70 {
            assert!(parser.push_bytes(chunk_line.as_bytes()).is_empty());
        }
        assert!(parser.push_bytes(b"\n").is_empty());

        let valid_frames = parser.push_bytes(b"event: wake\ndata: {\"seq\":42,\"liveSeq\":42,\"statusRev\":5}\n\n");
        assert_eq!(valid_frames.len(), 1);
        assert_eq!(
            parse_stream_signal(&valid_frames[0]),
            Some(StreamSignal::Wake {
                seq: 42,
                live_seq: 42,
                status_rev: 5,
            })
        );
    }
}
