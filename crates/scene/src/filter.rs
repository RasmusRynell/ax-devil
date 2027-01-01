use std::collections::HashSet;

use crate::{Name, SceneError, UNMAPPED_CLASS};

/// Which class filters a decoder offers and their defaults.
#[derive(Clone, Debug, PartialEq)]
pub struct FilterPolicy {
    /// The decoder the policy belongs to.
    pub name: &'static str,
    /// The filters in the order they are shown.
    pub options: Vec<FilterOption>,
}

/// One filter the user can switch on or off.
#[derive(Clone, Debug, PartialEq)]
pub struct FilterOption {
    /// Stable id, such as `show_car`.
    pub id: Name,
    /// What the user reads.
    pub label: Name,
    /// Whether the filter starts switched on.
    pub default_enabled: bool,
    /// Which classifications the filter applies to.
    pub rule: ClassRule,
}

/// Selects observations by their class names.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClassRule {
    /// Class names the rule selects. The literal `?` selects every unmapped class.
    pub types: Vec<Name>,
    /// Whether an observation with no classes is selected.
    pub include_empty: bool,
    /// Whether the selection is inverted.
    pub exclude: bool,
}

impl ClassRule {
    /// Whether the rule selects an observation with these class names.
    ///
    /// An observation with no classes is selected when `include_empty` is set. Otherwise it is selected when any of
    /// its classes is: an unlisted name starting with `?` counts as the name `?`, and `exclude` inverts the test.
    /// An empty name is never selected, not even when inverted.
    pub fn matches<'a>(&self, types: impl IntoIterator<Item = &'a str>) -> bool {
        let mut any = false;
        for name in types {
            any = true;
            if self.matches_name(name) {
                return true;
            }
        }
        !any && self.include_empty
    }

    fn matches_name(&self, name: &str) -> bool {
        if name.is_empty() {
            return false;
        }
        let listed = self.types.iter().any(|t| t == name)
            || (name.starts_with(UNMAPPED_CLASS) && self.types.iter().any(|t| t == UNMAPPED_CLASS));
        listed != self.exclude
    }
}

impl FilterPolicy {
    /// The policy `name` offers `options` in the given order. Fails on an empty id or label or a repeated id.
    pub fn try_new(name: &'static str, options: Vec<FilterOption>) -> Result<Self, SceneError> {
        let mut ids = HashSet::with_capacity(options.len());
        for option in &options {
            if option.id.is_empty() {
                return Err(SceneError::EmptyFilterId);
            }
            if option.label.is_empty() {
                return Err(SceneError::EmptyFilterLabel(option.id.clone()));
            }
            if !ids.insert(&option.id) {
                return Err(SceneError::DuplicateFilterId(option.id.clone()));
            }
        }
        Ok(Self { name, options })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(types: &[&'static str], include_empty: bool, exclude: bool) -> ClassRule {
        ClassRule {
            types: types.iter().map(|t| Name::Borrowed(*t)).collect(),
            include_empty,
            exclude,
        }
    }

    #[test]
    fn rules_select_observations_by_class_names() {
        // (rule, class names, expected)
        let cases = [
            (rule(&["car"], false, false), vec!["car"], true),
            (rule(&["car"], false, false), vec!["truck"], false),
            (rule(&["car"], false, false), vec!["truck", "car"], true),
            (rule(&["car"], false, false), vec![""], false),
            (rule(&["?"], false, false), vec!["?99"], true),
            (rule(&["?"], false, false), vec!["car"], false),
            (rule(&["?5"], false, false), vec!["?5"], true),
            (rule(&["?5"], false, false), vec!["?6"], false),
            (rule(&["car"], false, false), vec![], false),
            (rule(&["car"], true, false), vec![], true),
            (rule(&["car"], true, false), vec!["truck"], false),
            (rule(&["car"], false, true), vec!["truck"], true),
            (rule(&["car"], false, true), vec!["car"], false),
            (rule(&["car"], false, true), vec!["car", "truck"], true),
            (rule(&["?"], false, true), vec!["?7"], false),
            (rule(&["car"], false, true), vec![], false),
        ];
        for (rule, names, expected) in cases {
            assert_eq!(
                rule.matches(names.iter().copied()),
                expected,
                "{rule:?} on {names:?}"
            );
        }
    }

    #[test]
    fn a_policy_refuses_options_without_id_or_label_and_repeated_ids() {
        let named = |id: &'static str, label: &'static str| FilterOption {
            id: id.into(),
            label: label.into(),
            default_enabled: true,
            rule: rule(&["car"], false, false),
        };
        let refused = |options| FilterPolicy::try_new("test", options).unwrap_err();
        assert_eq!(refused(vec![named("", "Cars")]), SceneError::EmptyFilterId);
        assert_eq!(
            refused(vec![named("show_car", "")]),
            SceneError::EmptyFilterLabel("show_car".into())
        );
        assert_eq!(
            refused(vec![named("a", "A"), named("b", "B"), named("a", "C")]),
            SceneError::DuplicateFilterId("a".into())
        );
    }
}
