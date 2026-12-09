#[test]
fn deliberate_clippy_warning() {
    let count = 1u8;
    assert_eq!(count.clone(), 1);
}
