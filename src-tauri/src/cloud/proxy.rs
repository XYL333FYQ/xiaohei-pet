//! 跟随 Windows 的系统代理。
//!
//! reqwest 只开了 rustls-tls，读系统代理的 `system-proxy` 没编进来：浏览器能上的模型网站，
//! 小黑却连不上。这里在每次建立连接时读一次系统设置，代理软件开关后不用重启小黑。

/// 从「Internet 选项」里的 ProxyServer 取出访问 https 要用的代理。
/// 两种写法都有：`127.0.0.1:7890`，或 `http=127.0.0.1:7890;https=127.0.0.1:7890;socks=…`。
#[cfg(any(windows, test))]
fn https_proxy(server: &str) -> Option<String> {
    let entry = if server.contains('=') {
        server.split(';').find_map(|part| {
            let (scheme, address) = part.split_once('=')?;
            scheme
                .trim()
                .eq_ignore_ascii_case("https")
                .then(|| address.trim())
        })?
    } else {
        server.split(';').next()?.trim()
    };
    if entry.is_empty() {
        return None;
    }
    if entry.contains("://") {
        // 没编进 socks 支持，遇到就当没设，直接连
        return entry.starts_with("http").then(|| entry.to_owned());
    }
    Some(format!("http://{entry}"))
}

#[cfg(any(windows, test))]
fn wildcard(pattern: &str, host: &str) -> bool {
    let mut parts = pattern.split('*');
    let Some(mut rest) = parts.next().and_then(|first| host.strip_prefix(first)) else {
        return false;
    };
    let mut tail = None;
    for part in parts {
        if let Some(middle) = tail.replace(part) {
            let Some(at) = rest.find(middle) else {
                return false;
            };
            rest = &rest[at + middle.len()..];
        }
    }
    tail.map_or_else(|| rest.is_empty(), |last| rest.ends_with(last))
}

/// 「不使用代理」名单（ProxyOverride）：分号隔开，可以带 `*`，`<local>` 指不带点的主机名。
#[cfg(any(windows, test))]
fn bypassed(overrides: &str, host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    overrides
        .split(';')
        .map(|rule| rule.trim().to_ascii_lowercase())
        .filter(|rule| !rule.is_empty())
        .any(|rule| {
            if rule == "<local>" {
                return !host.contains('.');
            }
            wildcard(rule.trim_start_matches("https://"), &host)
        })
}

#[cfg(windows)]
mod registry {
    use windows::{
        core::{w, PCWSTR},
        Win32::System::Registry::{
            RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD, RRF_RT_REG_SZ,
        },
    };

    const SETTINGS: PCWSTR = w!("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings");

    fn text(name: PCWSTR) -> Option<String> {
        let mut buffer = vec![0u16; 8192];
        let mut bytes = (buffer.len() * 2) as u32;
        let result = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                SETTINGS,
                name,
                RRF_RT_REG_SZ,
                None,
                Some(buffer.as_mut_ptr().cast()),
                Some(&mut bytes),
            )
        };
        result.ok().ok()?;
        let end = buffer.iter().position(|c| *c == 0)?;
        Some(String::from_utf16_lossy(&buffer[..end]))
    }

    /// 系统代理开着时返回（代理服务器，不使用代理的名单）。
    pub fn read() -> Option<(String, String)> {
        let mut enabled = 0u32;
        let mut bytes = std::mem::size_of::<u32>() as u32;
        let result = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                SETTINGS,
                w!("ProxyEnable"),
                RRF_RT_REG_DWORD,
                None,
                Some(std::ptr::from_mut(&mut enabled).cast()),
                Some(&mut bytes),
            )
        };
        result.ok().ok()?;
        if enabled == 0 {
            return None;
        }
        Some((
            text(w!("ProxyServer"))?,
            text(w!("ProxyOverride")).unwrap_or_default(),
        ))
    }
}

/// 让这个客户端跟随 Windows 的系统代理。环境变量里写了代理时照旧用环境变量（reqwest 自带）。
#[cfg(windows)]
pub(crate) fn follow_system_proxy(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    let from_env = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]
        .iter()
        .any(|name| std::env::var_os(name).is_some_and(|v| !v.is_empty()));
    if from_env {
        return builder;
    }
    builder.proxy(reqwest::Proxy::custom(|url| -> Option<String> {
        // http:// 只允许本机地址（Ollama 之类），永远直连
        if url.scheme() != "https" {
            return None;
        }
        let host = url.host_str()?;
        if matches!(host, "localhost" | "127.0.0.1" | "[::1]") {
            return None;
        }
        let (server, overrides) = registry::read()?;
        if bypassed(&overrides, host) {
            return None;
        }
        https_proxy(&server)
    }))
}

#[cfg(not(windows))]
pub(crate) fn follow_system_proxy(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    builder
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_both_windows_proxy_formats() {
        assert_eq!(
            https_proxy("127.0.0.1:7890").as_deref(),
            Some("http://127.0.0.1:7890")
        );
        assert_eq!(
            https_proxy("http=127.0.0.1:1;https=127.0.0.1:2;socks=127.0.0.1:3").as_deref(),
            Some("http://127.0.0.1:2")
        );
        assert_eq!(
            https_proxy("http://127.0.0.1:7890").as_deref(),
            Some("http://127.0.0.1:7890")
        );
        // 只有 socks、或者是空的：当没设，直接连
        assert_eq!(https_proxy("socks=127.0.0.1:1080"), None);
        assert_eq!(https_proxy("socks5://127.0.0.1:1080"), None);
        assert_eq!(https_proxy("  "), None);
    }

    #[test]
    fn honours_the_bypass_list() {
        let list = "localhost;127.*;*.corp.example;api.deepseek.com;<local>";
        assert!(bypassed(list, "127.0.0.1"));
        assert!(bypassed(list, "API.deepseek.com"));
        assert!(bypassed(list, "llm.corp.example"));
        assert!(bypassed(list, "intranet"));
        assert!(!bypassed(list, "openrouter.ai"));
        assert!(!bypassed(list, "corp.example.evil.com"));
        assert!(!bypassed("", "openrouter.ai"));
        assert!(wildcard("a*b*c", "a1b2c") && !wildcard("a*b*c", "a1c"));
        assert!(wildcard("*", "anything") && !wildcard("abc", "abcd"));
    }
}
