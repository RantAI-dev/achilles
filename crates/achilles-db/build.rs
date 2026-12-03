fn main() {
    // The migration SQL is embedded by sqlx::migrate!; rebuild whenever any file under it changes.
    println!("cargo::rerun-if-changed=../../migrations");
}
