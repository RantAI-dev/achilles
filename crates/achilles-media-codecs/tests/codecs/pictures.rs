use achilles_media_codecs::{I420, PictureError};

#[test]
fn a_picture_needs_a_size_wide_rows_and_whole_planes() {
    let bytes = [0; 64];
    let picture = |w, h, y: usize, u: usize, v: usize, ys, uvs| {
        I420::new(w, h, &bytes[..y], &bytes[..u], &bytes[..v], ys, uvs).map(|_| ())
    };
    // 5x3: rows of 5 and 3 bytes, chroma of 2 rows. The last row needs no padding.
    assert_eq!(picture(5, 3, 15, 6, 6, 5, 3), Ok(()));
    assert_eq!(picture(5, 3, 8 * 2 + 5, 4 + 3, 4 + 3, 8, 4), Ok(()));
    assert_eq!(picture(0, 3, 15, 6, 6, 5, 3), Err(PictureError::Size));
    assert_eq!(picture(5, 0, 15, 6, 6, 5, 3), Err(PictureError::Size));
    assert_eq!(picture(5, 3, 15, 6, 6, 4, 3), Err(PictureError::Stride));
    assert_eq!(picture(5, 3, 15, 6, 6, 5, 2), Err(PictureError::Stride));
    assert_eq!(picture(5, 3, 14, 6, 6, 5, 3), Err(PictureError::Plane));
    assert_eq!(picture(5, 3, 15, 5, 6, 5, 3), Err(PictureError::Plane));
    assert_eq!(picture(5, 3, 15, 6, 5, 5, 3), Err(PictureError::Plane));
    assert_eq!(
        picture(5, 3, 64, 64, 64, usize::MAX, 3),
        Err(PictureError::Plane)
    );
}
