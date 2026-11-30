//! cerebriline-hub-service: the Windows service host for the Cerebriline hub
//! (PLAN-messaging-gateway, "Windows: the CerebrilineHub service").
//!
//!   cerebriline-hub-service                      run under the SCM
//!   cerebriline-hub-service install --sid S-1-… [--auto]   (elevated)
//!   cerebriline-hub-service uninstall            (elevated)
//!   cerebriline-hub-service start|stop|status    (the user, no elevation)

mod backoff;
mod cmdline;
mod config;
mod envblock;
#[cfg(windows)]
mod win;

#[cfg(windows)]
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let flag = |name: &str| args.iter().any(|a| a == name);
    let value = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned();
    let result = match args.first().map(String::as_str) {
        None => win::service::dispatch()
            .map_err(|e| format!("not started by the service manager ({e}); install it with `install`")),
        Some("install") => match value("--sid") {
            Some(sid) => win::install::install(flag("--auto"), &sid),
            None => Err("install needs --sid <the user's SID>".into()),
        },
        Some("uninstall") => win::install::uninstall(),
        Some(verb @ ("start" | "stop" | "status")) => win::install::control(verb),
        Some(other) => Err(format!("unknown command {other}")),
    };
    if let Err(e) = result {
        eprintln!("{e}");
        std::process::exit(1);
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("cerebriline-hub-service runs on Windows; Linux and macOS use a systemd unit or a LaunchDaemon.");
    std::process::exit(1);
}
