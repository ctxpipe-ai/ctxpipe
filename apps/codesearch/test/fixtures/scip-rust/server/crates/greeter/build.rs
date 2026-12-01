// The indexer must not run build scripts: this one leaves a marker file.
fn main() {
    let dir = std::env::var("CARGO_MANIFEST_DIR").unwrap();
    std::fs::write(format!("{dir}/BUILD_SCRIPT_RAN"), "").unwrap();
}
