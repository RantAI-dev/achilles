// Copyright 2023 LiveKit, Inc.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// Rust port of pkg/sfu/videolayerselector/null.go at LiveKit v1.14.1 (8a74bad9). Changed:
// translated to Rust; differences: nothing is logged.

use std::ops::{Deref, DerefMut};

use super::Base;

// null.go:21-23
/// Selects nothing: every method is [`Base`]'s, as with Go's embedded struct.
#[derive(Debug, Default)]
pub struct Null {
    pub(super) base: Base,
}

impl Null {
    // null.go:25-29, NewNull
    #[must_use]
    pub fn new() -> Self {
        Self { base: Base::new() }
    }
}

impl Deref for Null {
    type Target = Base;

    fn deref(&self) -> &Base {
        &self.base
    }
}

impl DerefMut for Null {
    fn deref_mut(&mut self) -> &mut Base {
        &mut self.base
    }
}
