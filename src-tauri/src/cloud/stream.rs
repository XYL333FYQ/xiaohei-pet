use super::*;

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum DeltaKind {
    Speech,
    Reasoning,
}

// Only expose the first top-level speech string. Other JSON, including nested say steps,
// stays private until the complete plan has passed validation.
#[derive(Default)]
struct SpeechReader {
    cursor: Option<usize>,
    finished: bool,
    count: usize,
}

impl SpeechReader {
    fn update(&mut self, raw: &str) -> String {
        if self.finished {
            return String::new();
        }
        let mut pos = if let Some(pos) = self.cursor {
            pos
        } else {
            let mut prefix = raw.trim_start();
            for token in ["{", "\"speech\"", ":", "\""] {
                let Some(rest) = prefix.strip_prefix(token) else {
                    return String::new();
                };
                prefix = rest;
                if token != "\"" {
                    prefix = prefix.trim_start();
                }
            }
            raw.len() - prefix.len()
        };
        let mut out = String::new();
        while let Some(c) = raw[pos..].chars().next() {
            if self.count == 3800 || c == '"' || c.is_control() {
                self.finished = true;
                break;
            }
            let (ch, size) = if c == '\\' {
                let escape = &raw[pos..];
                let count = match escape.as_bytes().get(1) {
                    Some(b'u') if escape.len() >= 6 => {
                        let bytes = &escape.as_bytes()[2..6];
                        let Some(code) = std::str::from_utf8(bytes)
                            .ok()
                            .and_then(|s| u16::from_str_radix(s, 16).ok())
                        else {
                            break;
                        };
                        if (0xd800..=0xdbff).contains(&code) {
                            12
                        } else {
                            6
                        }
                    }
                    Some(b'u') | None => break,
                    _ => 2,
                };
                let Some(span) = escape.get(..count) else {
                    break;
                };
                let Ok(decoded) = serde_json::from_str::<String>(&format!("\"{span}\"")) else {
                    break;
                };
                let Some(ch) = decoded.chars().next() else {
                    break;
                };
                (ch, count)
            } else {
                (c, c.len_utf8())
            };
            out.push(ch);
            pos += size;
            self.count += 1;
        }
        self.cursor = Some(pos);
        out
    }
}

#[derive(Default)]
struct Sse {
    line: Vec<u8>,
    event: String,
    raw: String,
    speech: SpeechReader,
    stopped: bool,
    done: bool,
    wire_bytes: usize,
}

impl Sse {
    fn push(&mut self, bytes: &[u8], emit: &mut impl FnMut(DeltaKind, &str)) -> Result<(), String> {
        self.wire_bytes += bytes.len();
        if self.wire_bytes > 2 * 1024 * 1024 {
            return Err("云端回复太大".into());
        }
        for &b in bytes {
            if b != b'\n' {
                self.line.push(b);
                continue;
            }
            let line = std::str::from_utf8(&self.line)
                .map_err(|_| "云端回复编码无效")?
                .trim_end_matches('\r');
            if line.is_empty() {
                if !self.event.is_empty() {
                    let data = std::mem::take(&mut self.event);
                    self.frame(data.trim_end(), emit)?;
                }
            } else if let Some(data) = line.strip_prefix("data:") {
                self.event.push_str(data.strip_prefix(' ').unwrap_or(data));
                self.event.push('\n');
            }
            self.line.clear();
        }
        Ok(())
    }

    fn frame(&mut self, data: &str, emit: &mut impl FnMut(DeltaKind, &str)) -> Result<(), String> {
        if self.done {
            return Ok(());
        }
        if data == "[DONE]" {
            self.done = true;
            return Ok(());
        }
        let value: Value = serde_json::from_str(data).map_err(|_| "云端流式回复格式无效")?;
        if value.get("error").is_some() {
            return Err("云端生成中断，请重试".into());
        }
        let choice = &value["choices"][0];
        if let Some(reason) = choice["finish_reason"].as_str() {
            if reason != "stop" {
                return Err("云端回复未完整生成，请重试".into());
            }
            self.stopped = true;
        }
        let delta = &choice["delta"];
        if let Some(s) = delta["reasoning_content"]
            .as_str()
            .filter(|s| !s.is_empty())
        {
            emit(DeltaKind::Reasoning, s);
        }
        if let Some(s) = delta["content"].as_str() {
            if self.raw.len() + s.len() > MAX_REPLY_BYTES {
                return Err("云端回复太大".into());
            }
            self.raw.push_str(s);
            let speech = self.speech.update(&self.raw);
            if !speech.is_empty() {
                emit(DeltaKind::Speech, &speech);
            }
        }
        Ok(())
    }
}

pub(super) async fn receive(
    mut response: reqwest::Response,
    context: ReplyContext<'_>,
    mut emit: impl FnMut(DeltaKind, &str),
) -> Result<CompanionReply, String> {
    let mut sse = Sse::default();
    while !sse.done {
        let Some(chunk) = response.chunk().await.map_err(|e| {
            if e.is_timeout() {
                "云端模型响应超时"
            } else {
                "读取云端回复中断"
            }
        })?
        else {
            break;
        };
        sse.push(&chunk, &mut emit)?;
    }
    if !sse.done || !sse.stopped {
        return Err("云端回复中断，请重试".into());
    }
    parse_reply(&sse.raw, context)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handles_every_byte_boundary_unicode_surrogates_and_nested_speech() {
        let mut raw = Sse::default();
        let mut spoken = String::new();
        let mut thoughts = String::new();
        let mut emit = |kind, part: &str| match kind {
            DeltaKind::Speech => spoken.push_str(part),
            DeltaKind::Reasoning => thoughts.push_str(part),
        };
        for fragment in [
            r#"{"speech":"#,
            r#"" 小黑"#,
            r#"\n\uD83D"#,
            r#"\uDE00\"好\"","#,
            r#""action":{"speech":"private"}}"#,
        ] {
            let data = json!({"choices":[{"delta":{"content":fragment,"reasoning_content":"思"}}]});
            let frame = format!(": ping\r\n\r\ndata: {data}\r\n\r\n");
            for byte in frame.bytes() {
                raw.push(&[byte], &mut emit).unwrap();
            }
        }
        assert_eq!(spoken, " 小黑\n😀\"好\"");
        assert_eq!(thoughts, "思思思思思");
        assert!(!raw.done);
    }

    #[test]
    fn partial_json_cannot_complete_and_non_speech_does_not_leak() {
        let mut reader = SpeechReader::default();
        assert_eq!(reader.update(r#"{"action":{"speech":"secret"}}"#), "");
        let mut raw = Sse::default();
        assert!(raw
            .frame(
                r#"{"choices":[{"finish_reason":"length"}]}"#,
                &mut |_, _| {}
            )
            .is_err());
    }
}
