/** The catalogs a stream has asked the backend for, compiled once per id and shared by every lane that uses them. */

import { readFreshCatalog } from "./freshCatalog";
import type { LaneState } from "./contract";
import { compileCatalog, locate, type CompiledCatalog, type Diagnostic } from "../present";
import {
  MAX_CATALOG_SUBSCRIPTIONS,
  MAX_EXPORT_CATALOGS,
  type CatalogRefWire,
} from "../generated/api";
import type { CatalogInfoWire } from "../stream/protocol";

/** How many diagnostics of a failed compile the lane's notice lists. */
const SHOWN_DIAGNOSTICS = 5;

/** What a lane may draw with. `catalog` is the last compile that worked; `problem` says why a newer document failed. */
type CatalogEntry =
  | { state: "loading" }
  | { state: "ready"; catalog?: CompiledCatalog; problem?: string };

/** What the backend last said of a catalog: revisions restart with the backend, so the text counts too. */
type Reply = { revision: number; document: string | null; problem: string | null };

type Held = {
  reply?: Reply;
  /** Whether the latest reply was delivered by the playback feed, which retains it for export. */
  delivered?: boolean;
  /** The revision of the last successful compile on this connection. */
  compiled?: number;
  /** An eviction affects export only. A reload is pending until its reply reaches this viewer. */
  expiry?: LaneState["catalogExpiry"];
  /** Last document revision, retained across an availability withdrawal. */
  revision?: number;
  /** Counts ordered feed availability transitions, independently of document revisions. */
  availability: number;
  entry: CatalogEntry;
};

/** The diagnostics of a failed compile, one per line with the document position when it has one. */
function describe(diagnostics: readonly Diagnostic[], document: string): string {
  return diagnostics
    .slice(0, SHOWN_DIAGNOSTICS)
    .map((d) => {
      const at = locate(d, document);
      return `${d.pointer}${at ? ` (${at.line}:${at.column})` : ""}: ${d.message}`;
    })
    .join("\n");
}

export class Catalogs {
  #epoch = 0;
  readonly #request: (id: string, replace?: string) => void;
  readonly #held = new Map<string, Held>();
  readonly #subscriptions = new Set<string>();
  #followed = new Set<string>();
  #visible = new Set<string>();
  #listing: readonly CatalogInfoWire[] = [];

  /** `request` asks the backend for a catalog document, which also subscribes the connection to its changes. */
  constructor(request: (id: string, replace?: string) => void) {
    this.#request = request;
  }

  /** The catalogs a lane may choose, as the backend last listed them. */
  get listing(): readonly CatalogInfoWire[] {
    return this.#listing;
  }

  /** The revision that compiled on this connection, independent of export retention. */
  compiledRevision(id: string): number | undefined {
    return this.#held.get(id)?.compiled;
  }

