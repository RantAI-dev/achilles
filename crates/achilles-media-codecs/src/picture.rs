//! Pictures: 8 bit, 4:2:0, BT.601 limited range, as VP8 defines it.

use std::fmt;

/// A borrowed picture in three planes. A chroma plane is half as wide and high, rounded up.
#[derive(Debug, Clone, Copy)]
pub struct I420<'a> {
    width: u32,
    height: u32,
    y: &'a [u8],
    u: &'a [u8],
    v: &'a [u8],
    y_stride: usize,
    uv_stride: usize,
}

/// Why three planes are not a picture.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum PictureError {
    /// The width or the height is 0.
    Size,
    /// A stride is smaller than a row.
    Stride,
    /// A plane ends before its last row does.
    Plane,
}

impl fmt::Display for PictureError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Size => "the width or the height is 0",
            Self::Stride => "a stride is smaller than a row",
            Self::Plane => "a plane is too short",
        })
    }
}

impl std::error::Error for PictureError {}

impl<'a> I420<'a> {
    /// The last row of a plane may end at its last pixel.
    pub fn new(
        width: u32,
        height: u32,
        y: &'a [u8],
        u: &'a [u8],
        v: &'a [u8],
        y_stride: usize,
        uv_stride: usize,
    ) -> Result<Self, PictureError> {
        if width == 0 || height == 0 {
            return Err(PictureError::Size);
        }
        let (w, h) = (width as usize, height as usize);
        let (cw, ch) = (w.div_ceil(2), h.div_ceil(2));
        if y_stride < w || uv_stride < cw {
            return Err(PictureError::Stride);
        }
        for (plane, stride, w, h) in [
            (y, y_stride, w, h),
            (u, uv_stride, cw, ch),
            (v, uv_stride, cw, ch),
        ] {
            let needed = stride.checked_mul(h - 1).and_then(|n| n.checked_add(w));
            if needed.is_none_or(|n| plane.len() < n) {
                return Err(PictureError::Plane);
            }
        }
        Ok(Self {
            width,
            height,
            y,
            u,
            v,
            y_stride,
            uv_stride,
        })
    }

    pub fn width(&self) -> u32 {
        self.width
    }

    pub fn height(&self) -> u32 {
        self.height
    }

    pub fn y(&self) -> &'a [u8] {
        self.y
    }

    pub fn u(&self) -> &'a [u8] {
        self.u
    }

    pub fn v(&self) -> &'a [u8] {
        self.v
    }

    /// Bytes from one row of `y` to the next.
    pub fn y_stride(&self) -> usize {
        self.y_stride
    }

    /// Bytes from one row of `u` or `v` to the next.
    pub fn uv_stride(&self) -> usize {
        self.uv_stride
    }
}

/// The last picture of a track, without gaps between its rows. The buffers are used again.
#[derive(Default)]
pub(crate) struct OwnPicture {
    width: u32,
    height: u32,
    y: Vec<u8>,
    u: Vec<u8>,
    v: Vec<u8>,
}

impl OwnPicture {
    pub(crate) fn copy_from(&mut self, from: &I420<'_>) {
        self.width = from.width;
        self.height = from.height;
        let (w, h) = (from.width as usize, from.height as usize);
        let (cw, ch) = (w.div_ceil(2), h.div_ceil(2));
        copy_plane(&mut self.y, from.y, from.y_stride, w, h);
        copy_plane(&mut self.u, from.u, from.uv_stride, cw, ch);
        copy_plane(&mut self.v, from.v, from.uv_stride, cw, ch);
    }

    pub(crate) fn lend(&self) -> I420<'_> {
        let w = self.width as usize;
        I420 {
            width: self.width,
            height: self.height,
            y: &self.y,
            u: &self.u,
            v: &self.v,
            y_stride: w,
            uv_stride: w.div_ceil(2),
        }
    }
}

fn copy_plane(to: &mut Vec<u8>, from: &[u8], stride: usize, width: usize, height: usize) {
    to.clear();
    to.reserve(width * height);
    for row in from.chunks(stride).take(height) {
        to.extend(row.iter().take(width));
    }
}
