use super::*;

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum DeltaKind {
    Speech,
    Reasoning,
}

fn find_top_level_speech_start(raw: &str) -> Option<usize> {
    let trimmed = raw.trim_start();
    let offset = raw.len() - trimmed.len();
    let content_offset = if let Some(rest) = trimmed.strip_prefix("```") {
        let after_lang = rest
            .strip_prefix("json")
            .or_else(|| rest.strip_prefix("JSON"))
            .unwrap_or(rest)
            .trim_start_matches(['\r', '\n']);
        raw.len() - after_lang.len()
    } else {
        offset
    };

    let bytes = raw.as_bytes();
    let mut i = content_offset;
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if bytes.get(i) != Some(&b'{') {
        return None;
    }
    i += 1;
    let mut depth: usize = 1;
    let mut expecting_key = true;

    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            return None;
        }
        let b = bytes[i];
        if depth == 1 && expecting_key && b == b'"' {
            let key_start = i + 1;
            i += 1;
            let mut escape = false;
            let mut key_end = None;
            while i < bytes.len() {
                let c = bytes[i];
                if escape {
                    escape = false;
                } else if c == b'\\' {
                    escape = true;
                } else if c == b'"' {
                    key_end = Some(i);
                    i += 1;
                    break;
                }
                i += 1;
            }
            let key_end = key_end?;
            let is_speech = &bytes[key_start..key_end] == b"speech";
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if bytes.get(i) != Some(&b':') {
                return None;
            }
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if is_speech && bytes.get(i) == Some(&b'"') {
                return Some(i + 1);
            }
            expecting_key = false;
            continue;
        }

        match b {
            b'"' => {
                i += 1;
                let mut escape = false;
                while i < bytes.len() {
                    let c = bytes[i];
                    if escape {
                        escape = false;
                    } else if c == b'\\' {
                        escape = true;
                    } else if c == b'"' {
                        i += 1;
                        break;
                    }
                    i += 1;
                }
            }
            b'{' | b'[' => {
                depth += 1;
                i += 1;
            }
            b'}' | b']' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return None;
                }
                i += 1;
            }
            b',' => {
                if depth == 1 {
                    expecting_key = true;
                }
                i += 1;
            }
            _ => {
                i += 1;
            }
        }
    }
    None
}

fn hex4(bytes: &[u8]) -> Option<u16> {
    if bytes.len() != 4 || !bytes.iter().all(u8::is_ascii_hexdigit) {
        return None;
    }
    u16::from_str_radix(std::str::from_utf8(bytes).ok()?, 16).ok()
}

/// 解出 `escape` 开头的一个 JSON 转义，返回字符和占用的字节数；还没收全时返回 None。
/// 落单的 UTF-16 代理（模型偶尔会把 emoji 切坏）按 U+FFFD 显示，不能卡住后面整段话的实时显示。
fn decode_escape(escape: &str) -> Option<(char, usize)> {
    let bytes = escape.as_bytes();
    match bytes.get(1)? {
        b'u' => {
            let code = hex4(bytes.get(2..6)?)?;
            if (0xdc00..=0xdfff).contains(&code) {
                return Some((char::REPLACEMENT_CHARACTER, 6));
            }
            if !(0xd800..=0xdbff).contains(&code) {
                return Some((char::from_u32(u32::from(code))?, 6));
            }
            let rest = &bytes[6..];
            if rest.len() < 6 {
                // 后半个代理可能还在路上：只要目前收到的部分还像 `\uDCxx` 就等等。
                let may_follow = rest.iter().enumerate().all(|(i, b)| match i {
                    0 => *b == b'\\',
                    1 => *b == b'u',
                    _ => b.is_ascii_hexdigit(),
                });
                return if may_follow {
                    None
                } else {
                    Some((char::REPLACEMENT_CHARACTER, 6))
                };
            }
            match (rest[0], rest[1], hex4(&rest[2..6])) {
                (b'\\', b'u', Some(low)) if (0xdc00..=0xdfff).contains(&low) => {
                    let pair =
                        0x10000 + ((u32::from(code) - 0xd800) << 10) + (u32::from(low) - 0xdc00);
                    Some((char::from_u32(pair)?, 12))
                }
                _ => Some((char::REPLACEMENT_CHARACTER, 6)),
            }
        }
        _ => {
            let span = escape.get(..2)?;
            let decoded = serde_json::from_str::<String>(&format!("\"{span}\"")).ok()?;
            Some((decoded.chars().next()?, 2))
        }
    }
}

