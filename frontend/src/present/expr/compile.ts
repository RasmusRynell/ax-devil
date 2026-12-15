import { type Scope, Checker } from "./check";
import type { Compiled } from "./compiled";
import { EvalContext } from "./context";
import { type Diagnostic, Diagnostics, type Source, internalError } from "./diagnostic";
import { Lowerer } from "./lower";
import { parseExpr } from "./parse";
import type { ExprType, TypeVar } from "./types";

/** A named per-row value of a catalog; the checker only needs its type. */
export interface VarInfo {
  readonly name: string;
  readonly type: TypeVar;
}

/** What one catalog or filter compiles into: the shared context, the problems found and the open types. */
export class ExprUnit {
  readonly ctx = new EvalContext();
  readonly diag = new Diagnostics();
  /** One type per attribute name, so every use of `attr.x` agrees. */
  readonly attrTypes = new Map<string, TypeVar>();
  readonly vars = new Map<string, VarInfo>();
}

/** An expression compiled on its own: its closures and the context they read. */
export interface CompiledExpression {
  readonly compiled: Compiled;
  readonly ctx: EvalContext;
}

/** What compiling can give: a result, or every problem found. */
export type CompileResult =
  | { readonly ok: true; readonly expression: CompiledExpression }
  | { readonly ok: false; readonly diagnostics: readonly Diagnostic[] };

/** Where an expression's problems are reported: the pointer of its JSON string. */
export function sourceOf(text: string, pointer = "", spans = true): Source {
  return { text, pointer, spans };
}

/** Compile one expression of type `expected` in `scope`, with no variables. */
export function compileExpression(
  text: string,
  scope: Scope,
  expected: ExprType,
  pointer = "",
): CompileResult {
  const unit = new ExprUnit();
  try {
    const compiled = compileIn(unit, sourceOf(text, pointer), scope, expected);
    if (compiled === null) return { ok: false, diagnostics: unit.diag.list };
    return { ok: true, expression: { compiled, ctx: unit.ctx } };
  } catch (error) {
    return { ok: false, diagnostics: [...unit.diag.list, internalError(error, pointer)] };
  }
}

function compileIn(unit: ExprUnit, src: Source, scope: Scope, expected: ExprType): Compiled | null {
  const ast = parseExpr(src, unit.diag);
  if (!ast) return null;
  return unit.diag.attempt(() => {
    const ir = new Checker(unit, scope, src).checkAs(ast, expected);
    return new Lowerer(unit.ctx, src, unit.diag, new Map()).lower(ir, expected);
  });
}
