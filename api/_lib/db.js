// Postgres access for accounts and sync.
//
// The database is optional: with no DATABASE_URL the app runs exactly as it
// always has - local-first on IndexedDB, no accounts, nothing server-side.
// Every helper throws DatabaseNotConfigured, which the routes turn into a
// clear 503 rather than a stack trace.

export class DatabaseNotConfigured extends Error {
  constructor() {
    super(
      'Accounts are not configured for this deployment. Set DATABASE_URL to a ' +
        'pooled Postgres connection string to enable sign-in and sync.',
    );
    this.name = 'DatabaseNotConfigured';
  }
}

export function isDatabaseConfigured() {
  return Boolean(process.env.DATABASE_URL && process.env.DATABASE_URL.trim());
}

let client = null;

/**
 * The driver is loaded on first real use, not at import time.
 *
 * Two reasons, both of which have bitten this app before: importing the module
 * must never open a connection (so a static host that merely links the file
 * cannot fail), and the routes are unit-testable against a fake executor on a
 * machine that has no database driver and no DATABASE_URL. A deployment with a
 * real DATABASE_URL resolves the same import; nothing else changes.
 */
async function sql() {
  const url = process.env.DATABASE_URL && process.env.DATABASE_URL.trim();
  if (!url) throw new DatabaseNotConfigured();
  if (!client) {
    const { neon } = await import('@neondatabase/serverless');
    client = neon(url);
  }
  return client;
}

/* ------------------------------------------------------------------ *
 * Test seam.
 *
 * The compare-and-swap contract in writeState() is the whole point of this
 * module - a regression here silently loses somebody's calendar - but it can
 * only be observed against a store that actually enforces it. Tests install an
 * executor implementing the documented per-statement semantics, which lets them
 * drive two concurrent clients deterministically without a live Postgres.
 * Production always goes through the real driver.
 * ------------------------------------------------------------------ */
let queryExecutor = null;

/** @internal tests only */
export function __setQueryExecutor(fn) {
  queryExecutor = fn;
}

/** @internal tests only */
export function __resetQueryExecutor() {
  queryExecutor = null;
}

export async function queryRows(text, params = []) {
  if (queryExecutor) return queryExecutor(text, params);
  const client = await sql();
  return client.query(text, params);
}

/**
 * Resolves the app user behind a verified Google profile, creating or linking
 * one as needed.
 *
 * Matching is by google_sub first - it survives the user changing the address
 * on their Google account - then by email. Email is only trusted as a link key
 * because the caller has already verified Google marked it verified.
 *
 * One statement, so two concurrent first sign-ins cannot both insert.
 */
export async function upsertGoogleUser(profile) {
  const email = String(profile.email).trim().toLowerCase();
  const rows = await queryRows(
    `WITH linked AS (
       UPDATE users SET name = COALESCE($3, name), image = COALESCE($4, image)
        WHERE google_sub = $2
        RETURNING *
     ), inserted AS (
       INSERT INTO users (email, google_sub, name, image)
       SELECT $1, $2, $3, $4
        WHERE NOT EXISTS (SELECT 1 FROM linked)
       ON CONFLICT (email) DO UPDATE
          SET google_sub = EXCLUDED.google_sub,
              name = COALESCE(users.name, EXCLUDED.name),
              image = COALESCE(users.image, EXCLUDED.image)
       RETURNING *
     )
     SELECT * FROM linked
     UNION ALL
     SELECT * FROM inserted`,
    [email, profile.sub, profile.name ?? null, profile.image ?? null],
  );
  if (!rows[0]) throw new Error('Could not resolve a Google account');
  return rows[0];
}

export async function findUserById(id) {
  const rows = await queryRows('select * from users where id = $1', [id]);
  return rows[0] ?? null;
}

export async function readState(userId) {
  const rows = await queryRows(
    'select payload, updated_at, version, revision from user_state where user_id = $1',
    [userId],
  );
  if (!rows[0]) return null;
  const row = rows[0];
  // A row written before migration 002 (or restored from a backup) can report
  // no revision; normalise so the compare-and-swap token is always an integer.
  return { ...row, revision: Number.isInteger(row.revision) ? row.revision : 1 };
}

const RETURNING = 'returning user_id, payload, updated_at, version, revision';

/**
 * Replaces this account's snapshot under a compare-and-swap precondition.
 *
 * `expectedRevision` is the revision the caller last observed:
 *
 *   0  - "I believe nothing is stored yet" (first upload). Uses INSERT ...
 *        ON CONFLICT DO NOTHING, so a snapshot that appeared in between is a
 *        conflict rather than a silent overwrite.
 *   n  - "I have seen revision n". The UPDATE matches revision = n and sets
 *        revision = n+1 IN THE SAME STATEMENT. Postgres holds a row lock for
 *        its duration, so of two clients holding the same n exactly one can
 *        match; the loser updates zero rows and is told so.
 *   null - the caller sent no revision. Refused rather than guessed, so a stale
 *        cached client cannot reopen the old unconditional-overwrite hole.
 *
 * `force` is the user-confirmed overwrite. Still one atomic upsert, still
 * monotonic, so a device that syncs afterwards sees a change instead of
 * silently agreeing with data it never read.
 *
 * Returns { updated_at, revision, ... } on success, or null when the
 * precondition did not hold - the caller turns that into 409.
 */
export async function writeState(userId, payload, version, expectedRevision, force) {
  const json = JSON.stringify(payload);

  if (expectedRevision === null || expectedRevision === undefined) {
    throw new Error('writeState requires an expectedRevision');
  }
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
    throw new Error('expectedRevision must be a non-negative integer');
  }

  // User-confirmed overwrite: unconditional, but still a single statement and
  // still monotonic, so no interleaving can move the revision backwards.
  if (force) {
    const rows = await queryRows(
      `insert into user_state (user_id, payload, version, revision, updated_at)
       values ($1, $2, $3, 1, now())
       on conflict (user_id) do update
         set payload = excluded.payload,
             version = excluded.version,
             revision = user_state.revision + 1,
             updated_at = now()
       ${RETURNING}`,
      [userId, json, version],
    );
    return rows[0] ?? null;
  }

  // First upload: create-only. Losing this race means the other device uploaded
  // first, and overwriting it would destroy their calendar.
  if (expectedRevision === 0) {
    const rows = await queryRows(
      `insert into user_state (user_id, payload, version, revision, updated_at)
       values ($1, $2, $3, 1, now())
       on conflict (user_id) do nothing
       ${RETURNING}`,
      [userId, json, version],
    );
    return rows[0] ?? null;
  }

  // The conditional update - this statement is the whole lost-update fix.
  const rows = await queryRows(
    `update user_state
        set payload = $2,
            version = $3,
            revision = user_state.revision + 1,
            updated_at = now()
      where user_id = $1 and revision = $4
      ${RETURNING}`,
    [userId, json, version, expectedRevision],
  );
  return rows[0] ?? null;
}

export async function deleteState(userId) {
  await queryRows('delete from user_state where user_id = $1', [userId]);
}
