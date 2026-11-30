//! `install` and `uninstall`, run elevated once (one UAC prompt). Install
//! registers the service as LocalSystem, lets the user's account start, stop
//! and query it without elevation (its DACL), and asks the SCM to restart it
//! if it crashes. Run again, it updates the start type.

use super::log::here;
use super::service::NAME;
use std::ffi::OsString;
use std::process::Command;
use std::time::Duration;
use windows_service::service::*;
use windows_service::service_manager::{ServiceManager, ServiceManagerAccess};

pub fn install(auto_start: bool, user_sid: &str) -> Result<(), String> {
    let manager = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT | ServiceManagerAccess::CREATE_SERVICE)
        .map_err(|e| format!("open the service manager (run elevated): {e}"))?;
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let info = ServiceInfo {
        name: OsString::from(NAME),
        display_name: OsString::from("Cerebriline Hub"),
        service_type: ServiceType::OWN_PROCESS,
        start_type: if auto_start { ServiceStartType::AutoStart } else { ServiceStartType::OnDemand },
        error_control: ServiceErrorControl::Normal,
        executable_path: exe,
        launch_arguments: vec![],
        dependencies: vec![],
        account_name: None, // LocalSystem
        account_password: None,
    };
    let access = ServiceAccess::QUERY_STATUS | ServiceAccess::CHANGE_CONFIG | ServiceAccess::START;
    let service = match manager.open_service(NAME, access) {
        Ok(existing) => {
            existing.change_config(&info).map_err(|e| format!("update the service: {e}"))?;
            existing
        }
        Err(_) => manager.create_service(&info, access).map_err(|e| format!("create the service: {e}"))?,
    };
    service
        .set_description("Runs the Cerebriline hub as you: messaging connectors and background agent runs.")
        .map_err(|e| e.to_string())?;
    service.set_delayed_auto_start(auto_start).map_err(|e| e.to_string())?;
    service
        .update_failure_actions(ServiceFailureActions {
            reset_period: ServiceFailureResetPeriod::After(Duration::from_secs(86_400)),
            reboot_msg: None,
            command: None,
            actions: Some(vec![
                ServiceAction { action_type: ServiceActionType::Restart, delay: Duration::from_secs(5) },
                ServiceAction { action_type: ServiceActionType::Restart, delay: Duration::from_secs(30) },
                ServiceAction { action_type: ServiceActionType::Restart, delay: Duration::from_secs(120) },
            ]),
        })
        .map_err(|e| e.to_string())?;
    grant_user_control(user_sid)?;
    println!(
        "installed {NAME} ({}), host {}",
        if auto_start { "automatic, delayed" } else { "manual" },
        here().display()
    );
    Ok(())
}

/// Start, stop, query and read for the user's account, so day-to-day control
/// needs no elevation.
fn grant_user_control(sid: &str) -> Result<(), String> {
    if !sid.starts_with("S-1-") || !sid.chars().all(|c| c.is_ascii_digit() || c == '-' || c == 'S') {
        return Err(format!("not a SID: {sid}"));
    }
    let out = Command::new("sc.exe").args(["sdshow", NAME]).output().map_err(|e| e.to_string())?;
    let sddl = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let ace = format!("(A;;RPWPLCLORC;;;{sid})");
    if sddl.contains(&ace) {
        return Ok(());
    }
    let Some(rest) = sddl.strip_prefix("D:") else {
        return Err(format!("unexpected service security descriptor: {sddl}"));
    };
    let updated = format!("D:{ace}{rest}");
    let status = Command::new("sc.exe").args(["sdset", NAME, &updated]).status().map_err(|e| e.to_string())?;
    if !status.success() {
        return Err(format!("sc sdset failed: {status}"));
    }
    Ok(())
}

pub fn uninstall() -> Result<(), String> {
    let manager = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT)
        .map_err(|e| e.to_string())?;
    let service = manager
        .open_service(NAME, ServiceAccess::QUERY_STATUS | ServiceAccess::STOP | ServiceAccess::DELETE)
        .map_err(|e| format!("open {NAME} (run elevated): {e}"))?;
    if service.query_status().map(|s| s.current_state != ServiceState::Stopped).unwrap_or(false) {
        let _ = service.stop();
        for _ in 0..120 {
            std::thread::sleep(Duration::from_secs(1));
            if service.query_status().map(|s| s.current_state == ServiceState::Stopped).unwrap_or(true) {
                break;
            }
        }
    }
    service.delete().map_err(|e| e.to_string())?;
    println!("removed {NAME}");
    Ok(())
}

pub fn control(verb: &str) -> Result<(), String> {
    let manager = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT)
        .map_err(|e| e.to_string())?;
    let service = manager
        .open_service(NAME, ServiceAccess::QUERY_STATUS | ServiceAccess::START | ServiceAccess::STOP)
        .map_err(|e| format!("open {NAME}: {e}"))?;
    match verb {
        "start" => service.start::<&str>(&[]).map_err(|e| e.to_string())?,
        "stop" => {
            service.stop().map_err(|e| e.to_string())?;
        }
        _ => {}
    }
    let state = service.query_status().map_err(|e| e.to_string())?.current_state;
    println!("{NAME}: {state:?}");
    Ok(())
}
