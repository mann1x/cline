//! The user's logon, with no password: MSV1_0 S4U from LocalSystem (what Task
//! Scheduler's "do not store password" does), the user's profile loaded so
//! HKCU is there, and processes started with the user's environment.
//!
//! An administrator's batch logon gets the full elevated token. The hub runs
//! with a standard user's token instead: the linked (filtered) token when
//! there is one, otherwise a restricted copy with Administrators deny-only,
//! every privilege but change-notify removed, and medium integrity.

use crate::cmdline::command_line;
use crate::envblock;
use std::collections::BTreeMap;
use std::ffi::c_void;
use std::mem::{size_of, zeroed};
use windows::core::{PCWSTR, PSTR, PWSTR};
use windows::Win32::Foundation::*;
use windows::Win32::Security::Authentication::Identity::*;
use windows::Win32::Security::Authorization::*;
use windows::Win32::System::StationsAndDesktops::*;
use windows::Win32::Security::*;
use windows::Win32::Storage::FileSystem::*;
use windows::Win32::System::Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock};
use windows::Win32::System::SystemServices::SE_GROUP_INTEGRITY;
use windows::Win32::System::Threading::*;
use windows::Win32::UI::Shell::{LoadUserProfileW, UnloadUserProfile, PROFILEINFOW};

use super::job::Job;

fn lsa_string(s: &'static [u8]) -> LSA_STRING {
    LSA_STRING { Length: (s.len() - 1) as u16, MaximumLength: s.len() as u16, Buffer: PSTR(s.as_ptr() as *mut u8) }
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

pub struct UserSession {
    /// The user's token as logged on: owns the profile.
    logon: HANDLE,
    /// What processes run with: a standard user's token.
    token: HANDLE,
    profile: HANDLE,
    env: Vec<String>,
    desktop: &'static str,
    pub filtered_from_elevated: bool,
}

pub struct Child {
    pub process: HANDLE,
    pub pid: u32,
}

impl Child {
    /// True when the process ended within `ms`.
    pub fn wait(&self, ms: u32) -> bool {
        unsafe { WaitForSingleObject(self.process, ms) == WAIT_OBJECT_0 }
    }

    pub fn exit_code(&self) -> u32 {
        let mut code = 0u32;
        unsafe {
            let _ = GetExitCodeProcess(self.process, &mut code);
        }
        code
    }
}

impl Drop for Child {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.process);
        }
    }
}

unsafe fn s4u_logon(user: &str, domain: &str) -> Result<HANDLE, String> {
    let mut lsa = HANDLE::default();
    let mut mode = 0u32;
    let name = lsa_string(b"CerebrilineHub\0");
    let st = LsaRegisterLogonProcess(&name, &mut lsa, &mut mode);
    if st.is_err() {
        return Err(format!("LsaRegisterLogonProcess: {:#x}", st.0));
    }
    let pkg_name = lsa_string(b"MICROSOFT_AUTHENTICATION_PACKAGE_V1_0\0");
    let mut pkg = 0u32;
    let st = LsaLookupAuthenticationPackage(lsa, &pkg_name, &mut pkg);
    if st.is_err() {
        let _ = LsaDeregisterLogonProcess(lsa);
        return Err(format!("LsaLookupAuthenticationPackage: {:#x}", st.0));
    }
    // MSV1_0_S4U_LOGON followed by its two strings, in one buffer.
    let u: Vec<u16> = user.encode_utf16().collect();
    let d: Vec<u16> = domain.encode_utf16().collect();
    let head = size_of::<MSV1_0_S4U_LOGON>();
    let total = head + (u.len() + d.len()) * 2;
    let mut buf = vec![0u8; total];
    let base = buf.as_mut_ptr();
    let up = base.add(head) as *mut u16;
    std::ptr::copy_nonoverlapping(u.as_ptr(), up, u.len());
    let dp = up.add(u.len());
    std::ptr::copy_nonoverlapping(d.as_ptr(), dp, d.len());
    let logon = base as *mut MSV1_0_S4U_LOGON;
    (*logon).MessageType = MsV1_0S4ULogon;
    (*logon).Flags = 0;
    (*logon).UserPrincipalName =
        LSA_UNICODE_STRING { Length: (u.len() * 2) as u16, MaximumLength: (u.len() * 2) as u16, Buffer: PWSTR(up) };
    (*logon).DomainName =
        LSA_UNICODE_STRING { Length: (d.len() * 2) as u16, MaximumLength: (d.len() * 2) as u16, Buffer: PWSTR(dp) };

    let mut source: TOKEN_SOURCE = zeroed();
    for (i, b) in b"CereHub\0".iter().enumerate() {
        source.SourceName[i] = *b as _;
    }
    let mut luid = LUID::default();
    let _ = AllocateLocallyUniqueId(&mut luid);
    source.SourceIdentifier = luid;

    let origin = lsa_string(b"CerebrilineHub\0");
    let mut profile: *mut c_void = std::ptr::null_mut();
    let mut profile_len = 0u32;
    let mut logon_id = LUID::default();
    let mut token = HANDLE::default();
    let mut quotas: QUOTA_LIMITS = zeroed();
    let mut sub: i32 = 0;
    let st = LsaLogonUser(
        lsa, &origin, SECURITY_LOGON_TYPE::Batch, pkg, buf.as_ptr() as *const c_void, total as u32, None,
        &source, &mut profile, &mut profile_len, &mut logon_id, &mut token, &mut quotas, &mut sub,
    );
    if !profile.is_null() {
        let _ = LsaFreeReturnBuffer(profile);
    }
    let _ = LsaDeregisterLogonProcess(lsa);
    if st.is_err() {
        return Err(format!("LsaLogonUser S4U for {domain}\\{user}: {:#x} (sub {:#x})", st.0, sub));
    }
    Ok(token)
}

