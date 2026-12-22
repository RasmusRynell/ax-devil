export {
  compileCatalog,
  compileCatalogDocument,
  CATALOG_SCHEMA,
  type CatalogResult,
} from "./catalog/compile";
export { locate, type Position } from "./catalog/locate";
export { computeVars, themeIndex } from "./catalog/types";
export { FEATURES, type CompiledCatalog, type LayerSpec, type MarkSpec } from "./catalog/types";
export type { Diagnostic, DiagnosticCode } from "./expr/diagnostic";
export {
  compileFilter,
  filterRows,
  MEASURES,
  OPEN_RANGES,
  RowSet,
  withRanges,
  type ClassMask,
  type CompiledFilter,
  type FilterResult,
  type Measure,
  type MeasureRange,
  type MeasureRanges,
} from "./filter/filter";
export { crc32, readSample, SampleFormatError, type SampleView } from "./columns";
export { CodePoints, codePointString } from "./expr/codePoints";
export { fixed } from "./expr/fixed";
export { type EvalStyle, evaluate } from "./evaluate/evaluate";
export { EvalReport } from "./evaluate/evaluate";
export { Layouter } from "./layout/layout";
export type { LayoutView, Region } from "./layout/sink";
export { LanePresenter, type LaneInput } from "./lane";
export { DEFAULT_DIFFERENCES, unchangedRows, type DifferenceOptions } from "./differences";
export { pick, type Pick } from "./pick/pick";
export { MarkBuffer } from "./marks/buffer";
export { LaneQuads } from "./quads/lane";
export { QuadSink } from "./quads/quadSink";
export { AtlasFull, type FontHandle, type Glyph, type TextSource } from "./text/source";
