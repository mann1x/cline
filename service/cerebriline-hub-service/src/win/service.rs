//! The service: started by the SCM as LocalSystem, it logs the user on (S4U),
//! runs the hub as that user inside a job, restarts it with backoff when it
//! exits, and on stop or shutdown drains it before ending it.

use super::job::Job;
use super::log::{here, log};
use super::session::UserSession;
use crate::backoff::Backoff;
use crate::config::ServiceConfig;
use std::ffi::OsString;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};
use windows_service::service::{
    ServiceControl, ServiceControlAccept, ServiceExitCode, ServiceState, ServiceStatus, ServiceType,
};
use windows_service::service_control_handler::{self, ServiceControlHandlerResult, ServiceStatusHandle};
use windows_service::{define_windows_service, service_dispatcher};

pub const NAME: &str = "CerebrilineHub";

define_windows_service!(ffi_service_main, service_main);

pub fn dispatch() -> Result<(), String> {
    service_dispatcher::start(NAME, ffi_service_main).map_err(|e| e.to_string())
}

struct Status {
    handle: ServiceStatusHandle,
    checkpoint: u32,
}

impl Status {
    fn set(&mut self, state: ServiceState, wait: Duration) {
        let accept = if state == ServiceState::Running {
            ServiceControlAccept::STOP | ServiceControlAccept::PRESHUTDOWN
        } else {
            ServiceControlAccept::empty()
        };
        self.checkpoint = if matches!(state, ServiceState::Running | ServiceState::Stopped) { 0 } else { self.checkpoint + 1 };
        let _ = self.handle.set_service_status(ServiceStatus {
            service_type: ServiceType::OWN_PROCESS,
            current_state: state,
            controls_accepted: accept,
            exit_code: ServiceExitCode::Win32(0),
            checkpoint: self.checkpoint,
            wait_hint: wait,
            process_id: None,
        });
    }
}

fn service_main(_args: Vec<OsString>) {
    let (tx, rx) = mpsc::channel();
    let handler = move |control| match control {
        ServiceControl::Stop | ServiceControl::Preshutdown | ServiceControl::Shutdown => {
            log(&format!("{control:?} received: draining the hub"));
            let _ = tx.send(());
            ServiceControlHandlerResult::NoError
        }
        ServiceControl::Interrogate => ServiceControlHandlerResult::NoError,
        _ => ServiceControlHandlerResult::NotImplemented,
    };
    let handle = match service_control_handler::register(NAME, handler) {
        Ok(h) => h,
        Err(e) => {
            log(&format!("register failed: {e}"));
            return;
        }
    };
    let mut status = Status { handle, checkpoint: 0 };
    status.set(ServiceState::StartPending, Duration::from_secs(30));
    status.set(ServiceState::Running, Duration::ZERO);
    if let Err(e) = supervise(&rx, &mut status) {
        log(&format!("stopped on error: {e}"));
    }
    status.set(ServiceState::Stopped, Duration::ZERO);
    log("stopped");
}

fn load_config() -> Result<ServiceConfig, String> {
    let path = here().join("service.json");
    let text = std::fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    ServiceConfig::parse(&text)
}

/// Waits `d`, or less when a stop arrives; true when it did.
fn stop_within(rx: &Receiver<()>, d: Duration) -> bool {
    !matches!(rx.recv_timeout(d), Err(RecvTimeoutError::Timeout))
}

fn supervise(rx: &Receiver<()>, status: &mut Status) -> Result<(), String> {
    let mut backoff = Backoff::new();
    loop {
        // Read at every start: a changed service.json needs a restart only.
        let config = match load_config() {
            Ok(c) => c,
            Err(e) => {
                log(&format!("cannot start the hub: {e}"));
                if stop_within(rx, backoff.after_run(Duration::ZERO)) {
                    return Ok(());
                }
                continue;
            }
        };
        let session = match UserSession::logon(&config.user, &config.domain) {
            Ok(s) => s,
            Err(e) => {
                log(&format!("logon failed: {e}"));
                if stop_within(rx, backoff.after_run(Duration::ZERO)) {
                    return Ok(());
                }
                continue;
            }
        };
        let job = Job::new()?;
        let hub_log = config
            .hub_log
            .clone()
            .unwrap_or_else(|| here().join("hub.log").display().to_string());
        let started = Instant::now();
        let child = match session.spawn(&config.command, &config.cwd, &config.hub_overrides(), Some(&job), Some(&hub_log)) {
            Ok(c) => c,
            Err(e) => {
                log(&format!("hub did not start: {e}"));
                if stop_within(rx, backoff.after_run(Duration::ZERO)) {
                    return Ok(());
                }
                continue;
            }
        };
        log(&format!(
            "hub started as {}\\{} (pid {}, {} token)",
            config.domain,
            config.user,
            child.pid,
            match (session.filtered_from_elevated, super::session::LAST_FILTER.load(std::sync::atomic::Ordering::Relaxed)) {
                (false, _) => "a standard",
                (true, 1) => "the linked standard",
                _ => "a restricted (filtered from elevated)",
            }
        ));
        loop {
            if child.wait(0) {
                break;
            }
            if stop_within(rx, Duration::from_millis(500)) {
                drain(&config, &session, &child, &job, status);
                return Ok(());
            }
        }
        let lasted = started.elapsed();
        let wait = backoff.after_run(lasted);
        log(&format!(
            "hub exited with {} after {}s; restarting in {}s",
            child.exit_code(),
            lasted.as_secs(),
            wait.as_secs()
        ));
        drop(job); // ends anything it left behind
        if stop_within(rx, wait) {
            return Ok(());
        }
    }
}

/// The stop commands as the user (drain, then stop), then the hub gets
/// `stop_timeout_secs` to exit before its job is ended.
fn drain(config: &ServiceConfig, session: &UserSession, child: &super::session::Child, job: &Job, status: &mut Status) {
    let deadline = Instant::now() + Duration::from_secs(config.stop_timeout_secs);
    let hub_log = config.hub_log.clone().unwrap_or_else(|| here().join("hub.log").display().to_string());
    for command in &config.stop_commands {
        status.set(ServiceState::StopPending, Duration::from_secs(35));
        log(&format!("stop command: {}", command[1..].join(" ")));
        match session.spawn(command, &config.cwd, &config.env, None, Some(&hub_log)) {
            Ok(c) => {
                if c.wait(30_000) {
                    log(&format!("stop command exited with {}", c.exit_code()));
                } else {
                    log(&format!("stop command {} still running after 30s", command.join(" ")));
                }
            }
            Err(e) => log(&format!("stop command failed: {e}")),
        }
    }
    while Instant::now() < deadline {
        status.set(ServiceState::StopPending, Duration::from_secs(10));
        if child.wait(5_000) {
            log(&format!("hub exited with {} after the drain", child.exit_code()));
            job.terminate();
            return;
        }
    }
    log("hub still running at the stop timeout: ending it");
    job.terminate();
}
