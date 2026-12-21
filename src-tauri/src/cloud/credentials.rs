fn validate_name(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name.len() > 64
        || !name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    {
        return Err("凭据名称无效".into());
    }
    Ok(())
}

#[cfg(windows)]
mod platform {
    use super::validate_name;
    use windows::{
        core::{PCWSTR, PWSTR},
        Win32::{
            Foundation::ERROR_NOT_FOUND,
            Security::Credentials::{
                CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW,
                CRED_MAX_CREDENTIAL_BLOB_SIZE, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
            },
        },
    };

    fn target(name: &str) -> Result<Vec<u16>, String> {
        validate_name(name)?;
        Ok(format!("ProjectXiaohei/{name}\0").encode_utf16().collect())
    }

    pub fn load_credential(name: &str) -> Result<Option<String>, String> {
        let target = target(name)?;
        let mut item = std::ptr::null_mut();
        let result = unsafe { CredReadW(PCWSTR(target.as_ptr()), CRED_TYPE_GENERIC, 0, &mut item) };
        if let Err(error) = result {
            return if error.code() == ERROR_NOT_FOUND.to_hresult() {
                Ok(None)
            } else {
                Err("读不到保存的 API Key，请重新填写".into())
            };
        }
        if item.is_null() {
            return Err("读不到保存的 API Key，请重新填写".into());
        }
        // CredReadW owns this memory until CredFree, including the data buffer.
        let value = unsafe {
            let result = if (*item).CredentialBlobSize == 0 || (*item).CredentialBlob.is_null() {
                Ok(None)
            } else {
                let bytes = std::slice::from_raw_parts(
                    (*item).CredentialBlob,
                    (*item).CredentialBlobSize as usize,
                );
                std::str::from_utf8(bytes)
                    .map(|text| Some(text.to_owned()))
                    .map_err(|_| "保存的 API Key 读不出来，请重新填写".to_string())
            };
            CredFree(item.cast());
            result
        };
        value
    }

    pub fn save_credential(name: &str, value: &str) -> Result<(), String> {
        if value.is_empty()
            || value.len() > CRED_MAX_CREDENTIAL_BLOB_SIZE as usize
            || value.bytes().any(|byte| byte.is_ascii_control())
        {
            return Err("API Key 不对：可能是空的、太长，或者带了看不见的字符".into());
        }
        let mut target = target(name)?;
        let mut user: Vec<u16> = "Project Xiaohei\0".encode_utf16().collect();
        let mut secret = value.as_bytes().to_vec();
        let credential = CREDENTIALW {
            Type: CRED_TYPE_GENERIC,
            TargetName: PWSTR(target.as_mut_ptr()),
            CredentialBlobSize: secret.len() as u32,
            CredentialBlob: secret.as_mut_ptr(),
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            UserName: PWSTR(user.as_mut_ptr()),
            ..CREDENTIALW::default()
        };
        unsafe { CredWriteW(&credential, 0) }.map_err(|_| "API Key 没能保存到 Windows，请重试".into())
    }

    pub fn delete_credential(name: &str) -> Result<(), String> {
        let target = target(name)?;
        match unsafe { CredDeleteW(PCWSTR(target.as_ptr()), CRED_TYPE_GENERIC, 0) } {
            Ok(()) => Ok(()),
            Err(error) if error.code() == ERROR_NOT_FOUND.to_hresult() => Ok(()),
            Err(_) => Err("没能清除保存的 API Key，请重试".into()),
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use super::validate_name;

    pub fn load_credential(name: &str) -> Result<Option<String>, String> {
        validate_name(name)?;
        Ok(None)
    }

    pub fn save_credential(name: &str, _value: &str) -> Result<(), String> {
        validate_name(name)?;
        Err("保存 API Key 目前只支持 Windows".into())
    }

    pub fn delete_credential(name: &str) -> Result<(), String> {
        validate_name(name)
    }
}

pub use platform::{delete_credential, load_credential, save_credential};
