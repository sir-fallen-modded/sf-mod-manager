//! Which copy of the manager this is (SPEC 12), fixed at build time by the
//! SF_EDITION environment variable: "next" (default, the public version in
//! progress) or "live" (the real names, for the launch build).
//! The TypeScript side has the same switch (src/core/edition.ts); the page
//! asks `edition()` at start and refuses to run if they differ.

/// "next" or "live" (build.rs refuses anything else).
pub const EDITION: &str = match option_env!("SF_EDITION") {
    Some(s) => s,
    None => "next",
};

pub fn is_live() -> bool {
    EDITION == "live"
}

/// The manager's own folder in %LOCALAPPDATA%.
pub fn home_dir_name() -> &'static str {
    if is_live() {
        "SirFallenMods"
    } else {
        "SirFallenModsNext"
    }
}

/// The modded save in %APPDATA% (override.cfg's custom_user_dir_name).
pub fn modded_dir_name() -> &'static str {
    if is_live() {
        "SirFallenModded"
    } else {
        "SirFallenModdedNext"
    }
}