// 仅实时提取最外层 "speech" 字段的流式文本，嵌套在 action 内部或其它字段的内容须等待完整 JSON 校验后才生效。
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
        } else if let Some(start) = find_top_level_speech_start(raw) {
            start
        } else {
            return String::new();
        };
        let mut out = String::new();
        while let Some(c) = raw[pos..].chars().next() {
            if self.count == 3800 || c == '"' || c.is_control() {
                self.finished = true;
                break;
            }
            let (ch, size) = if c == '\\' {
                match decode_escape(&raw[pos..]) {
                    Some(decoded) => decoded,
                    // 转义还没收全（或格式不对），等后面的数据。
                    None => break,
                }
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

/// 当完整 JSON 校验失败或流被中途截断时，从原始响应中抢救已经生成的 `"speech"` 文本。
pub(super) fn extract_salvaged_speech(raw: &str) -> Option<String> {
    let mut reader = SpeechReader::default();
    let top_level = reader.update(raw);
    if !top_level.trim().is_empty() {
        return Some(top_level);
    }
    // 若模型输出前后夹杂了前缀文本，截取自首个 '{' 起再尝试提取顶层 speech
    if let Some(brace_idx) = raw.find('{') {
        let mut slice_reader = SpeechReader::default();
        let sliced = slice_reader.update(&raw[brace_idx..]);
        if !sliced.trim().is_empty() {
            return Some(sliced);
        }
    }
    None
}

/// 流里的 error 帧、或者服务端忽略 stream 直接回的错误 JSON，把对方给的原因带给用户。
pub(super) fn error_detail(value: &Value) -> Option<String> {
    let error = value.get("error").filter(|e| !e.is_null())?;
    let detail = error
        .get("message")
        .and_then(Value::as_str)
        .or_else(|| error.as_str())
        .map(|s| sanitize_prompt_field(s, 120))
        .unwrap_or_default();
    Some(if detail.is_empty() {
        "回复生成到一半断了，请重试".into()
    } else {
        format!("模型那边出错了：{detail}")
    })
}

/// 不像 SSE 的正文最多留这么多，用来兜底“服务端不支持流式、直接回整段 JSON”
const MAX_PLAIN_BYTES: usize = 256 * 1024;

/// 思考过程也走这条流，而且一个字就是一帧（每帧约 300 字节），2 MB 在深度思考时会不够用
const MAX_WIRE_BYTES: usize = 16 * 1024 * 1024;

/// 话说到一半长度用完时，接在后面的说明
const CUT_SHORT: &str = "……（太长了，先说到这儿，想听后面的可以让我接着说）";

#[derive(Default)]
struct Sse {
    line: Vec<u8>,
    event: String,
    raw: String,
    speech: SpeechReader,
    speech_acc: String,
    salvaged_on_length: bool,
    /// 话没说完长度就用完了，`speech_acc` 就是最后要留下的话
    cut_short: bool,
    stopped: bool,
    done: bool,
    /// 收到过思考过程
    thought: bool,
    wire_bytes: usize,
    /// 收到过 `data:` 行，说明对方确实在按 SSE 回
    seen_data: bool,
    /// 还没见到 `data:` 之前的普通正文（可能是一整段 JSON）
    plain: String,
}

impl Sse {
    fn push(&mut self, bytes: &[u8], emit: &mut impl FnMut(DeltaKind, &str)) -> Result<(), String> {
        self.wire_bytes += bytes.len();
        if self.wire_bytes > MAX_WIRE_BYTES {
            return Err("模型的回复太长了，请重试".into());
        }
        for &b in bytes {
            if b != b'\n' {
                self.line.push(b);
                continue;
            }
            self.take_line(emit)?;
        }
        Ok(())
    }

    fn take_line(&mut self, emit: &mut impl FnMut(DeltaKind, &str)) -> Result<(), String> {
        let bytes = std::mem::take(&mut self.line);
        let line = std::str::from_utf8(&bytes)
            .map_err(|_| "模型的回复有乱码，请重试")?
            .trim_end_matches('\r');
        if line.is_empty() {
            if !self.event.is_empty() {
                let data = std::mem::take(&mut self.event);
                self.frame(data.trim_end(), emit)?;
            }
        } else if let Some(data) = line.strip_prefix("data:") {
            self.seen_data = true;
            self.event.push_str(data.strip_prefix(' ').unwrap_or(data));
            self.event.push('\n');
        } else if !self.seen_data
            && !line.starts_with(':')
            && self.plain.len() + line.len() < MAX_PLAIN_BYTES
        {
            self.plain.push_str(line);
            self.plain.push('\n');
        }
        self.line = bytes;
        self.line.clear();
        Ok(())
    }

    /// 连接结束：把没有换行收尾的最后一行、没有空行收尾的最后一帧补处理掉；
    /// 对方根本没按 SSE 回时，试着把整段正文当普通（非流式）回复解析。
    fn end(&mut self, emit: &mut impl FnMut(DeltaKind, &str)) -> Result<(), String> {
        if !self.line.is_empty() {
            self.take_line(emit)?;
        }
        if !self.event.is_empty() {
            let data = std::mem::take(&mut self.event);
            self.frame(data.trim_end(), emit)?;
        }
        if self.seen_data || self.plain.trim().is_empty() {
            return Ok(());
        }
        let Ok(value) = serde_json::from_str::<Value>(self.plain.trim()) else {
            return Ok(());
        };
        if let Some(err) = error_detail(&value) {
            return Err(err);
        }
        let choice = &value["choices"][0];
        if let Some(content) = choice["message"]["content"].as_str() {
            if content.len() > MAX_REPLY_BYTES {
                return Err("模型的回复太长了，请重试".into());
            }
            self.raw = content.to_owned();
            let speech = self.speech.update(&self.raw);
            if !speech.is_empty() {
                self.speech_acc.push_str(&speech);
                emit(DeltaKind::Speech, &speech);
            }
            self.stopped = true;
            self.done = true;
            if let Some(reason) = choice["finish_reason"].as_str() {
                self.finish(reason, emit)?;
            }
        }
        Ok(())
    }

    fn frame(&mut self, data: &str, emit: &mut impl FnMut(DeltaKind, &str)) -> Result<(), String> {
        // 有的中转服务用空的 `data:` 当保活
        if self.done || self.stopped || data.is_empty() {
            return Ok(());
        }
        if data == "[DONE]" {
            self.done = true;
            return Ok(());
        }
        let value: Value = serde_json::from_str(data).map_err(|_| "模型的回复看不懂，请重试")?;
        if let Some(err) = error_detail(&value) {
            return Err(err);
        }
        let choice = &value["choices"][0];
        let delta = &choice["delta"];
        if let Some(s) = delta["reasoning_content"]
            .as_str()
            .filter(|s| !s.is_empty())
        {
            self.thought = true;
            emit(DeltaKind::Reasoning, s);
        }
        if let Some(s) = delta["content"].as_str() {
            if self.raw.len() + s.len() > MAX_REPLY_BYTES {
                return Err("模型的回复太长了，请重试".into());
            }
            self.raw.push_str(s);
            let speech = self.speech.update(&self.raw);
            if !speech.is_empty() {
                self.speech_acc.push_str(&speech);
                emit(DeltaKind::Speech, &speech);
            }
        }
        if let Some(reason) = choice["finish_reason"].as_str() {
            self.finish(reason, emit)?;
        }
        Ok(())
    }

    fn finish(
        &mut self,
        reason: &str,
        emit: &mut impl FnMut(DeltaKind, &str),
    ) -> Result<(), String> {
        match reason {
            // 有的兼容服务每一帧都带一个空的 finish_reason，表示还没完
            "" => return Ok(()),
            "stop" | "eos" | "end_turn" | "stop_sequence" => {}
            "length" if !self.speech_acc.trim().is_empty() => {
                // 话已经在屏幕上了，别因为长度用完就整段换成一条报错
                self.salvaged_on_length = true;
                if !self.speech.finished {
                    self.speech.finished = true;
                    self.cut_short = true;
                    self.speech_acc.push_str(CUT_SHORT);
                    emit(DeltaKind::Speech, CUT_SHORT);
                }
            }
            // 没按 JSON 回、直接说人话的模型
            "length" if !self.raw.trim().is_empty() && !self.raw.contains('{') => {
                self.raw.push_str(CUT_SHORT);
            }
            "length" if self.thought => {
                return Err("小黑想得太久，还没来得及回答。可以关掉「深度思考」再发一次".into());
            }
            "content_filter" => {
                return Err("这句话被模型那边的安全检查拦下了，换个说法试试".into());
            }
            "insufficient_system_resource" => {
                return Err("模型那边现在太忙了，请过一会儿再试".into());
            }
            _ => return Err("回复没生成完，请重试".into()),
        }
        self.stopped = true;
        Ok(())
    }
}

pub(super) async fn receive(
    mut response: reqwest::Response,
    context: ReplyContext<'_>,
    mut emit: impl FnMut(DeltaKind, &str),
) -> Result<CompanionReply, String> {
    let mut sse = Sse::default();
    // 收到 finish_reason 就算生成完整：有的兼容服务不发 [DONE]，直接断开或者一直不关连接，
    // 再等下去只会把已经说完的话等成“超时”
    while !sse.done && !sse.stopped {
        let Some(chunk) = response.chunk().await.map_err(|e| {
            if e.is_timeout() {
                "模型回复超时了，请重试"
            } else {
                "回复传到一半断了，请重试"
            }
        })?
        else {
            break;
        };
        sse.push(&chunk, &mut emit)?;
    }
    if !sse.done && !sse.stopped {
        sse.end(&mut emit)?;
    }
    if !sse.stopped {
        return Err("回复传到一半断了，请重试".into());
    }
    let spoken = || CompanionReply {
        speech: Some(cap(sse.speech_acc.trim(), 3900)),
        ..Default::default()
    };
    if sse.cut_short {
        return Ok(spoken());
    }
    match parse_reply(&sse.raw, context) {
        Err(_) if sse.salvaged_on_length => Ok(spoken()),
        result => result,
    }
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
    fn lone_surrogate_escapes_do_not_freeze_live_speech() {
        let full = r#"{"speech":"坏\uD83D后面\uDE00还在\uD83D\uDE00!\uD83D"}"#;
        let expected = "坏\u{FFFD}后面\u{FFFD}还在😀!\u{FFFD}";
        // 不管数据在哪个字节断开，实时显示都要一路走到底。
        for split in (0..=full.len()).filter(|i| full.is_char_boundary(*i)) {
            let mut reader = SpeechReader::default();
            let mut spoken = reader.update(&full[..split]);
            spoken.push_str(&reader.update(full));
            assert_eq!(spoken, expected, "split at {split}");
            assert!(reader.finished);
        }
        let mut reader = SpeechReader::default();
        let mut spoken = String::new();
        for end in (0..=full.len()).filter(|i| full.is_char_boundary(*i)) {
            spoken.push_str(&reader.update(&full[..end]));
        }
        assert_eq!(spoken, expected);
        assert_eq!(decode_escape(r"\u00e9x"), Some(('é', 6)));
        assert_eq!(decode_escape(r"\uD83D\uDE"), None);
        assert_eq!(decode_escape(r"\u+123"), None);
    }

    #[test]
    fn streams_non_first_top_level_speech_and_salvages_completed_speech_on_length() {
        tauri::async_runtime::block_on(async {
            let c1 = json!({"choices":[{"delta":{"content":"```json\n{\"memories\":[],\"speech\":\"你好呀，" }}]});
            let c2 = json!({"choices":[{"delta":{"content":"这里是小黑！\",\"action\":{\"motion_plan\":{\"version\":2"},"finish_reason":"length"}]});
            let data = format!("data: {c1}\n\ndata: {c2}\n\ndata: [DONE]\n\n");
            let response = reqwest::Response::from(hyper::Response::new(data));
            let mut spoken = String::new();
            let reply = receive(response, ReplyContext::default(), |kind, part| {
                if matches!(kind, DeltaKind::Speech) {
                    spoken.push_str(part);
                }
            })
            .await
            .unwrap();
            assert_eq!(spoken, "你好呀，这里是小黑！");
            assert_eq!(reply.speech.as_deref(), Some("你好呀，这里是小黑！"));
            assert!(reply.action.is_none());
        });
    }

    fn run(body: &str) -> Result<CompanionReply, String> {
        let body = body.to_owned();
        tauri::async_runtime::block_on(async move {
            let response = reqwest::Response::from(hyper::Response::new(body));
            receive(response, ReplyContext::default(), |_, _| {}).await
        })
    }

    #[test]
    fn finished_stream_without_done_marker_or_trailing_blank_line_is_accepted() {
        // 有些兼容 OpenAI 的服务发完 finish_reason 就直接断开，不发 [DONE]，最后一行也可能没有空行
        let c1 = json!({"choices":[{"delta":{"content":"{\"speech\":\"好的\"}"}}]});
        let c2 = json!({"choices":[{"delta":{},"finish_reason":"stop"}]});
        let reply = run(&format!("data: {c1}\n\ndata: {c2}")).unwrap();
        assert_eq!(reply.speech.as_deref(), Some("好的"));
        // 没有 finish_reason 就断开仍然算中断
        assert!(run(&format!("data: {c1}\n\n")).is_err());
    }

    #[test]
    fn null_error_field_is_ignored_and_real_stream_errors_keep_the_reason() {
        let c1 = json!({"error":null,"choices":[{"delta":{"content":"{\"speech\":\"嗨\"}"},"finish_reason":"stop"}]});
        assert_eq!(
            run(&format!("data: {c1}\n\ndata: [DONE]\n\n"))
                .unwrap()
                .speech
                .as_deref(),
            Some("嗨")
        );
        let bad = json!({"error":{"message":"Rate limit reached for model"}});
        let err = run(&format!("data: {bad}\n\n")).err().unwrap();
        assert!(err.contains("Rate limit reached"), "{err}");
    }

    #[test]
    fn provider_that_ignores_stream_flag_still_gets_answered() {
        // 服务端不支持流式、直接回一整段 JSON（或 200 状态码里装着错误）时不要只报“中断”
        let whole = json!({"choices":[{"message":{"content":"{\"speech\":\"整段回复\"}"},"finish_reason":"stop"}]});
        assert_eq!(
            run(&whole.to_string()).unwrap().speech.as_deref(),
            Some("整段回复")
        );
        let pretty = serde_json::to_string_pretty(&whole).unwrap();
        assert_eq!(run(&pretty).unwrap().speech.as_deref(), Some("整段回复"));
        let error = json!({"error":{"message":"model not found: deepseek-chatt"}});
        let err = run(&error.to_string()).err().unwrap();
        assert!(err.contains("model not found"), "{err}");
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

    fn delta(content: &str) -> String {
        format!(
            "data: {}\n\n",
            json!({"choices":[{"index":0,"delta":{"content":content},"finish_reason":null}]})
        )
    }

    fn finish(reason: &str) -> String {
        format!(
            "data: {}\n\n",
            json!({"choices":[{"index":0,"delta":{"content":""},"finish_reason":reason}]})
        )
    }

    #[test]
    fn deepseek_keep_alive_empty_data_and_usage_tail_are_harmless() {
        let usage = json!({"choices":[],"usage":{"total_tokens":42}});
        let body = format!(
            ": keep-alive\n\n: keep-alive\n\ndata:\n\n{}{}data: {usage}\n\ndata: [DONE]\n\n",
            delta("{\"speech\":\"在呢\"}"),
            finish("stop"),
        );
        assert_eq!(run(&body).unwrap().speech.as_deref(), Some("在呢"));
        // usage 单独一帧、choices 为空，出现在 finish_reason 之前也一样
        let body = format!(
            "data: {usage}\n\n{}{}",
            delta("{\"speech\":\"在呢\"}"),
            finish("stop")
        );
        assert_eq!(run(&body).unwrap().speech.as_deref(), Some("在呢"));
        // DeepSeek 做不出合格 JSON 时会用空格顶替内容，finish_reason 仍是 stop
        let err = run(&format!("{}{}", delta("   \n  "), finish("stop"))).err();
        assert!(err.unwrap().contains("再试一次"));
    }

    #[test]
    fn finish_reasons_say_what_actually_happened() {
        let half = delta("{\"speech\":\"我先说一半");
        // 空的 finish_reason 不是结束；硅基流动等会用 eos
        let body = format!(
            "data: {}\n\n{}",
            json!({"choices":[{"delta":{"content":"{\"speech\":\"好"},"finish_reason":""}]}),
            format_args!("{}{}", delta("的\"}"), finish("eos")),
        );
        assert_eq!(run(&body).unwrap().speech.as_deref(), Some("好的"));
        for (reason, expected) in [
            ("content_filter", "安全检查"),
            ("insufficient_system_resource", "太忙"),
            ("aborted", "没生成完"),
        ] {
            let err = run(&format!("{half}{}", finish(reason))).err().unwrap();
            assert!(err.contains(expected), "{reason}: {err}");
        }
        // 长度用完：说出来的话留着，并说明没说完
        let speech = run(&format!("{half}{}", finish("length")))
            .unwrap()
            .speech
            .unwrap();
        assert!(
            speech.starts_with("我先说一半") && speech.contains("接着说"),
            "{speech}"
        );
        // 不按 JSON 回的模型也一样
        let speech = run(&format!("{}{}", delta("从前有座山"), finish("length")))
            .unwrap()
            .speech
            .unwrap();
        assert!(
            speech.starts_with("从前有座山") && speech.contains("接着说"),
            "{speech}"
        );
        // 全花在思考上，一个字都没说
        let thinking = json!({"choices":[{"delta":{"content":null,"reasoning_content":"嗯"},"finish_reason":null}]});
        let err = run(&format!("data: {thinking}\n\n{}", finish("length")))
            .err()
            .unwrap();
        assert!(err.contains("深度思考"), "{err}");
    }

    #[test]
    fn long_reasoning_does_not_hit_the_size_limit() {
        // 一个字一帧、每帧约 300 字节：以前思考超过约 7000 字就报“回复太长”
        let frame = format!(
            "data: {}\n\n",
            json!({"id":"x".repeat(200),"choices":[{"delta":{"content":null,"reasoning_content":"想"},"finish_reason":null}]})
        );
        let body = format!(
            "{}{}{}",
            frame.repeat(16_000),
            delta("{\"speech\":\"想好了\"}"),
            finish("stop")
        );
        assert!(body.len() > 4 * 1024 * 1024);
        assert_eq!(run(&body).unwrap().speech.as_deref(), Some("想好了"));
    }

    #[test]
    fn inline_think_block_is_never_spoken() {
        let body = format!(
            "{}{}{}",
            delta("<think>用户要 {JSON}，"),
            delta("我想想</think>\n{\"speech\":\"你好\"}"),
            finish("stop")
        );
        assert_eq!(run(&body).unwrap().speech.as_deref(), Some("你好"));
    }
}
