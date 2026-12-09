#[test]
fn deliberate_clippy_warning() {
    let count = 1u8;
    let copied = count.clone();
    assert_eq!(copied, 1);
}
