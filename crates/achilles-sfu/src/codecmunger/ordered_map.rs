//! The part of `github.com/elliotchance/orderedmap/v3` the munger relies on: entries stay in the
//! order their key was first set. Ours, not a port. The munger holds at most about 100 entries, so
//! a lookup walks them.

use std::collections::VecDeque;

#[derive(Debug, Clone, Default)]
pub(super) struct OrderedMap<V> {
    entries: VecDeque<(i32, V)>,
}

impl<V: Copy> OrderedMap<V> {
    pub(super) fn new() -> Self {
        Self {
            entries: VecDeque::new(),
        }
    }

    pub(super) fn get(&self, key: i32) -> Option<V> {
        self.entries
            .iter()
            .find(|(k, _)| *k == key)
            .map(|(_, v)| *v)
    }

    /// A key that is set again keeps its place and takes the new value.
    pub(super) fn set(&mut self, key: i32, value: V) {
        match self.entries.iter_mut().find(|(k, _)| *k == key) {
            Some((_, v)) => *v = value,
            None => self.entries.push_back((key, value)),
        }
    }

    pub(super) fn delete(&mut self, key: i32) {
        if let Some(at) = self.entries.iter().position(|(k, _)| *k == key) {
            self.entries.remove(at);
        }
    }

    pub(super) fn len(&self) -> usize {
        self.entries.len()
    }

    /// The key that was first set the longest ago.
    pub(super) fn front(&self) -> Option<i32> {
        self.entries.front().map(|(k, _)| *k)
    }

    #[cfg(test)]
    pub(super) fn back(&self) -> Option<i32> {
        self.entries.back().map(|(k, _)| *k)
    }

    pub(super) fn entries(&self) -> Vec<(i32, V)> {
        self.entries.iter().copied().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::OrderedMap;

    #[test]
    fn a_key_set_again_keeps_its_first_place() {
        let mut map = OrderedMap::new();
        map.set(3, 30);
        map.set(1, 10);
        map.set(2, 20);
        map.set(3, 31);
        assert_eq!(map.entries(), [(3, 31), (1, 10), (2, 20)]);
        assert_eq!((map.len(), map.front(), map.back()), (3, Some(3), Some(2)));
        assert_eq!(map.get(3), Some(31));
    }

    #[test]
    fn a_deleted_key_set_again_goes_to_the_back() {
        let mut map = OrderedMap::new();
        map.set(1, 10);
        map.set(2, 20);
        map.delete(1);
        assert_eq!(map.get(1), None);
        map.set(1, 11);
        assert_eq!(map.entries(), [(2, 20), (1, 11)]);
    }

    #[test]
    fn deleting_a_missing_key_changes_nothing() {
        let mut map = OrderedMap::new();
        map.set(1, 10);
        map.delete(2);
        assert_eq!(map.entries(), [(1, 10)]);
    }

    #[test]
    fn an_empty_map_has_no_ends() {
        let map = OrderedMap::<i32>::new();
        assert_eq!((map.len(), map.front(), map.back()), (0, None, None));
    }
}