unsafe fn token_u32(token: HANDLE, class: TOKEN_INFORMATION_CLASS) -> u32 {
    let mut value = 0u32;
    let mut got = 0u32;
    let _ = GetTokenInformation(token, class, Some(&mut value as *mut u32 as *mut c_void), 4, &mut got);
    value
}

unsafe fn well_known_sid(kind: WELL_KNOWN_SID_TYPE) -> Result<Vec<u8>, String> {
    let mut size = SECURITY_MAX_SID_SIZE;
    let mut sid = vec![0u8; size as usize];
    CreateWellKnownSid(kind, None, PSID(sid.as_mut_ptr() as *mut c_void), &mut size)
        .map_err(|e| format!("CreateWellKnownSid: {e}"))?;
    sid.truncate(size as usize);
    Ok(sid)
}

/// 1: the linked token, 2: a restricted copy (for the log).
pub static LAST_FILTER: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);

/// A standard user's primary token for `token`, and whether it was elevated.
unsafe fn filtered(token: HANDLE) -> Result<(HANDLE, bool), String> {
    let elevated = token_u32(token, TokenElevation) != 0;
    if !elevated {
        let mut dup = HANDLE::default();
        DuplicateTokenEx(token, TOKEN_ALL_ACCESS, None, SecurityImpersonation, TokenPrimary, &mut dup)
            .map_err(|e| format!("DuplicateTokenEx: {e}"))?;
        return Ok((dup, false));
    }
    if token_u32(token, TokenElevationType) == TokenElevationTypeFull.0 as u32 {
        // With SeTcbPrivilege (LocalSystem) the linked token is a primary one.
        let mut linked: TOKEN_LINKED_TOKEN = zeroed();
        let mut got = 0u32;
        if GetTokenInformation(
            token, TokenLinkedToken, Some(&mut linked as *mut _ as *mut c_void),
            size_of::<TOKEN_LINKED_TOKEN>() as u32, &mut got,
        )
        .is_ok()
            && !linked.LinkedToken.is_invalid()
        {
            LAST_FILTER.store(1, std::sync::atomic::Ordering::Relaxed);
            return Ok((linked.LinkedToken, true));
        }
    }
    LAST_FILTER.store(2, std::sync::atomic::Ordering::Relaxed);
    let admins = well_known_sid(WinBuiltinAdministratorsSid)?;
    let disable = [SID_AND_ATTRIBUTES { Sid: PSID(admins.as_ptr() as *mut c_void), Attributes: 0 }];
    let mut restricted = HANDLE::default();
    CreateRestrictedToken(token, DISABLE_MAX_PRIVILEGE | LUA_TOKEN, Some(&disable), None, None, &mut restricted)
        .map_err(|e| format!("CreateRestrictedToken: {e}"))?;
    let medium = well_known_sid(WinMediumLabelSid)?;
    let label = TOKEN_MANDATORY_LABEL {
        Label: SID_AND_ATTRIBUTES { Sid: PSID(medium.as_ptr() as *mut c_void), Attributes: SE_GROUP_INTEGRITY as u32 },
    };
    SetTokenInformation(
        restricted, TokenIntegrityLevel, &label as *const _ as *const c_void,
        (size_of::<TOKEN_MANDATORY_LABEL>() + medium.len()) as u32,
    )
    .map_err(|e| format!("SetTokenInformation(integrity): {e}"))?;
    set_default_dacl(restricted)?;
    Ok((restricted, true))
}

