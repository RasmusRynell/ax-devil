//! The built-in decoders and playlist resolvers, and the one registry of them.
//!
//! [`decoders`] and [`resolvers`] hold the built-ins; installed plugins are added behind the same [`Handlers`] type.
//! Everything that picks a decoder or resolver by id or by file name asks a [`Handlers`], never the modules' own
//! lists.

pub mod decoders;
pub mod resolvers;

use std::{
    path::Path,
    sync::{Arc, PoisonError, RwLock},
};

use handler_api::{Decoder, Deriver, PlaylistResolver};

/// The decoders, derivers and resolvers this build knows. Cheap to clone.
#[derive(Clone)]
pub struct Handlers {
    decoders: Vec<Arc<dyn Decoder>>,
    derivers: Vec<Arc<dyn Deriver>>,
    resolvers: Vec<Arc<dyn PlaylistResolver>>,
}

impl Handlers {
    /// Every built-in decoder, deriver and resolver.
    pub fn built_in() -> Self {
        Self {
            decoders: Vec::new(),
            derivers: Vec::new(),
            resolvers: resolvers::resolvers(),
        }
        .with_decoders(decoders::decoders())
    }

    /// These handlers plus `decoders`, after the built-ins, in the order given.
    ///
    /// # Panics
    ///
    /// When a decoder's default basis is not one of its bases: that is a defect of the decoder, not of its input.
    #[must_use]
    pub fn with_decoders(mut self, decoders: impl IntoIterator<Item = Arc<dyn Decoder>>) -> Self {
        for decoder in decoders {
            let spec = decoder.spec();
            assert!(
                spec.bases.contains(&spec.default_basis),
                "{}: the default basis is not one of its bases",
                spec.id
            );
            self.decoders.push(decoder);
        }
        self
    }

    /// These handlers plus `derivers`, after the built-ins, in the order given.
    ///
    /// # Panics
    ///
    /// When a deriver's default basis is not one of its bases: that is a defect of the deriver, not of its input.
    #[must_use]
    pub fn with_derivers(mut self, derivers: impl IntoIterator<Item = Arc<dyn Deriver>>) -> Self {
        for deriver in derivers {
            let spec = deriver.spec();
            assert!(
                spec.bases.contains(&spec.default_basis),
                "{}: the default basis is not one of its bases",
                spec.id
            );
            self.derivers.push(deriver);
        }
        self
    }

    /// These handlers plus `resolvers`, after the built-ins, in the order given.
    #[must_use]
    pub fn with_resolvers(
        mut self,
        resolvers: impl IntoIterator<Item = Arc<dyn PlaylistResolver>>,
    ) -> Self {
        self.resolvers.extend(resolvers);
        self
    }

    /// The decoders in registry order.
    pub fn decoders(&self) -> &[Arc<dyn Decoder>] {
        &self.decoders
    }

    /// The decoder with this id.
    pub fn decoder(&self, id: &str) -> Option<&Arc<dyn Decoder>> {
        self.decoders.iter().find(|decoder| decoder.spec().id == id)
    }

