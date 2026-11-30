//! The hub's environment: the user's (CreateEnvironmentBlock), with `HOME`
//! set when it is missing and the config's variables laid over it.
//!
//! Under S4U the environment has no `HOME`, and MSYS git then finds no
//! config (phase 0 on pandorum: git found, `user.name` empty).

use std::collections::BTreeMap;

/// `NAME=value` entries of a UTF-16 environment block (double-NUL ended).
pub fn parse_block(block: &[u16]) -> Vec<String> {
    block
        .split(|&c| c == 0)
        .take_while(|entry| !entry.is_empty())
        .map(String::from_utf16_lossy)
        .collect()
}

fn name_of(entry: &str) -> &str {
    // `=C:=C:\…` entries start with `=`: the name runs to the second `=`.
    let start = usize::from(entry.starts_with('='));
    match entry[start..].find('=') {
        Some(i) => &entry[..start + i],
        None => entry,
    }
}

pub fn merge(entries: Vec<String>, overrides: &BTreeMap<String, String>) -> Vec<String> {
    let mut out: Vec<String> = entries
        .into_iter()
        .filter(|e| !overrides.keys().any(|k| k.eq_ignore_ascii_case(name_of(e))))
        .collect();
    out.extend(overrides.iter().map(|(k, v)| format!("{k}={v}")));
    let has = |name: &str| out.iter().any(|e| name_of(e).eq_ignore_ascii_case(name));
    if !has("HOME") {
        let value = |name: &str| {
            out.iter()
                .find(|e| name_of(e).eq_ignore_ascii_case(name))
                .map(|e| e[name_of(e).len() + 1..].to_string())
        };
        if let Some(profile) = value("USERPROFILE") {
            out.push(format!("HOME={profile}"));
        }
    }
    // Windows wants the block sorted by name, case-insensitively.
    out.sort_by_key(|e| name_of(e).to_uppercase());
    out
}

pub fn to_block(entries: &[String]) -> Vec<u16> {
    let mut block: Vec<u16> = Vec::new();
    for entry in entries {
        block.extend(entry.encode_utf16());
        block.push(0);
    }
    if entries.is_empty() {
        block.push(0);
    }
    block.push(0);
    block
}

#[cfg(test)]
mod tests {
    use super::*;

    fn block(entries: &[&str]) -> Vec<u16> {
        to_block(&entries.iter().map(|s| s.to_string()).collect::<Vec<_>>())
    }

    #[test]
    fn adds_home_from_the_profile_and_lays_the_config_over() {
        let entries = parse_block(&block(&["=C:=C:\\", "Path=C:\\Windows", "USERPROFILE=C:\\Users\\m", "CEREBRILINE_DIR=old"]));
        assert_eq!(entries.len(), 4);
        let mut overrides = BTreeMap::new();
        overrides.insert("CEREBRILINE_DIR".to_string(), "C:\\data".to_string());
        let merged = merge(entries, &overrides);
        assert!(merged.contains(&"HOME=C:\\Users\\m".to_string()));
        assert!(merged.contains(&"CEREBRILINE_DIR=C:\\data".to_string()));
        assert!(!merged.iter().any(|e| e == "CEREBRILINE_DIR=old"));
        assert_eq!(merged[0], "=C:=C:\\");
    }

    #[test]
    fn keeps_a_home_already_set() {
        let merged = merge(parse_block(&block(&["HOME=D:\\h", "USERPROFILE=C:\\Users\\m"])), &BTreeMap::new());
        assert_eq!(merged.iter().filter(|e| e.starts_with("HOME=")).count(), 1);
        assert!(merged.contains(&"HOME=D:\\h".to_string()));
    }

    #[test]
    fn round_trips_a_block() {
        let b = block(&["A=1", "B=2"]);
        assert_eq!(to_block(&parse_block(&b)), b);
        assert_eq!(to_block(&[]), vec![0, 0]);
    }
}