/// The DACL objects created with `token` get: the user and SYSTEM.
///
/// A restricted copy keeps the elevated token's default DACL, which grants
/// Administrators and SYSTEM. With Administrators deny-only, a process could
/// not open its own process object and failed in loader init (0xC0000142).
unsafe fn set_default_dacl(token: HANDLE) -> Result<(), String> {
    let mut sid_buf = Vec::new();
    let user = token_user_sid(token, &mut sid_buf)?;
    let system = well_known_sid(WinLocalSystemSid)?;
    let entry = |sid: PSID, kind: TRUSTEE_TYPE| EXPLICIT_ACCESS_W {
        grfAccessPermissions: GENERIC_ALL.0,
        grfAccessMode: SET_ACCESS,
        grfInheritance: NO_INHERITANCE,
        Trustee: TRUSTEE_W { TrusteeForm: TRUSTEE_IS_SID, TrusteeType: kind, ptstrName: PWSTR(sid.0 as *mut u16), ..zeroed() },
    };
    let entries = [entry(user, TRUSTEE_IS_USER), entry(PSID(system.as_ptr() as *mut c_void), TRUSTEE_IS_WELL_KNOWN_GROUP)];
    let mut acl: *mut ACL = std::ptr::null_mut();
    let r = SetEntriesInAclW(Some(&entries), None, &mut acl);
    if r.is_err() {
        return Err(format!("SetEntriesInAclW(default DACL): {r:?}"));
    }
    let info = TOKEN_DEFAULT_DACL { DefaultDacl: acl };
    let result = SetTokenInformation(
        token, TokenDefaultDacl, &info as *const _ as *const c_void, size_of::<TOKEN_DEFAULT_DACL>() as u32,
    )
    .map_err(|e| format!("SetTokenInformation(default DACL): {e}"));
    let _ = LocalFree(HLOCAL(acl as *mut c_void));
    result
}

/// The user's SID, from the token.
unsafe fn token_user_sid(token: HANDLE, buf: &mut Vec<u8>) -> Result<PSID, String> {
    buf.resize(256, 0);
    let mut got = 0u32;
    GetTokenInformation(token, TokenUser, Some(buf.as_mut_ptr() as *mut c_void), buf.len() as u32, &mut got)
        .map_err(|e| format!("GetTokenInformation(user): {e}"))?;
    Ok((*(buf.as_ptr() as *const TOKEN_USER)).User.Sid)
}

/// Adds `rights` for `sid` to a window object's DACL (merged into the
/// user's entry, so it does not grow).
unsafe fn grant(handle: HANDLE, sid: PSID, rights: u32) -> Result<(), String> {
    let mut dacl: *mut ACL = std::ptr::null_mut();
    let mut sd = PSECURITY_DESCRIPTOR::default();
    let r = GetSecurityInfo(handle, SE_WINDOW_OBJECT, DACL_SECURITY_INFORMATION, None, None, Some(&mut dacl), None, Some(&mut sd));
    if r.is_err() {
        return Err(format!("GetSecurityInfo: {r:?}"));
    }
    let entry = EXPLICIT_ACCESS_W {
        grfAccessPermissions: rights,
        grfAccessMode: GRANT_ACCESS,
        grfInheritance: NO_INHERITANCE,
        Trustee: TRUSTEE_W {
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_USER,
            ptstrName: PWSTR(sid.0 as *mut u16),
            ..zeroed()
        },
    };
    let mut updated: *mut ACL = std::ptr::null_mut();
    let r = SetEntriesInAclW(Some(&[entry]), Some(dacl), &mut updated);
    if r.is_err() {
        let _ = LocalFree(HLOCAL(sd.0));
        return Err(format!("SetEntriesInAclW: {r:?}"));
    }
    let r = SetSecurityInfo(handle, SE_WINDOW_OBJECT, DACL_SECURITY_INFORMATION, None, None, Some(updated), None);
    let _ = LocalFree(HLOCAL(updated as *mut c_void));
    let _ = LocalFree(HLOCAL(sd.0));
    if r.is_err() {
        return Err(format!("SetSecurityInfo: {r:?}"));
    }
    Ok(())
}