    /// A function that finds decoders by id, for hosts that must not depend on the registry.
    pub fn decoder_lookup(
        &self,
    ) -> impl Fn(&str) -> Option<Arc<dyn Decoder>> + Send + Sync + 'static {
        let handlers = self.clone();
        move |id| handlers.decoder(id).cloned()
    }

    /// The derived-lane handlers in registry order.
    pub fn derivers(&self) -> &[Arc<dyn Deriver>] {
        &self.derivers
    }

    /// The derived-lane handler with this id.
    pub fn deriver(&self, id: &str) -> Option<&Arc<dyn Deriver>> {
        self.derivers.iter().find(|deriver| deriver.spec().id == id)
    }

    /// A function that finds derived-lane handlers by id, for hosts that must not depend on the registry.
    pub fn deriver_lookup(
        &self,
    ) -> impl Fn(&str) -> Option<Arc<dyn Deriver>> + Send + Sync + 'static {
        let handlers = self.clone();
        move |id| handlers.deriver(id).cloned()
    }

    /// The decoders that may read the file called `path`, in registry order: the candidates to offer when the
    /// user has not named one. A decoder named explicitly is taken whatever its extensions say.
    ///
    /// A decoder with no extensions may read any file. Otherwise one of its extensions must match the lowercased
    /// file name: an extension with a single dot (`.json`) must equal the name's final suffix, as Python's
    /// `Path.suffix` finds it (none for `.json` alone or `name.`); a compound extension (`.tar.gz`), which only a
    /// decoder that declares it can be found by, must end the name.
    pub fn decoders_for(&self, path: &Path) -> Vec<&Arc<dyn Decoder>> {
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            return Vec::new();
        };
        let name = name.to_lowercase();
        self.decoders
            .iter()
            .filter(|decoder| {
                let extensions = &decoder.spec().extensions;
                extensions.is_empty()
                    || extensions
                        .iter()
                        .any(|extension| matches_extension(&name, extension))
            })
            .collect()
    }

    /// The live decoders that declare they can decode `topic`, ordered by their declared preference (earliest position
    /// in a decoder's `topics` list first, then registry order). An explicitly named decoder is still allowed whatever
    /// its `topics` say.
    ///
    /// A declared topic without `#` matches both an exact topic (`com.axis.scene.frame.v1`) and a keyed instance such
    /// as an MQTT analytics data source (`com.axis.scene.frame.v1#1`). A declared topic containing `#` requires an
    /// exact match.
    pub fn decoders_for_topic(&self, topic: &str) -> Vec<&Arc<dyn Decoder>> {
        self.ranked_decoders(topic)
            .into_iter()
            .map(|(_, _, decoder)| decoder)
            .collect()
    }

    fn ranked_decoders(&self, topic: &str) -> Vec<(usize, usize, &Arc<dyn Decoder>)> {
        let topic = topic.trim();
        if topic.is_empty() {
            return Vec::new();
        }
        let mut ranked: Vec<(usize, usize, &Arc<dyn Decoder>)> = self
            .decoders
            .iter()
            .enumerate()
            .filter_map(|(registry_index, decoder)| {
                let spec = decoder.spec();
                if !spec.live {
                    return None;
                }
                let rank = spec
                    .topics
                    .iter()
                    .position(|declared| matches_topic(topic, declared))?;
                Some((rank, registry_index, decoder))
            })
            .collect();
        ranked.sort_by_key(|&(rank, registry_index, _)| (rank, registry_index));
        ranked
    }

    /// Decodable camera choices and their ordered handler ids. Prefer the best match,
    /// breaking ties by registry order and then camera order.
    pub fn recommendations(&self, choices: &[String]) -> Vec<(String, Vec<String>)> {
        let mut matches: Vec<_> = choices
            .iter()
            .filter_map(|choice| {
                let ranked = self.ranked_decoders(choice);
                let &(rank, index, _) = ranked.first()?;
                let ids = ranked
                    .into_iter()
                    .map(|(_, _, decoder)| decoder.spec().id.clone())
                    .collect();
                Some(((rank, index), (choice.clone(), ids)))
            })
            .collect();
        matches.sort_by_key(|(key, _)| *key);
        matches.into_iter().map(|(_, entry)| entry).collect()
    }

    /// The highest-priority live decoder that declares it can decode `topic`, if any.
    pub fn preferred_decoder_for_topic(&self, topic: &str) -> Option<&Arc<dyn Decoder>> {
        self.decoders_for_topic(topic).into_iter().next()
    }

    /// The playlist resolvers in registry order.
    pub fn resolvers(&self) -> &[Arc<dyn PlaylistResolver>] {
        &self.resolvers
    }

    /// The playlist resolver with this id.
    pub fn resolver(&self, id: &str) -> Option<&Arc<dyn PlaylistResolver>> {
        self.resolvers
            .iter()
            .find(|resolver| resolver.spec().id == id)
    }
}

/// Whether `topic` matches `declared` (see [`Handlers::decoders_for_topic`]).
fn matches_topic(topic: &str, declared: &str) -> bool {
    if topic == declared {
        return true;
    }
    !declared.contains('#')
        && topic
            .split_once('#')
            .is_some_and(|(base, _)| base == declared)
}

/// Whether the lowercased file `name` has this lowercase `extension` (see [`Handlers::decoders_for`]).
fn matches_extension(name: &str, extension: &str) -> bool {
    if extension.matches('.').count() > 1 {
        return name.ends_with(extension);
    }
    name.rfind('.')
        .filter(|dot| *dot > 0 && dot + 1 < name.len())
        .is_some_and(|dot| &name[dot..] == extension)
}

/// The [`Handlers`] the app uses right now, replaced as plugins are installed, removed or edited. Work takes one
/// snapshot with [`current`](Self::current) and keeps it, so what is already running never changes underneath it.
pub struct HandlerSet(RwLock<Arc<Handlers>>);

