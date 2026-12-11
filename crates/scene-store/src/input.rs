//! The host's framing of an overlay file into the records a decoder reads.

use std::{cell::Cell, io::Read};

use foundation::{CancelToken, Interrupt};
use handler_api::{DecodeError, Input, InputMode, Record};

use crate::source::LazySource;

/// Lines between two checks of the cancel token.
const CANCEL_EVERY: u64 = 4096;

/// The records of one source file: the whole file as one record (or a streaming [`Read`] via
/// [`Input::document_reader`]), or its lines, split on `\n`, trimmed, blank ones skipped and the rest numbered from 1
/// by their place in the file. The bytes are read lazily on demand, so a decoder that streams via `document_reader`
/// never loads the whole file into memory.
pub(crate) struct FileInput<'a> {
    source: &'a LazySource,
    input_mode: InputMode,
    /// Where the next line starts; past the end once the last line was read.
    next_start: usize,
    /// The number of the last line read.
    line: u64,
    /// How many records were given. The ingest's sink reads it, so a Scene is placed by the record being read.
    records: &'a Cell<u64>,
    /// The line of the last record given, from 1; 0 for a whole file. The sink names it in what it reports.
    position: &'a Cell<u64>,
}

impl<'a> FileInput<'a> {
    pub(crate) fn new(
        source: &'a LazySource,
        input_mode: InputMode,
        records: &'a Cell<u64>,
        position: &'a Cell<u64>,
    ) -> Self {
        Self {
            source,
            input_mode,
            next_start: 0,
            line: 0,
            records,
            position,
        }
    }
}

impl Input for FileInput<'_> {
    fn next(&mut self, cancel: &CancelToken) -> Result<Option<Record<'_>>, Interrupt<DecodeError>> {
        let bytes = self.source.bytes(cancel)?;
        let (bytes, position) = match self.input_mode {
            InputMode::Document if self.records.get() == 0 => (bytes, 0),
            InputMode::Document => return Ok(None),
            InputMode::Stream => loop {
                if self.next_start > bytes.len() {
                    return Ok(None);
                }
                let rest = &bytes[self.next_start..];
                let end = memchr::memchr(b'\n', rest).unwrap_or(rest.len());
                let line = rest[..end].trim_ascii();
                self.next_start += end + 1;
                self.line += 1;
                if self.line.is_multiple_of(CANCEL_EVERY) {
                    cancel.check()?;
                }
                if !line.is_empty() {
                    break (line, self.line);
                }
            },
        };
        self.records.set(self.records.get() + 1);
        self.position.set(position);
        Ok(Some(Record {
            bytes,
            position,
            capture_time: None,
        }))
    }

    fn document_reader(
        &mut self,
        cancel: &CancelToken,
    ) -> Result<Option<Box<dyn Read + Send>>, Interrupt<DecodeError>> {
        if self.input_mode != InputMode::Document || self.records.get() != 0 {
            return Ok(None);
        }
        let reader = self.source.reader(cancel)?;
        self.records.set(1);
        self.position.set(0);
        Ok(Some(Box::new(reader)))
    }
}
