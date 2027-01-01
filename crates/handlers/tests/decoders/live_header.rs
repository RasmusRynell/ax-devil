//! A live source never ends its input, so a decoder that can take one gives its fixed header before any record.

use std::{cell::OnceCell, rc::Rc};

use foundation::{CancelToken, Interrupt};
use handler_api::{DecodeError, Header, Input, Record, Settings};

use crate::common::Collected;

struct Live(Rc<OnceCell<Header>>);

impl Input for Live {
    fn next(&mut self, _: &CancelToken) -> Result<Option<Record<'_>>, Interrupt<DecodeError>> {
        assert!(self.0.get().is_some(), "a live read can block forever");
        Ok(None)
    }
}

#[test]
fn every_live_decoder_gives_its_header_before_reading_a_record() {
    let handlers = handlers::Handlers::built_in();
    for decoder in handlers
        .decoders()
        .iter()
        .filter(|decoder| decoder.spec().live)
    {
        let spec = decoder.spec();
        let options = spec.options.validate(&Settings::new()).unwrap();
        let mut sink = Collected::default();
        let mut input = Live(sink.header.clone());
        let summary = decoder
            .decode(&mut input, &options, &mut sink, &CancelToken::new())
            .expect("an empty input decodes");
        assert!(!summary.filter.options.is_empty(), "{}", spec.id);
        assert_eq!(
            sink.header.get(),
            Some(&Header {
                filter: summary.filter,
                coverage: summary.coverage,
                metadata: summary.metadata,
            }),
            "{}",
            spec.id
        );
    }
}
