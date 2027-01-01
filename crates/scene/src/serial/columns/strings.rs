use super::{MOTION_STATES, NO_ID};
use std::collections::HashMap;

/// Distinct strings in the order they were first seen, after the motion states.
pub(super) struct Strings<'a> {
    index: HashMap<&'a str, u32>,
    pub(super) list: Vec<&'a str>,
    /// Last string interned in regions 1..=2, avoiding repeated hashes for runs of one class.
    last: Option<(&'a str, u32)>,
}

impl<'a> Strings<'a> {
    pub(super) fn new() -> Self {
        let mut strings = Self {
            index: HashMap::new(),
            list: Vec::new(),
            last: None,
        };
        for (_, name) in MOTION_STATES {
            strings.intern(name);
        }
        strings
    }

    pub(super) fn intern(&mut self, text: &'a str) -> u32 {
        if let Some((last, id)) = self.last
            && last == text
        {
            return id;
        }
        if let Some(&id) = self.index.get(text) {
            self.last = Some((text, id));
            return id;
        }
        // More than u32::MAX strings fail the length check at the end.
        let id = u32::try_from(self.list.len()).unwrap_or(NO_ID);
        self.index.insert(text, id);
        self.list.push(text);
        self.last = Some((text, id));
        id
    }

    /// Interns an entity id that is unique among entities; it can only already exist in regions 1..=2.
    pub(super) fn intern_entity(&mut self, text: &'a str) -> u32 {
        if let Some(&id) = self.index.get(text) {
            return id;
        }
        let id = u32::try_from(self.list.len()).unwrap_or(NO_ID);
        self.list.push(text);
        id
    }
}
