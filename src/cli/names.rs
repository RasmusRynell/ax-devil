//! Short names are a convenience at the CLI boundary. Resolve them before making a recipe.
use handler_api::id;
use std::collections::HashMap;

#[derive(Clone, Default)]
pub(super) struct Names {
    short: HashMap<String, Option<String>>,
}

impl Names {
    pub(super) fn decoders(handlers: &handlers::Handlers) -> Self {
        Self::new(handlers.decoders().iter().map(|d| d.spec().id.as_str()))
    }

    pub(super) fn new<'a>(ids: impl Iterator<Item = &'a str>) -> Self {
        let mut names = Self::default();
        for name in ids {
            names
                .short
                .entry(id::local(name).to_owned())
                .and_modify(|unique| *unique = None)
                .or_insert_with(|| Some(name.to_owned()));
        }
        names
    }

    /// The CLI always accepts the qualified name. A collision disables only the alias.
    pub(super) fn alias<'a>(&self, name: &'a str) -> Option<&'a str> {
        let local = id::local(name);
        self.short.get(local)?.as_ref().map(|_| local)
    }

    pub(super) fn resolve(&self, name: &str) -> Result<String, String> {
        match self.short.get(name) {
            Some(Some(id)) => Ok(id.clone()),
            Some(None) => Err(format!(
                "'{name}' is ambiguous. Use the qualified id from list-handlers."
            )),
            None => Ok(id::registered(name).to_owned()),
        }
    }
}
