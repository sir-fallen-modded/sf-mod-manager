fn main() {
    // The edition (src/edition.rs) is baked in: rebuild when it changes.
    println!("cargo:rerun-if-env-changed=SF_EDITION");
    if let Ok(e) = std::env::var("SF_EDITION") {
        if e != "next" && e != "live" {
            panic!("SF_EDITION must be \"next\" or \"live\", not \"{}\"", e);
        }
    }
    tauri_build::build()
}