  /** Whether the export socket lost its copy of the compiled text. */
  expiry(id: string): LaneState["catalogExpiry"] {
    const held = this.#held.get(id);
    // At the subscription limit there is no reply pending. A previously retained drawing can still be exported.
    if (held && !this.#subscriptions.has(id) && (held.compiled === undefined || held.expiry))
      return "evicted";
    return held?.expiry;
  }

  /** The catalog `id`, asking for it first when this stream has not. */
  get(id: string): CatalogEntry {
    let held = this.#held.get(id);
    if (!held) {
      held = { entry: { state: "loading" }, availability: 0 };
      this.#held.set(id, held);
      this.reload(id);
    }
    return held.entry;
  }

  /** Asks for the catalog again without forgetting the revision already received. */
  reload(id: string): void {
    const held = this.#held.get(id);
    if (held?.expiry) held.expiry = "loading";
    this.#subscriptions.delete(id);
    const full = this.#subscriptions.size === MAX_CATALOG_SUBSCRIPTIONS;
    let replace: string | undefined;
    if (this.#subscriptions.size >= MAX_EXPORT_CATALOGS) {
      // A hidden lane can yield its export text. Preserve its subscription if there is room to keep following it.
      const active = full ? this.#followed : this.#visible;
      const unused = [...this.#subscriptions].filter((old) => !active.has(old));
      replace =
        unused.find((old) => {
          const held = this.#held.get(old);
          return held?.compiled !== undefined && !held.expiry;
        }) ?? unused[0];
    }
    if (full) {
      const [oldest] = this.#subscriptions;
      this.#subscriptions.delete(replace ?? oldest);
    }
    this.#subscriptions.add(id);
    this.#request(id, replace);
  }

  /** Follow each selected catalog. Only visible lanes need retained text, and only request it when all fit. */
  follow(ids: readonly string[], visible: readonly string[], fallback: string): void {
    const chosen = new Set(ids);
    this.#visible = new Set(visible);
    this.#followed = chosen.size <= MAX_CATALOG_SUBSCRIPTIONS ? chosen : this.#visible;
    // The fallback needs its first reply. Its built-in text can then be drawn even without a subscription.
    const awaitingFallback = this.#held.get(fallback)?.entry.state === "loading";
    if (awaitingFallback) this.#followed = new Set([...this.#followed, fallback]);
    if (this.#held.size > MAX_CATALOG_SUBSCRIPTIONS) {
      for (const id of this.#held.keys())
        if (id !== fallback && !chosen.has(id) && !this.#subscriptions.has(id))
          this.#held.delete(id);
    }
    for (const id of chosen) {
      const held = this.#held.get(id);
      if (!held) {
        this.get(id);
        continue;
      }
      const needsExport =
        held.expiry === "evicted" &&
        held.entry.state === "ready" &&
        !held.entry.problem &&
        this.#visible.has(id) &&
        this.#visible.size <= MAX_EXPORT_CATALOGS;
      const needsSubscription =
        !this.#subscriptions.has(id) &&
        this.#followed.has(id) &&
        this.#followed.size <= MAX_CATALOG_SUBSCRIPTIONS;
      if (needsExport || needsSubscription) this.reload(id);
    }
    // Replacing every lane at capacity can displace the unanswered fallback itself.
    if (awaitingFallback && !this.#subscriptions.has(fallback)) this.reload(fallback);
  }

  /**
   * Resubscribe on the new connection. Keep the drawing but require fresh confirmation for export,
   * including when the next document is identical.
   */
  open(listing: readonly CatalogInfoWire[]): void {
    this.#epoch++;
    this.#listing = listing;
    for (const held of this.#held.values()) {
      held.compiled = undefined;
      held.revision = undefined;
      held.delivered = false;
      held.expiry = undefined;
    }
    for (const id of this.#subscriptions) this.#request(id);
  }

  /** Rereads for an action, reconciles with socket pushes, and accepts only the current valid document. */
  async validate(id: string, current: () => boolean): Promise<boolean> {
    const epoch = this.#epoch;
    this.get(id);
    const availability = this.#held.get(id)?.availability;
    const fresh = await readFreshCatalog(id);
    if (!current() || epoch !== this.#epoch) return false;
    // A reply started before a withdrawal cannot restore availability; only the ordered feed can do that.
    if (availability === this.#held.get(id)?.availability)
      this.#accept(id, fresh.revision, fresh.document, null, false);
    const held = this.get(id);
    if (held.state !== "ready" || !held.catalog || held.problem)
      throw new Error(held.state === "ready" ? held.problem : "The catalog is loading");
    return true;
  }

  /** The backend lists other catalogs now. */
  list(listing: readonly CatalogInfoWire[]): void {
    this.#listing = listing;
  }

  /**
   * Takes answers and pushes in revision order within a connection; reopening permits a restarted backend's lower
   * revisions. A document that does not compile, or no document at all, leaves the last compile in
   * place and says why. Reports whether the entry changed.
   */
  receive(
    id: string,
    revision: number,
    document: string | null,
    problem: string | null = null,
    evicted?: CatalogRefWire,
  ): boolean {
    const changed = this.#accept(id, revision, document, problem, true);
    if (!evicted) return changed;
    const held = this.#held.get(evicted.id);
    if (held?.compiled !== evicted.revision) return changed;
    held.expiry = "evicted";
    if (held.reply?.revision === evicted.revision) held.delivered = false;
    return true;
  }

  #accept(
    id: string,
    revision: number,
    document: string | null,
    problem: string | null,
    delivered: boolean,
  ): boolean {
    const held = this.#held.get(id);
    const last = held?.reply;
    if (!held) return false;
    // Revision zero is an availability withdrawal, not an older document. Socket messages are ordered.
    const withdrawn = revision === 0 && document === null && problem === null;
    if (!withdrawn && revision < (held.revision ?? 0)) return false;
    if (!withdrawn) held.revision = revision;
    if (
      last?.revision === revision &&
      last.document === document &&
      last.problem === problem &&
      (!delivered || held.delivered)
    )
      return false;
    if ((last?.document === null) !== (document === null)) held.availability++;
    held.reply = { revision, document, problem };
    held.delivered = delivered;
    if (delivered && held.expiry === "loading") held.expiry = "evicted";
    const catalog = held.entry.state === "ready" ? held.entry.catalog : undefined;
    if (document === null) {
      held.entry = { state: "ready", catalog, problem: problem ?? `There is no catalog ${id}` };
      return true;
    }
    const result = compileCatalog(document);
    // Only feed delivery proves the export owner retained this document. HTTP still validates immediately.
    if (result.ok && delivered) {
      held.compiled = revision;
      held.expiry = undefined;
    }
    held.entry = result.ok
      ? { state: "ready", catalog: delivered ? result.catalog : catalog }
      : { state: "ready", catalog, problem: describe(result.diagnostics, document) };
    return true;
  }
}
