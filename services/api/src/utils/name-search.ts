/**
 * Text search (`q`) on ENS names: what it matches, for Elasticsearch and for the PostgreSQL fallback.
 *
 * A name matches when its label (the name without `.eth`) contains the query as written: a strict
 * substring match with no fuzzy or partial matching. A one-character query matches labels that
 * start with it. Elasticsearch ranks results exact name > starts with the query > contains it,
 * with constant scores per tier.
 */

/** The label to search for: the query lowercased and trimmed, without a trailing `.eth`. */
export function searchLabel(q: string): string {
  return q.trim().toLowerCase().replace(/\.eth$/, '');
}

const ES_WILDCARD_SPECIAL = /[*?\\]/g;
const SQL_LIKE_SPECIAL = /[\\%_]/g;

// `name.ngram` is indexed with a 2-10 character ngram tokenizer that splits on anything but
// letters and digits (wal-listener elasticsearch-sync.ts). A label of 2-10 letters and digits is
// therefore one of a name's ngrams exactly when the name contains it, and a term query on it is
// a cheap substring test. The `eth` of the `.eth` suffix is an ngram of every name, so labels
// inside it ("et", "th", "eth") can't use that test.
function ngramCanMatch(label: string): boolean {
  const length = [...label].length;
  return length >= 2 && length <= 10 && /^[\p{L}\p{Nd}]+$/u.test(label) && !'eth'.includes(label);
}

/** The Elasticsearch query clause for `q`, or null when the query is empty. */
export function esNameSearchClause(q: string): Record<string, any> | null {
  const label = searchLabel(q);
  if (!label) return null;

  let match: Record<string, any>;
  if ([...label].length === 1) {
    match = { prefix: { 'name.keyword': label } };
  } else if (ngramCanMatch(label)) {
    match = { term: { 'name.ngram': label } };
  } else {
    // Ending the pattern in `.eth` keeps the match inside the label.
    match = { wildcard: { 'name.keyword': { value: `*${label.replace(ES_WILDCARD_SPECIAL, '\\$&')}*.eth` } } };
  }

  return {
    bool: {
      filter: [match],
      should: [
        { constant_score: { filter: { term: { 'name.keyword': `${label}.eth` } }, boost: 100 } },
        { constant_score: { filter: { prefix: { 'name.keyword': label } }, boost: 10 } },
      ],
    },
  };
}

/** The SQL LIKE pattern for `q` (matched against the full name), or null when the query is empty. */
export function sqlNameSearchPattern(q: string): string | null {
  const label = searchLabel(q);
  if (!label) return null;

  const escaped = label.replace(SQL_LIKE_SPECIAL, '\\$&');
  return [...label].length === 1 ? `${escaped}%` : `%${escaped}%.eth`;
}
