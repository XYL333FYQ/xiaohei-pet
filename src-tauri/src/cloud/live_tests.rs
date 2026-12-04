use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};

/// Opt-in network acceptance. Only synthetic text and an in-memory red image leave the machine.
#[test]
#[ignore = "uses the configured DeepSeek account"]
fn real_provider_streams_fast_thinking_and_a_synthetic_image() {
    let key = load_credential(CHAT_CREDENTIAL)
        .unwrap()
        .expect("请先配置 DeepSeek");
    let client = Client::builder()
        .timeout(Duration::from_secs(120))
        .build()
        .unwrap();
    let mut jpeg = Vec::new();
    let picture = image::RgbImage::from_pixel(128, 128, image::Rgb([240, 12, 20]));
    image::codecs::jpeg::JpegEncoder::new(&mut jpeg)
        .encode_image(&picture)
        .unwrap();
    let data = format!("data:image/jpeg;base64,{}", STANDARD.encode(&jpeg));
    tauri::async_runtime::block_on(async {
        for (case, deep, input, image) in [
            ("fast", false, "只回复「你好」。", None),
            ("deep", true, "算出17乘19，只回复阿拉伯数字。", None),
            (
                "vision",
                false,
                "图里主要是什么颜色？用一个中文颜色词回答。",
                Some(data),
            ),
        ] {
            let messages = vec![
                json!({"role":"system","content": SYSTEM}),
                user_message(input, image),
            ];
            let endpoint = completions_endpoint(DEFAULT_BASE_URL);
            let response = request_completion(
                &client,
                &endpoint,
                &key,
                &streaming_payload(DEFAULT_MODEL, messages, deep),
            )
            .await
            .unwrap();
            let mut spoken = String::new();
            let mut thoughts = 0;
            let began = Instant::now();
            let reply =
                stream::receive(response, ReplyContext::default(), |kind, part| match kind {
                    stream::DeltaKind::Speech => spoken.push_str(part),
                    stream::DeltaKind::Reasoning => thoughts += part.chars().count(),
                })
                .await
                .unwrap();
            assert!(
                !spoken.trim().is_empty(),
                "{case} produced no incremental speech"
            );
            assert_eq!(
                reply.speech.as_deref(),
                Some(spoken.trim()),
                "{case} text vs final"
            );
            if deep {
                assert!(thoughts > 0 && spoken.contains("323"));
            }
            if case == "vision" {
                assert!(spoken.contains('红'));
            }
            println!("{case} passed, {} ms after headers, {} visible characters, {thoughts} reasoning characters",began.elapsed().as_millis(),spoken.chars().count());
        }
    });
}
