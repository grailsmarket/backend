/**
 * Private offers (offers.is_private, migration 0914) are visible only to the offer's buyer and to
 * the current owner of the name (ens_names.owner_address, the same owner check that accepting an
 * offer uses). Every public surface leaves them out: offer lists for other callers, the highest
 * offer cache, Elasticsearch offer counts, analytics, trending and the activity feed.
 */

/** The value to bind to sqlOfferVisibleTo's parameter: the caller's lowercased address, or null. */
export function offerViewer(address: string | null | undefined): string | null {
  return address ? address.toLowerCase() : null;
}

/**
 * SQL predicate: the offer row `offerAlias`, joined to its ens_names row as `nameAlias`, is visible
 * to the caller whose address (from offerViewer) is bound to `viewerParam`, e.g. '$4'. With a null
 * viewer (anonymous caller) only public offers match.
 */
export function sqlOfferVisibleTo(offerAlias: string, nameAlias: string, viewerParam: string): string {
  return (
    `(NOT ${offerAlias}.is_private OR (${viewerParam}::text IS NOT NULL AND ` +
    `(LOWER(${offerAlias}.buyer_address) = ${viewerParam}::text OR LOWER(${nameAlias}.owner_address) = ${viewerParam}::text)))`
  );
}

/** SQL predicate for public aggregates: the offer row `offerAlias` is not private. */
export function sqlOfferIsPublic(offerAlias: string): string {
  return `NOT ${offerAlias}.is_private`;
}
