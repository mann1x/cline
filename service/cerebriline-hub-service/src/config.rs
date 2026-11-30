//! `service.json`, beside the executable: what the service runs and as whom.
//!
//! The extension or the CLI writes it before `install`; the service reads it
//! at every start, so changing what runs needs a restart, not a reinstall.

use serde::Deserialize;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ServiceConfig {
    /// The account the hub runs as, logged on by S4U (no password).
    pub user: String,
    /// `.` for a local account, Microsoft-linked accounts included.
    #[serde(default = "default_domain")]
    pub domain: String,
    /// The hub, in the foreground: `cline.exe --cline-hub-daemon --cwd …`.
    pub command: Vec<String>,
    /// Working directory of the hub.
    pub cwd: String,
    /// Laid over the user's environment (a data dir override, …).
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Laid over `env` for the hub only, not the stop commands: the daemon
    /// marker (`CLINE_RUN_AS_HUB_DAEMON`) made each stop command boot as a
    /// second hub and refuse (pandorum, 2026-11-30).
    #[serde(default)]
    pub hub_env: BTreeMap<String, String>,
    /// Run as the user, in order, when the service stops: drain, then stop.
    #[serde(default)]
    pub stop_commands: Vec<Vec<String>>,
    /// How long the hub gets to exit after the stop commands, in seconds.
    #[serde(default = "default_stop_timeout")]
    pub stop_timeout_secs: u64,
    /// The hub's stdout and stderr; next to the executable when unset.
    #[serde(default)]
    pub hub_log: Option<String>,
}

fn default_domain() -> String {
    ".".to_string()
}

fn default_stop_timeout() -> u64 {
    60
}

impl ServiceConfig {
    /// The hub's environment overrides: `env`, then `hubEnv` over it.
    pub fn hub_overrides(&self) -> BTreeMap<String, String> {
        let mut all = self.env.clone();
        all.extend(self.hub_env.clone());
        all
    }

    pub fn parse(text: &str) -> Result<Self, String> {
        // Windows PowerShell 5.1 writes UTF-8 with a byte order mark.
        let text = text.strip_prefix('\u{feff}').unwrap_or(text);
        let config: ServiceConfig =
            serde_json::from_str(text).map_err(|e| format!("service.json: {e}"))?;
        config.validate()?;
        Ok(config)
    }

    fn validate(&self) -> Result<(), String> {
        if self.user.trim().is_empty() {
            return Err("service.json: `user` is empty".into());
        }
        if self.command.first().map_or(true, |exe| exe.trim().is_empty()) {
            return Err("service.json: `command` names no executable".into());
        }
        if self.cwd.trim().is_empty() {
            return Err("service.json: `cwd` is empty".into());
        }
        if let Some(i) = self.stop_commands.iter().position(|c| c.is_empty()) {
            return Err(format!("service.json: stop command {} is empty", i + 1));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_full_config_and_fills_defaults() {
        let config = ServiceConfig::parse(
            r#"{
                "user": "manni",
                "command": ["C:\\cline\\cline.exe", "--cline-hub-daemon", "--cwd", "C:\\ws"],
                "cwd": "C:\\ws",
                "env": {"CEREBRILINE_DIR": "C:\\data"},
                "stopCommands": [["C:\\cline\\cline.exe", "hub", "drain"]]
            }"#,
        )
        .unwrap();
        assert_eq!(config.domain, ".");
        assert_eq!(config.stop_timeout_secs, 60);
        assert_eq!(config.env["CEREBRILINE_DIR"], "C:\\data");
        assert_eq!(config.stop_commands.len(), 1);
        assert_eq!(config.hub_log, None);
        assert!(config.hub_env.is_empty());
    }

    #[test]
    fn keeps_hub_only_variables_from_the_stop_commands() {
        let config = ServiceConfig::parse(
            r#"{"user":"u","command":["x"],"cwd":"c","env":{"A":"1","B":"env"},"hubEnv":{"B":"hub","CLINE_RUN_AS_HUB_DAEMON":"1"}}"#,
        )
        .unwrap();
        let hub = config.hub_overrides();
        assert_eq!(hub["A"], "1");
        assert_eq!(hub["B"], "hub");
        assert_eq!(hub["CLINE_RUN_AS_HUB_DAEMON"], "1");
        assert!(!config.env.contains_key("CLINE_RUN_AS_HUB_DAEMON"));
    }

    #[test]
    fn reads_a_file_with_a_byte_order_mark() {
        assert!(ServiceConfig::parse("\u{feff}{\"user\":\"u\",\"command\":[\"x\"],\"cwd\":\"c\"}").is_ok());
    }

    #[test]
    fn refuses_what_cannot_run() {
        let base = |extra: &str| format!(r#"{{"user":"u","command":["x.exe"],"cwd":"C:\\",{extra}}}"#);
        assert!(ServiceConfig::parse(&base(r#""stopCommands":[[]]"#)).unwrap_err().contains("stop command 1"));
        assert!(ServiceConfig::parse(r#"{"user":"","command":["x"],"cwd":"c"}"#).unwrap_err().contains("user"));
        assert!(ServiceConfig::parse(r#"{"user":"u","command":[],"cwd":"c"}"#).unwrap_err().contains("command"));
        assert!(ServiceConfig::parse(&base(r#""typo":1"#)).unwrap_err().contains("typo"));
    }
}
