// How much memory a process is charged for. Resident size counts every shared
// page again in each process that maps it, which roughly doubles a tree of
// node processes; macOS keeps a per-process physical footprint, the figure
// Activity Monitor shows, so that is used where it exists.

#[cfg(target_os = "macos")]
pub(crate) const MEASURE: &str = "footprint";
#[cfg(not(target_os = "macos"))]
pub(crate) const MEASURE: &str = "resident";

#[cfg(target_os = "macos")]
pub(crate) fn process_bytes(pid: u32, resident: u64) -> u64 {
    let mut info = std::mem::MaybeUninit::<libc::rusage_info_v2>::zeroed();
    // SAFETY: `info` is a zeroed `rusage_info_v2`, the layout this flavor fills.
    let status = unsafe {
        libc::proc_pid_rusage(
            pid as libc::c_int,
            libc::RUSAGE_INFO_V2,
            info.as_mut_ptr().cast(),
        )
    };
    if status != 0 {
        // Processes of other users cannot be inspected.
        return resident;
    }
    // SAFETY: the call succeeded, so the kernel initialized the struct.
    match unsafe { info.assume_init() }.ri_phys_footprint {
        0 => resident,
        footprint => footprint,
    }
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn process_bytes(_pid: u32, resident: u64) -> u64 {
    resident
}

/// The process macOS holds responsible for `pid`, the grouping Activity
/// Monitor uses. A web view's helper processes are children of launchd, so
/// this is the only link back to the app that owns them.
#[cfg(target_os = "macos")]
pub(crate) fn responsible_pid(pid: u32) -> Option<u32> {
    type Lookup = unsafe extern "C" fn(libc::pid_t) -> libc::pid_t;
    static LOOKUP: std::sync::OnceLock<Option<Lookup>> = std::sync::OnceLock::new();
    let lookup = LOOKUP.get_or_init(|| {
        // Resolved at run time: the symbol is not part of the public SDK.
        // SAFETY: the name is a valid C string and RTLD_DEFAULT a valid handle.
        let symbol = unsafe {
            libc::dlsym(
                libc::RTLD_DEFAULT,
                c"responsibility_get_pid_responsible_for_pid".as_ptr(),
            )
        };
        // SAFETY: a non-null result is that function, whose signature is `Lookup`.
        (!symbol.is_null())
            .then(|| unsafe { std::mem::transmute::<*mut libc::c_void, Lookup>(symbol) })
    });
    let lookup = (*lookup)?;
    // SAFETY: the function only reads the pid it is given.
    let owner = unsafe { lookup(pid as libc::pid_t) };
    (owner > 0).then_some(owner as u32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn measures_the_footprint_of_this_process() {
        let bytes = process_bytes(std::process::id(), 1);
        assert!(bytes > 1, "expected a real measurement, got {bytes}");
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn reports_the_resident_size_where_there_is_no_footprint() {
        assert_eq!(process_bytes(std::process::id(), 4096), 4096);
    }

    #[test]
    fn falls_back_to_the_resident_size_for_a_missing_process() {
        assert_eq!(process_bytes(u32::MAX - 1, 4096), 4096);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn every_process_has_a_responsible_one() {
        assert!(responsible_pid(std::process::id()).is_some());
    }
}