/// Labels a window object Low (no write-up stops below Low): a sandboxed
/// command runs at Low integrity, and on an unlabelled object (taken as
/// Medium) it cannot initialize user32. Every child failed with 0xC0000142,
/// which the hub reported as exit code 66 (its low byte; pandorum,
/// 2026-12-02). Task Scheduler's desktops allow it the same way.
unsafe fn label_low(handle: HANDLE) -> Result<(), String> {
    let mut sd = PSECURITY_DESCRIPTOR::default();
    ConvertStringSecurityDescriptorToSecurityDescriptorW(
        windows::core::w!("S:(ML;;NW;;;LW)"),
        SDDL_REVISION_1,
        &mut sd,
        None,
    )
    .map_err(|e| format!("ConvertStringSecurityDescriptorToSecurityDescriptorW: {e}"))?;
    let mut present = BOOL(0);
    let mut defaulted = BOOL(0);
    let mut sacl: *mut ACL = std::ptr::null_mut();
    let got = GetSecurityDescriptorSacl(sd, &mut present, &mut sacl, &mut defaulted);
    let result = match got {
        Ok(()) if present.as_bool() => {
            let r = SetSecurityInfo(handle, SE_WINDOW_OBJECT, LABEL_SECURITY_INFORMATION, None, None, None, Some(sacl));
            if r.is_err() { Err(format!("SetSecurityInfo(label): {r:?}")) } else { Ok(()) }
        }
        Ok(()) => Err("the Low label descriptor has no SACL".to_string()),
        Err(e) => Err(format!("GetSecurityDescriptorSacl: {e}")),
    };
    let _ = LocalFree(HLOCAL(sd.0));
    result
}

/// The hub's own window station and desktop, `CerebrilineHub\Default`,
/// granted to the user.
///
/// The service's (Service-0x0-3e7$) is SYSTEM's: a filtered, medium-integrity
/// token could not use it, even with its user granted on the ACL, and every
/// process failed to initialize user32 (0xC0000142, pandorum 2026-11-30).
/// Task Scheduler gives its non-interactive tasks a desktop of their own for
/// the same reason. The handles stay open for the service's life: a window
/// station goes when its last handle closes.
unsafe fn hub_desktop(token: HANDLE) -> Result<&'static str, String> {
    const NAME: &str = "CerebrilineHub\\Default";
    static mut OPEN: Option<(HWINSTA, HDESK)> = None;
    let mut sid_buf = Vec::new();
    let sid = token_user_sid(token, &mut sid_buf)?;
    let (station, desktop) = match OPEN {
        Some(pair) => pair,
        None => {
            let station = CreateWindowStationW(windows::core::w!("CerebrilineHub"), 0, 0x000F_037F, None)
                .map_err(|e| format!("CreateWindowStationW: {e}"))?;
            let previous = GetProcessWindowStation().map_err(|e| format!("GetProcessWindowStation: {e}"))?;
            SetProcessWindowStation(station).map_err(|e| format!("SetProcessWindowStation: {e}"))?;
            let desktop = CreateDesktopW(
                windows::core::w!("Default"), PCWSTR::null(), None, DESKTOP_CONTROL_FLAGS(0), 0x000F_01FF, None,
            );
            let _ = SetProcessWindowStation(previous);
            let desktop = desktop.map_err(|e| format!("CreateDesktopW: {e}"))?;
            OPEN = Some((station, desktop));
            (station, desktop)
        }
    };
    // WINSTA_ALL_ACCESS and DESKTOP all rights, with the standard rights.
    grant(HANDLE(station.0), sid, 0x000F_037F)?;
    grant(HANDLE(desktop.0), sid, 0x000F_01FF)?;
    // Sandboxed commands (Low integrity) need the same window objects.
    label_low(HANDLE(station.0))?;
    label_low(HANDLE(desktop.0))?;
    Ok(NAME)
}

