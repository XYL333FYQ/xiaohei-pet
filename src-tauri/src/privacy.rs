//! 哪些窗口小黑不看、不截、不把标题带给云端：密码管理器、隐私/无痕浏览、网银与支付页面。

const SENSITIVE_APPS: &[&str] = &[
    "1password",
    "bitwarden",
    "keepass",
    "keepassxc",
    "enpass",
    "lastpass",
    "dashlane",
    "authy",
    "roboform",
    "nordpass",
    "protonpass",
    // Proton Pass、Keeper 的可执行文件名里带空格
    "proton pass",
    "keeperpasswordmanager",
    "keeper password manager",
    "pwsafe",
    // Windows 自己弹出的输密码框（「Windows 安全中心」凭据窗口）
    "credentialuibroker",
];

const SENSITIVE_TITLES: &[&str] = &[
    // 隐私/无痕浏览：Edge、Chrome、Firefox、Brave/Opera 的中英文与繁体标题
    "inprivate",
    "incognito",
    "无痕",
    "無痕",
    "隐身模式",
    "隐身窗口",
    "隐私浏览",
    "隱私瀏覽",
    "私人浏览",
    "私密浏览",
    "私密瀏覽",
    "private browsing",
    "private window",
    "(private)",
    "シークレット",
    // 密码与凭据
    "密码管理器",
    "密碼管理",
    "凭据管理器",
    "憑證管理員",
    "credential manager",
    "1password",
    "bitwarden",
    "keepass",
    // 网银与支付
    "网上银行",
    "網上銀行",
    "网络银行",
    "網路銀行",
    "网银",
    "網銀",
    "个人银行",
    "企业银行",
    "internet banking",
    "online banking",
    "netbanking",
    "支付宝",
    "支付寶",
    "alipay",
    "微信支付",
    "paypal",
];

/// 统一成好比较的样子：全角英文数字和括号转半角，再全部转小写。
fn normalize(text: &str) -> String {
    text.chars()
        .map(|c| match c {
            '\u{ff01}'..='\u{ff5e}' => char::from_u32(c as u32 - 0xfee0).unwrap_or(c),
            '\u{3000}' => ' ',
            _ => c,
        })
        .flat_map(char::to_lowercase)
        .collect()
}

/// `app_or_exe` 可以是完整路径或应用名，只看文件名部分，免得用户名或文件夹名里碰巧有这些字被误判。
pub fn is_sensitive_window(app_or_exe: &str, title: &str) -> bool {
    let file = app_or_exe
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or(app_or_exe);
    let app = normalize(file);
    if SENSITIVE_APPS.iter().any(|name| app.contains(name)) {
        return true;
    }
    let title = normalize(title);
    SENSITIVE_TITLES.iter().any(|kw| title.contains(kw))
}

#[cfg(test)]
mod tests {
    use super::is_sensitive_window;

    #[test]
    fn redacts_password_managers_private_browsers_and_banking_windows() {
        assert!(is_sensitive_window("1Password.exe", "Vault"));
        assert!(is_sensitive_window("Bitwarden", "Unlocked"));
        assert!(is_sensitive_window("KeePassXC.exe", "Passwords.kdbx"));
        assert!(is_sensitive_window(
            r"C:\Program Files\KeePassXC\KeePassXC.exe",
            "Passwords.kdbx"
        ));
        assert!(is_sensitive_window("msedge.exe", "新建 InPrivate 标签页 - Microsoft Edge"));
        assert!(is_sensitive_window("chrome.exe", "无痕浏览窗口"));
        assert!(is_sensitive_window("explorer.exe", "Windows 凭据管理器"));
        assert!(is_sensitive_window("chrome.exe", "某银行个人网上银行登录"));
        assert!(is_sensitive_window("firefox.exe", "Mozilla Firefox Private Browsing"));
        assert!(is_sensitive_window("firefox.exe", "新标签页 — Mozilla Firefox 私密浏览"));
        assert!(is_sensitive_window("chrome.exe", "支付宝 - 网上支付 安全快速！"));
        assert!(is_sensitive_window("msedge.exe", "Log in to your PayPal account"));
    }

    #[test]
    fn title_matching_survives_case_full_width_and_traditional_chinese() {
        assert!(is_sensitive_window("chrome.exe", "新分頁 - Google Chrome（無痕模式）"));
        assert!(is_sensitive_window("chrome.exe", "New Tab - Google Chrome (INCOGNITO)"));
        assert!(is_sensitive_window("msedge.exe", "ＩｎＰｒｉｖａｔｅ － Microsoft Edge"));
        assert!(is_sensitive_window("chrome.exe", "Ｐａｙｐａｌ 登录"));
        assert!(is_sensitive_window("brave.exe", "New Tab - Brave (Private)"));
        assert!(is_sensitive_window("chrome.exe", "新しいタブ - Google Chrome (シークレット)"));
        assert!(is_sensitive_window("chrome.exe", "某銀行 網路銀行"));
        assert!(is_sensitive_window(
            r"C:\Users\me\AppData\Local\Programs\Proton Pass\Proton Pass.exe",
            "Proton Pass"
        ));
        assert!(is_sensitive_window(
            r"C:\Windows\System32\CredentialUIBroker.exe",
            "Windows 安全中心"
        ));
    }

    #[test]
    fn allows_ordinary_workspace_and_coding_windows() {
        assert!(!is_sensitive_window(
            "Code.exe",
            "petDirector.ts - xiaohei-pet - Visual Studio Code"
        ));
        assert!(!is_sensitive_window("explorer.exe", "工作区文件管理器"));
        // 只看文件名：文件夹或用户名里带这些字不算
        assert!(!is_sensitive_window(r"C:\Users\authy\AppData\Local\app\notepad.exe", "笔记"));
        assert!(!is_sensitive_window(r"D:\keepass-backup\Code.exe", "README.md"));
        assert!(!is_sensitive_window("chrome.exe", "Privacy Policy - Google Chrome"));
    }
}
