/**
 * Repair ENSv2 rows whose expiry_date is behind the ETHRegistry.
 *
 * An ENSv2 row (ens_version = 2) shows the ETHRegistry expiry. Before the ens_version guard in
 * the v1 indexer's BaseRegistrar NameRenewed handler, a name renewed through ETHRenewerV1 and
 * migrated a few blocks later could end up with its v1 expiry: when the v1 indexer trailed the
 * ENSv2 one, it applied the renewal after the migration had set the v2 expiry (the v1 expiry
 * plus the migration bonus), rolling it back. Such names show as in grace or premium while
 * still registered.
 *
 * For every ENSv2 row, read ETHRegistry.getState(token_id) and compare:
 *   behind          chain token is the row's token and its expiry is later than the row's.
 *                   Set to the chain expiry with --apply.
 *   ahead           the row's expiry is later than the chain's. Report only.
 *   token_changed   the chain's current token isn't the row's token_id. Report only.
 *   db_expiry_null  Report only.
 *   read_failed     Report only.
 * Matching rows aren't listed. Forward-only: nothing is moved to an earlier date.
 *
 * Every ENSv2 row gets an ens_token_ids entry when the ENSv2 indexer registers or migrates it,
 * so the sweep starts from that table instead of scanning ens_names.
 *
 * Read-only unless --apply. An --apply update only lands if the row is still ENSv2, still has
 * the same token_id and still has the expiry that was compared. --chain must match the loaded
 * config's CHAIN_ID; the target chain, database, RPC and registry are printed first. Local runs
 * load the root .env (mainnet prod).
 *
 * Usage (from services/indexer):
 *   npm run repair:v2-expiry -- --chain 1 [--names a.eth,b.eth] [--apply] [--max-fixes 500] [--csv out.csv]
 */

import * as fs from 'fs';
import { createPublicClient, http, parseAbi, type Address, type PublicClient } from 'viem';
import {
  config,
  viemChain,
  getPostgresPool,
  closeAllConnections,
  safeNormalize,
  EnsV2Status,
} from '../../../shared/src';

const USAGE =
  'Usage: repair-v2-expiry --chain <chainId> [--names a.eth,b.eth] [--apply] [--max-fixes N] [--csv out.csv]';

const CALLS = 500; // calls per multicall
const ID_PAGE = 2000; // ens_names ids per query
const DAY = 86400;

const ETH_REGISTRY_ABI = parseAbi([
  'function getState(uint256 anyId) view returns ((uint8 status, uint64 expiry, address latestOwner, uint256 tokenId, uint256 resource))',
]);

type Category = 'behind' | 'ahead' | 'token_changed' | 'db_expiry_null' | 'read_failed';

const FIXABLE = new Set<Category>(['behind']);

interface Row {
  id: number;
  name: string;
  token_id: string;
  expiry_date: Date | null;
}

interface Finding {
  category: Category;
  row: Row;
  chainExpiry?: bigint;
  chainStatus?: number;
  chainTokenId?: string;
}

function parseArgs(argv: string[]) {
  const get = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const chain = get('--chain');
  const names = get('--names');
  const maxFixes = get('--max-fixes');
  return {
    chain: chain === undefined ? undefined : Number(chain),
    names: names
      ? names.split(',').map((n) => n.trim()).filter(Boolean).map((n) => safeNormalize(n.endsWith('.eth') ? n : `${n}.eth`))
      : null,
    apply: argv.includes('--apply'),
    maxFixes: maxFixes === undefined ? 500 : Number(maxFixes),
    csv: get('--csv') ?? null,
  };
}

