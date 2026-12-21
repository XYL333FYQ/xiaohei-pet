//! 全局快捷键文字的解析与规范化（纯逻辑，便于单测）。
//!
//! 设置页里快捷键是手填的文本框，可能写成 `ctrl + alt + k`、`Shift+Ctrl+Alt+K`、`Win+K`，
//! 甚至用中文输入法打出全角 `＋`。这里统一解析成插件的 `Shortcut`，比较是否同一个键时
//! 按真正的按键比较，存盘和展示用统一写法 `Ctrl+Alt+Shift+K`。
use std::str::FromStr;
use tauri_plugin_global_shortcut::{Modifiers, Shortcut};

const UNREADABLE: &str = "看不懂这个快捷键，请写成 Ctrl+Alt+Shift+字母 这样的格式";

/// 只认格式、不管修饰键的宽松解析。旧版本允许 `F9`、`Shift+F5` 这类组合，
/// 用户以前存下的这种自定义键在启动和改键时仍要能注册、取消，不能悄悄丢掉。
pub fn parse_saved(raw: &str) -> Result<Shortcut, String> {
    let text = raw.trim().replace('＋', "+");
    if text.is_empty() {
        return Err(UNREADABLE.into());
    }
    let mut tokens = Vec::new();
    for token in text.split('+') {
        let token = token.trim();
        if token.is_empty() {
            return Err(UNREADABLE.into());
        }
        let token = match token.to_ascii_uppercase().as_str() {
            "WIN" | "WINDOWS" | "META" => "Super",
            _ => token,
        };
        tokens.push(token);
    }
    Shortcut::from_str(&tokens.join("+")).map_err(|_| UNREADABLE.to_string())
}

/// 解析用户这次新填的快捷键。必须带 Ctrl、Alt 或 Win：只用 Shift 或不带修饰键的全局快捷键
/// 会把所有软件里的正常打字都吃掉（比如把单独的 A 设成快捷键后就打不出 A 了）。
pub fn parse(raw: &str) -> Result<Shortcut, String> {
    let shortcut = parse_saved(raw)?;
    if !shortcut
        .mods
        .intersects(Modifiers::CONTROL | Modifiers::ALT | Modifiers::SUPER)
    {
        return Err("全局快捷键至少要带 Ctrl、Alt 或 Win 中的一个，不然会挡住正常打字".into());
    }
    Ok(shortcut)
}

/// 统一写法：修饰键按 Ctrl、Alt、Shift、Win 排，字母和数字去掉 `Key`/`Digit` 前缀。
pub fn display(shortcut: &Shortcut) -> String {
    let mut parts: Vec<String> = Vec::new();
    for (flag, name) in [
        (Modifiers::CONTROL, "Ctrl"),
        (Modifiers::ALT, "Alt"),
        (Modifiers::SHIFT, "Shift"),
        (Modifiers::SUPER, "Win"),
    ] {
        if shortcut.mods.contains(flag) {
            parts.push(name.into());
        }
    }
    let key = shortcut.key.to_string();
    let short = key
        .strip_prefix("Key")
        .or_else(|| key.strip_prefix("Digit"))
        .filter(|rest| rest.chars().count() == 1)
        .map(str::to_owned)
        .unwrap_or(key);
    parts.push(short);
    parts.join("+")
}

/// 解析并换成统一写法（单测用；运行时由 `bind` 返回 `display` 的结果）。
#[cfg(test)]
pub fn normalize(raw: &str) -> Result<String, String> {
    parse(raw).map(|s| display(&s))
}

/// 两段文字是不是同一个按键组合（顺序、大小写、别名不同也算同一个）。
/// 解析不了的退回按文字比较。
pub fn same(a: &str, b: &str) -> bool {
    match (parse_saved(a), parse_saved(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => a.trim().eq_ignore_ascii_case(b.trim()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn different_spellings_of_one_combo_are_the_same_key() {
        assert!(same("Ctrl+Alt+Shift+H", "shift+ctrl+alt+h"));
        assert!(same("Ctrl + Alt + K", "Control+Alt+KeyK"));
        assert!(same("Ctrl＋Alt＋K", "Ctrl+Alt+K"));
        assert!(same("Win+Alt+1", "Super+Alt+Digit1"));
        assert!(!same("Ctrl+Alt+K", "Ctrl+Alt+Shift+K"));
        assert_eq!(normalize("shift+ctrl+alt+h").unwrap(), "Ctrl+Alt+Shift+H");
        assert_eq!(normalize("alt+win+5").unwrap(), "Alt+Win+5");
        assert_eq!(normalize("ctrl+alt+f5").unwrap(), "Ctrl+Alt+F5");
    }

    #[test]
    fn normalized_text_parses_back_to_the_same_key() {
        for raw in [
            "Ctrl+Alt+Shift+H",
            "ctrl+alt+space",
            "Ctrl+Alt+ArrowUp",
            "Ctrl+Alt+`",
            "Ctrl+Shift+F12",
            "Win+Shift+0",
            "Alt+Numpad1",
        ] {
            let once = normalize(raw).unwrap_or_else(|e| panic!("{raw}: {e}"));
            assert_eq!(normalize(&once).as_deref(), Ok(once.as_str()), "{raw}");
            assert!(same(raw, &once), "{raw} -> {once}");
        }
    }

    #[test]
    fn keys_that_would_swallow_typing_or_cannot_be_read_are_refused() {
        for bad in [
            "A",
            "Shift+A",
            "F5",
            "",
            "  ",
            "Ctrl+",
            "Ctrl++K",
            "Ctrl+Alt",
            "Ctrl+Alt+好",
            "Ctrl+K+Alt",
        ] {
            let err = parse(bad)
                .err()
                .unwrap_or_else(|| panic!("{bad:?} 不该通过"));
            assert!(!err.is_empty() && !err.is_ascii(), "{bad:?}: {err}");
        }
    }

    #[test]
    fn keys_saved_by_older_versions_still_load_even_without_ctrl_alt_or_win() {
        // 旧版本能存下这些键；启动时得照样注册，改键时得能取消掉
        for old in ["F9", "Shift+F5", "shift + a"] {
            assert!(parse(old).is_err(), "{old:?} 新填时应被拒绝");
            assert!(parse_saved(old).is_ok(), "{old:?} 旧存档应能读");
        }
        assert!(same("F9", "f9"));
        assert!(same("Shift+F5", "shift+f5"));
        assert!(!same("F9", "Shift+F9"));
        assert!(parse_saved("Ctrl+K+Alt").is_err());
        assert!(parse_saved("").is_err());
    }
}