impl HandlerSet {
    /// A set that starts with `handlers`.
    pub fn new(handlers: Handlers) -> Arc<Self> {
        Arc::new(Self(RwLock::new(Arc::new(handlers))))
    }

    /// The handlers as they are now.
    pub fn current(&self) -> Arc<Handlers> {
        Arc::clone(&self.0.read().unwrap_or_else(PoisonError::into_inner))
    }

    /// Makes `handlers` what [`current`](Self::current) answers from now on.
    pub fn replace(&self, handlers: Handlers) {
        *self.0.write().unwrap_or_else(PoisonError::into_inner) = Arc::new(handlers);
    }

    /// A function that finds decoders by id in whatever the set holds when it is called.
    pub fn decoder_lookup(
        self: &Arc<Self>,
    ) -> impl Fn(&str) -> Option<Arc<dyn Decoder>> + Send + Sync + 'static {
        let set = Arc::clone(self);
        move |id| set.current().decoder(id).cloned()
    }

    /// A function that finds derived-lane handlers by id in whatever the set holds when it is called.
    pub fn deriver_lookup(
        self: &Arc<Self>,
    ) -> impl Fn(&str) -> Option<Arc<dyn Deriver>> + Send + Sync + 'static {
        let set = Arc::clone(self);
        move |id| set.current().deriver(id).cloned()
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use foundation::{CancelToken, Interrupt};
    use handler_api::{
        Cli, DecodeError, DecodeSummary, FieldKind, Form, Input, SceneSink, Spec, Values,
    };

    use super::*;

    fn assert_well_formed(who: &str, form: &Form) {
        let keys: HashSet<_> = form.fields.iter().map(|field| &field.key).collect();
        assert_eq!(keys.len(), form.fields.len(), "{who}: unique keys");
        for field in &form.fields {
            if let FieldKind::Scan { depends_on, .. } = &field.kind {
                assert!(
                    !depends_on.is_empty()
                        && depends_on
                            .iter()
                            .all(|key| *key != field.key && keys.contains(key)),
                    "{who}: {} scans from other fields",
                    field.key
                );
            }
            if let FieldKind::DecoderOptions { handler_field } = &field.kind {
                assert!(
                    form.fields.iter().any(
                        |other| other.key == *handler_field && other.kind == FieldKind::Handler
                    ),
                    "{who}: {} takes the options of a Handler field",
                    field.key
                );
            }
            if field.cli == Cli::Positional {
                assert!(field.required, "{who}: a positional is required");
            }
        }
    }

    #[test]
    fn built_ins_are_declared_consistently_and_found_by_id_and_by_the_end_of_a_file_name() {
        let handlers = Handlers::built_in();
        let ids: HashSet<_> = handlers
            .decoders()
            .iter()
            .map(|d| d.spec().id.clone())
            .collect();
        assert_eq!(
            ids.len(),
            handlers.decoders().len(),
            "decoder ids are unique"
        );
        for decoder in handlers.decoders() {
            let spec = decoder.spec();
            assert!(
                !spec.extensions.is_empty(),
                "{} reads no extension",
                spec.id
            );
            for extension in &spec.extensions {
                assert!(
                    extension.starts_with('.') && *extension == extension.to_lowercase(),
                    "{}: extension {extension:?} must be lowercase with a dot",
                    spec.id
                );
            }
            assert_well_formed(&spec.id, &spec.options);
            assert_eq!(
                handlers.decoder(&spec.id).map(|found| found.spec()),
                Some(spec)
            );
        }
        for resolver in handlers.resolvers() {
            assert_well_formed(&resolver.spec().id, &resolver.spec().form);
        }

        let decoders_for = |path: &str| -> Vec<String> {
            handlers
                .decoders_for(Path::new(path))
                .iter()
                .map(|decoder| decoder.spec().id.clone())
                .collect()
        };
        assert!(handlers.decoder("NOPE").is_none());
        assert!(handlers.resolver("mot_challenge").is_some());
        assert_eq!(decoders_for("/data/gt/GT.TXT"), ["MOT_FILE"]);
        assert!(decoders_for("/data/video.mp4").is_empty());
        assert_eq!(handlers.resolvers().len(), 2);
    }

    /// A decoder that is only listed, with the given extensions.
    struct Reads(Spec);

    impl Decoder for Reads {
        fn spec(&self) -> &Spec {
            &self.0
        }

        fn decode(
            &self,
            _input: &mut dyn Input,
            _options: &Values,
            _sink: &mut dyn SceneSink,
            _cancel: &CancelToken,
        ) -> Result<DecodeSummary, Interrupt<DecodeError>> {
            Err(Interrupt::Cancelled)
        }
    }

    #[test]
    fn candidates_are_found_by_final_suffix_or_declared_compound_and_no_extensions_reads_any_file()
    {
        let like = |id: &str, extensions: &[&str]| -> Arc<dyn Decoder> {
            let mot = Handlers::built_in()
                .decoder("MOT_FILE")
                .unwrap()
                .spec()
                .clone();
            Arc::new(Reads(Spec {
                id: id.into(),
                extensions: extensions.iter().map(|&e| e.to_owned()).collect(),
                ..mot
            }))
        };
        let handlers =
            Handlers::built_in().with_decoders([like("ANY", &[]), like("ARCHIVE", &[".tar.gz"])]);
        let found = |name: &str| -> Vec<String> {
            handlers
                .decoders_for(Path::new(name))
                .iter()
                .map(|decoder| decoder.spec().id.clone())
                .collect()
        };

        // The wildcard comes after the built-ins, in registry order.
        assert_eq!(found("gt.TXT"), ["MOT_FILE", "ANY"]);
        assert_eq!(found("video.mp4"), ["ANY"]);
        assert_eq!(found("a.TAR.GZ"), ["ANY", "ARCHIVE"]);
        // Only the final suffix counts for a simple extension, and a name that is all extension has none.
        assert_eq!(found("gt.txt.bak"), ["ANY"]);
        assert_eq!(found(".txt"), ["ANY"]);
        // A named decoder is taken without looking at its extensions.
        assert!(handlers.decoder("MOT_FILE").is_some());
    }

    #[test]
    fn live_decoders_match_declared_topics_in_preference_order_including_mqtt_instance_keys() {
        let live_with = |id: &str, topics: &[&str], live: bool| -> Arc<dyn Decoder> {
            let adf = Handlers::built_in()
                .decoder("ADF_V1_FRAME")
                .unwrap()
                .spec()
                .clone();
            Arc::new(Reads(Spec {
                id: id.into(),
                topics: topics.iter().map(|&t| t.to_owned()).collect(),
                live,
                ..adf
            }))
        };
        let handlers = Handlers::built_in().with_decoders([
            live_with("SECONDARY", &["com.acme.alt", "com.acme.shared"], true),
            live_with("PRIMARY", &["com.acme.shared"], true),
            live_with("OFFLINE_ONLY", &["com.acme.offline"], false),
            live_with("CHANNEL_TWO", &["com.acme.chan#2"], true),
        ]);
        let ids = |topic: &str| -> Vec<String> {
            handlers
                .decoders_for_topic(topic)
                .into_iter()
                .map(|d| d.spec().id.clone())
                .collect()
        };

        assert_eq!(ids("com.axis.scene.frame.v1"), ["ADF_V1_FRAME"]);
        assert_eq!(ids("com.axis.scene.frame.v1#1"), ["ADF_V1_FRAME"]);
        assert_eq!(
            ids("com.axis.scene.object_snapshot.v1"),
            ["ADF_V1_OBJECT_SNAPSHOT"]
        );
        assert_eq!(
            ids("com.axis.analytics_scene_description.v0.beta#1"),
            ["ADF_BETA_FRAME"]
        );
        // PRIMARY declares com.acme.shared at index 0, SECONDARY at index 1, so PRIMARY wins.
        assert_eq!(ids("com.acme.shared"), ["PRIMARY", "SECONDARY"]);
        let choices = ["unknown", "com.acme.shared#2", "com.acme.alt"].map(String::from);
        let recommendations = handlers.recommendations(&choices);
        assert_eq!(recommendations[0].0, "com.acme.alt");
        assert_eq!(recommendations[1].1, ["PRIMARY", "SECONDARY"]);
        assert_eq!(
            handlers
                .preferred_decoder_for_topic("com.acme.shared")
                .map(|d| d.spec().id.as_str()),
            Some("PRIMARY")
        );
        // Non-live decoders are excluded from live topic lookup.
        assert!(ids("com.acme.offline").is_empty());
        assert!(ids("com.axis.scene.object_track.v1").is_empty());
        // A declared topic with `#` matches only that exact instance.
        assert_eq!(ids("com.acme.chan#2"), ["CHANNEL_TWO"]);
        assert!(ids("com.acme.chan#1").is_empty());
        assert!(ids("com.acme.chan").is_empty());
        assert!(ids("  ").is_empty());
    }
}
