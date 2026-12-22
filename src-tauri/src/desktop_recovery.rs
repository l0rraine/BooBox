//! Desktop startup recovery for a Windows WebView2 constraint.
//!
//! WebView2 does not support a host that runs with an enabled Administrators
//! token. On such a token WebView2 may start its browser process at a lower
//! integrity and fail to attach it with E_ACCESSDENIED (0x80070005). BooBox is
//! a reader and does not need administrator privileges, so when it is started
//! elevated we relaunch the same executable with a reduced, non-admin token
//! via the in-box `runas /trustlevel` tool and let the original process exit.

#[cfg(target_os = "windows")]
pub fn relaunch_unelevated_if_needed() -> bool {
    if unsafe { windows_sys::Win32::UI::Shell::IsUserAnAdmin() } == 0 {
        return false;
    }

    let exe = match std::env::current_exe() {
        Ok(exe) => exe,
        Err(error) => {
            show_startup_error(&format!(
                "栖页无法确定自身程序位置，不能切换到普通权限启动。\n\n{error}"
            ));
            return true;
        }
    };
    let mut command = std::process::Command::new("runas.exe");
    command.arg("/trustlevel:0x20000").arg(&exe);
    if let Some(parent) = exe.parent() {
        command.current_dir(parent);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // runas.exe is a console program; the reader is a GUI program.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    match command.status() {
        Ok(status) if status.success() => true,
        Ok(status) => {
            show_startup_error(&format!(
                "栖页被以管理员身份启动，但 WebView2 不支持这种启动方式。\n切换普通权限失败（runas 退出码 {}）。\n请关闭“用户账户控制”的“从不通知”，注销或重启后再打开栖页。",
                status.code().unwrap_or(-1)
            ));
            true
        }
        Err(error) => {
            show_startup_error(&format!(
                "栖页被以管理员身份启动，但 WebView2 不支持这种启动方式。\n自动以普通权限重启失败：{error}\n请关闭“用户账户控制”的“从不通知”，注销或重启后再打开栖页。"
            ));
            true
        }
    }
}

#[cfg(target_os = "windows")]
fn show_startup_error(message: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
    let title: Vec<u16> = "栖页启动失败"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let text: Vec<u16> = message.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            title.as_ptr(),
            MB_OK | MB_ICONERROR,
        );
    }
}