impl UserSession {
    pub fn logon(user: &str, domain: &str) -> Result<UserSession, String> {
        unsafe {
            let logon = s4u_logon(user, domain)?;
            let mut uname = wide(user);
            let mut pi: PROFILEINFOW = zeroed();
            pi.dwSize = size_of::<PROFILEINFOW>() as u32;
            pi.lpUserName = PWSTR(uname.as_mut_ptr());
            if let Err(e) = LoadUserProfileW(logon, &mut pi) {
                let _ = CloseHandle(logon);
                return Err(format!("LoadUserProfileW: {e}"));
            }
            let close = |msg: String| {
                let _ = UnloadUserProfile(logon, pi.hProfile);
                let _ = CloseHandle(logon);
                msg
            };
            let (token, filtered_from_elevated) = filtered(logon).map_err(close)?;
            let desktop = match hub_desktop(token) {
                Ok(name) => name,
                Err(e) => {
                    let _ = CloseHandle(token);
                    return Err(close(e));
                }
            };
            let mut block: *mut c_void = std::ptr::null_mut();
            if let Err(e) = CreateEnvironmentBlock(&mut block, token, false) {
                let _ = CloseHandle(token);
                return Err(close(format!("CreateEnvironmentBlock: {e}")));
            }
            let mut len = 0usize;
            let p = block as *const u16;
            while !(*p.add(len) == 0 && *p.add(len + 1) == 0) {
                len += 1;
            }
            let env = envblock::parse_block(std::slice::from_raw_parts(p, len + 2));
            let _ = DestroyEnvironmentBlock(block);
            Ok(UserSession { logon, token, profile: pi.hProfile, env, desktop, filtered_from_elevated })
        }
    }

    /// Starts `argv` as the user, suspended until it is in `job` (when given),
    /// its output appended to `log` (when given).
    pub fn spawn(
        &self,
        argv: &[String],
        cwd: &str,
        env: &BTreeMap<String, String>,
        job: Option<&Job>,
        log: Option<&str>,
    ) -> Result<Child, String> {
        unsafe {
            let block = envblock::to_block(&envblock::merge(self.env.clone(), env));
            let mut cmd = wide(&command_line(argv));
            let cwdw = wide(cwd);
            let mut si: STARTUPINFOW = zeroed();
            si.cb = size_of::<STARTUPINFOW>() as u32;
            let mut desktop = wide(self.desktop);
            si.lpDesktop = PWSTR(desktop.as_mut_ptr());
            let mut out = HANDLE::default();
            if let Some(path) = log {
                let sa = SECURITY_ATTRIBUTES {
                    nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                    lpSecurityDescriptor: std::ptr::null_mut(),
                    bInheritHandle: TRUE,
                };
                let pathw = wide(path);
                out = CreateFileW(
                    PCWSTR(pathw.as_ptr()), FILE_APPEND_DATA.0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    Some(&sa), OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, None,
                )
                .map_err(|e| format!("open {path}: {e}"))?;
                si.dwFlags = STARTF_USESTDHANDLES;
                si.hStdOutput = out;
                si.hStdError = out;
            }
            let mut proc: PROCESS_INFORMATION = zeroed();
            let r = CreateProcessAsUserW(
                self.token, PCWSTR::null(), PWSTR(cmd.as_mut_ptr()), None, None, log.is_some(),
                CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW | CREATE_SUSPENDED | CREATE_NEW_PROCESS_GROUP,
                Some(block.as_ptr() as *const c_void), PCWSTR(cwdw.as_ptr()), &si, &mut proc,
            );
            if !out.is_invalid() {
                let _ = CloseHandle(out);
            }
            r.map_err(|e| format!("CreateProcessAsUserW {}: {e}", argv[0]))?;
            if let Some(job) = job {
                if let Err(e) = job.assign(proc.hProcess) {
                    let _ = TerminateProcess(proc.hProcess, 1);
                    let _ = CloseHandle(proc.hThread);
                    let _ = CloseHandle(proc.hProcess);
                    return Err(e);
                }
            }
            ResumeThread(proc.hThread);
            let _ = CloseHandle(proc.hThread);
            Ok(Child { process: proc.hProcess, pid: proc.dwProcessId })
        }
    }
}

impl Drop for UserSession {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.token);
            let _ = UnloadUserProfile(self.logon, self.profile);
            let _ = CloseHandle(self.logon);
        }
    }
}