/** host:port, plus the path when `withPath` (the database name; RPC paths can hold an API key). */
function host(url: string | undefined, withPath = false): string {
  if (!url) return '(not set)';
  try {
    const u = new URL(url);
    return `${u.hostname}${u.port ? `:${u.port}` : ''}${withPath && u.pathname.length > 1 ? u.pathname : ''}`;
  } catch {
    return '(unparseable)';
  }
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function toSeconds(d: Date): bigint {
  return BigInt(Math.floor(d.getTime() / 1000));
}

function iso(seconds: bigint | undefined): string {
  if (seconds === undefined) return '';
  const d = new Date(Number(seconds) * 1000);
  return Number.isNaN(d.getTime()) ? String(seconds) : d.toISOString();
}

function statusName(status: number | undefined): string {
  if (status === undefined) return '';
  const entry = Object.entries(EnsV2Status).find(([, v]) => v === status);
  return entry ? entry[0] : String(status);
}

/** Difference as "+62d" or "+1y 62d 6h" style text, for the report. */
function diffText(seconds: bigint): string {
  const sign = seconds < 0n ? '-' : '+';
  let s = seconds < 0n ? -seconds : seconds;
  const days = s / BigInt(DAY);
  s -= days * BigInt(DAY);
  const hours = s / 3600n;
  return `${sign}${days}d${hours ? ` ${hours}h` : ''}`;
}

const CSV_HEADER = 'category,id,name,db_expiry,chain_expiry,diff,chain_status,token_id,chain_token_id';

function csvLine(f: Finding): string {
  const diff =
    f.chainExpiry !== undefined && f.row.expiry_date ? diffText(f.chainExpiry - toSeconds(f.row.expiry_date)) : '';
  return [
    f.category,
    f.row.id,
    JSON.stringify(f.row.name),
    f.row.expiry_date ? f.row.expiry_date.toISOString() : '',
    iso(f.chainExpiry),
    diff,
    statusName(f.chainStatus),
    f.row.token_id,
    f.chainTokenId ?? '',
  ].join(',');
}

/** Compare rows with ETHRegistry.getState at `blockNumber`. Matching rows return nothing. */
async function checkRows(
  client: PublicClient,
  registry: Address,
  rows: Row[],
  blockNumber: bigint
): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const page of chunk(rows, CALLS)) {
    const results = await client.multicall({
      allowFailure: true,
      blockNumber,
      multicallAddress: config.blockchain.multicall3Address as Address,
      contracts: page.map((row) => ({
        address: registry,
        abi: ETH_REGISTRY_ABI,
        functionName: 'getState' as const,
        args: [BigInt(row.token_id)],
      })),
    });
    page.forEach((row, i) => {
      const r = results[i];
      if (r.status !== 'success') {
        findings.push({ category: 'read_failed', row });
        return;
      }
      const state = r.result as { status: number; expiry: bigint; tokenId: bigint };
      const base = {
        row,
        chainExpiry: state.expiry,
        chainStatus: Number(state.status),
        chainTokenId: state.tokenId.toString(),
      };
      if (state.tokenId.toString() !== row.token_id) {
        findings.push({ category: 'token_changed', ...base });
      } else if (!row.expiry_date) {
        findings.push({ category: 'db_expiry_null', ...base });
      } else {
        const db = toSeconds(row.expiry_date);
        if (state.expiry > db) findings.push({ category: 'behind', ...base });
        else if (state.expiry < db) findings.push({ category: 'ahead', ...base });
      }
    });
  }
  return findings;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.chain === undefined || Number.isNaN(args.chain) || Number.isNaN(args.maxFixes)) {
    console.error(USAGE);
    process.exit(1);
  }
  if (args.chain !== config.blockchain.chainId) {
    console.error(
      `Refusing to run: --chain ${args.chain} but the loaded config is chain ${config.blockchain.chainId} ` +
        `(database ${host(config.database.url, true)}). Check which environment variables / .env this shell is using.`
    );
    process.exit(1);
  }
  const registry = config.blockchain.ensv2?.ethRegistryAddress?.toLowerCase() as Address | undefined;
  if (!registry) {
    console.error(`Refusing to run: ENSv2 is not configured for chain ${config.blockchain.chainId}.`);
    process.exit(1);
  }

  const client = createPublicClient({ chain: viemChain, transport: http(config.blockchain.rpcUrl) }) as PublicClient;
  const blockNumber = await client.getBlockNumber();

  console.log(`Mode:      ${args.apply ? 'APPLY (writes)' : 'DRY RUN (read-only)'}`);
  console.log(`Chain:     ${config.blockchain.chainId}`);
  console.log(`Database:  ${host(config.database.url, true)}`);
  console.log(`RPC:       ${host(config.blockchain.rpcUrl)}`);
  console.log(`Registry:  ${registry}`);
  console.log(`Block:     ${blockNumber}`);
  console.log(`Scope:     ${args.names ? args.names.join(', ') : 'all ENSv2 rows'}\n`);

  const pool = getPostgresPool();
  let rows: Row[];
  if (args.names) {
    const { rows: found } = await pool.query<Row & { ens_version: number; token_contract: string | null }>(
      `SELECT id, name, token_id, expiry_date, ens_version, token_contract FROM ens_names WHERE name = ANY($1)`,
      [args.names]
    );
    for (const n of args.names) {
      const r = found.find((x) => x.name === n);
      if (!r) console.log(`  ${n}: no ens_names row`);
      else if (Number(r.ens_version) !== 2 || r.token_contract?.toLowerCase() !== registry) {
        console.log(`  ${n}: ens_version ${r.ens_version}, token_contract ${r.token_contract}, skipped (ENSv2 rows only)`);
      }
    }
    rows = found.filter((r) => Number(r.ens_version) === 2 && r.token_contract?.toLowerCase() === registry);
  } else {
    // ids first, then rows by primary key: joined in one query, the planner seq-scans ens_names
    // (it badly underestimates ens_version = 2) and there is no index on ens_version.
    const { rows: idRows } = await pool.query<{ ens_name_id: number }>(
      'SELECT DISTINCT ens_name_id FROM ens_token_ids ORDER BY ens_name_id'
    );
    rows = [];
    for (const ids of chunk(idRows.map((r) => r.ens_name_id), ID_PAGE)) {
      const { rows: page } = await pool.query<Row>(
        `SELECT id, name, token_id, expiry_date FROM ens_names
          WHERE id = ANY($1::int[]) AND ens_version = 2 AND lower(token_contract) = $2
          ORDER BY id`,
        [ids, registry]
      );
      rows.push(...page);
    }
  }
  console.log(`Checking ${rows.length} ENSv2 rows against the ETHRegistry...`);

  const findings = await checkRows(client, registry, rows, blockNumber);
  if (args.csv) {
    fs.writeFileSync(args.csv, [CSV_HEADER, ...findings.map(csvLine)].join('\n') + '\n');
    console.log(`Wrote ${findings.length} findings to ${args.csv}`);
  }

  const byCategory = new Map<Category, Finding[]>();
  for (const f of findings) {
    const list = byCategory.get(f.category);
    if (list) list.push(f);
    else byCategory.set(f.category, [f]);
  }

  console.log(`\nChecked ${rows.length} rows, ${rows.length - findings.length} match the chain. Findings:`);
  for (const [cat, list] of [...byCategory].sort()) console.log(`  ${String(list.length).padStart(7)}  ${cat}`);

  for (const [cat, list] of [...byCategory].sort()) {
    console.log(`\n${cat}${FIXABLE.has(cat) ? ' (fixed with --apply)' : ' (report only)'}:`);
    if (cat === 'behind') {
      // Group by how far behind: a single dominant difference points at one cause.
      const diffs = new Map<string, number>();
      for (const f of list) {
        const d = diffText(f.chainExpiry! - toSeconds(f.row.expiry_date!));
        diffs.set(d, (diffs.get(d) ?? 0) + 1);
      }
      const top = [...diffs].sort((a, b) => b[1] - a[1]).slice(0, 10);
      console.log(`  by difference: ${top.map(([d, n]) => `${d} x${n}`).join(', ')}`);
    }
    for (const f of list.slice(0, 30)) {
      const db = f.row.expiry_date ? f.row.expiry_date.toISOString() : 'null';
      const chain = f.chainExpiry !== undefined ? ` chain ${iso(f.chainExpiry)} (${statusName(f.chainStatus)})` : '';
      const token = f.category === 'token_changed' ? ` token_id ${f.row.token_id} chain token ${f.chainTokenId}` : '';
      console.log(`  #${f.row.id} ${f.row.name}  db ${db}${chain}${token}`);
    }
    if (list.length > 30) console.log(`  ...and ${list.length - 30} more`);
  }

  const fixes = byCategory.get('behind') ?? [];
  if (!args.apply) {
    console.log(`\nDry run: would set expiry on ${fixes.length} rows. Re-run with --apply to write.`);
    return;
  }
  if (fixes.length > args.maxFixes) {
    console.error(
      `\nRefusing to apply: ${fixes.length} expiry fixes is more than --max-fixes ${args.maxFixes}. ` +
        'Review the list (or --csv) and raise --max-fixes if it is right.'
    );
    process.exitCode = 1;
    return;
  }

  let updated = 0;
  let raced = 0;
  for (const f of fixes) {
    // Only if the row is still this ENSv2 token with the expiry we compared against.
    const res = await pool.query(
      `UPDATE ens_names SET expiry_date = $2, updated_at = NOW()
        WHERE id = $1 AND ens_version = 2 AND token_id = $3 AND expiry_date = $4`,
      [f.row.id, new Date(Number(f.chainExpiry!) * 1000), f.row.token_id, f.row.expiry_date]
    );
    if (res.rowCount) {
      updated++;
    } else {
      raced++;
      console.log(`  #${f.row.id} ${f.row.name}: changed since the check, left alone`);
    }
  }
  console.log(
    `\nApplied: expiry set on ${updated} rows${raced ? ` (${raced} skipped, changed since the check)` : ''}. ` +
      'Elasticsearch picks up the changes via the wal-listener.'
  );
}

if (require.main === module) {
  main()
    .catch((e) => {
      console.error(e);
      process.exitCode = 1;
    })
    .finally(() => closeAllConnections());
}
