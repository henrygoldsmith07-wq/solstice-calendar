// Cross-device sync for the signed-in account: one snapshot document per user.
//
// Whole-document replace, decided SERVER-SIDE under a compare-and-swap
// precondition. The server deliberately does not merge: it has no way to tell
// which of two calendars is correct, and a wrong merge silently loses
// appointments.
//
// Every write carries `base_revision` - the revision this device last read.
// db.writeState() checks that revision and advances it in the same SQL
// statement, so "did the remote change?" and "write it" are one atomic step. A
// device holding a stale revision updates zero rows and gets 409 with the
// current state, and the client asks the user which copy wins.
//
// The previous design compared `updated_at` in the CLIENT between a GET and a
// PUT. That was a TOCTOU race: two devices could both read the same timestamp,
// both conclude nothing had changed, and both PUT, with the second silently
// destroying the first's newer calendar.

import { DatabaseNotConfigured, deleteState, findUserById, readState, writeState } from './_lib/db.js';
import { MissingAuthSecret, readCookies, readSession, SESSION_COOKIE } from './_lib/session.js';

/** A full calendar is well under this; past it is abuse, not use. */
const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;

function json(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

/**
 * Mutating requests must be same-origin. The session cookie is SameSite=Lax,
 * which already stops cross-site POSTs carrying it; this refuses anything that
 * arrives with a foreign Origin as well.
 */
function crossOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    return new URL(origin).host !== host;
  } catch {
    return true;
  }
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    // Stop reading rather than buffering an unbounded upload.
    if (size > MAX_PAYLOAD_BYTES) throw new Error('too-large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * 409 for a stale write. Carries the current revision so the client can show
 * what it lost to and, after the user confirms, retry with force.
 */
async function conflict(res, userId, reason) {
  const current = await readState(userId);
  return json(res, 409, {
    error: reason,
    conflict: true,
    revision: current ? current.revision : 0,
    updated_at: current ? current.updated_at : null,
  });
}

export default async function handler(req, res) {
  try {
    const userId = readSession(readCookies(req)[SESSION_COOKIE]);
    if (!userId) return json(res, 401, { error: 'Not signed in' });
    // Resolve every time: a deleted account must not keep writing.
    const user = await findUserById(userId);
    if (!user) return json(res, 401, { error: 'Not signed in' });

    if (req.method === 'GET') {
      return json(res, 200, { state: await readState(user.id) });
    }

    if (req.method === 'PUT') {
      if (crossOrigin(req)) return json(res, 403, { error: 'Cross-origin request refused' });

      let raw;
      try {
        raw = await readBody(req);
      } catch {
        return json(res, 413, { error: 'Snapshot too large' });
      }

      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return json(res, 400, { error: 'A JSON object body is required' });
      }
      // The payload is the app's own backup shape. Checking for the events
      // array keeps anything else out of the column.
      if (!body || typeof body.payload !== 'object' || body.payload === null
        || !Array.isArray(body.payload.events)) {
        return json(res, 400, { error: 'payload must be a Solstice backup' });
      }

      // An absent or malformed revision is a conflict, never a blind write.
      // Guessing here would let an outdated cached client overwrite a calendar
      // it has never read - the exact failure this route exists to prevent.
      const base = body.base_revision;
      if (base === undefined || base === null || !Number.isInteger(base) || base < 0) {
        return conflict(res, user.id,
          'This request did not say which version it was replacing. Reload Solstice and try again.');
      }

      const version = Number.isInteger(body.version) ? body.version : 1;
      // `force` is only honoured as an explicit boolean, and only against a
      // known precondition - never as a default.
      const force = body.force === true;

      let row;
      try {
        row = await writeState(user.id, body.payload, version, base, force);
      } catch (e) {
        if (e && /expectedRevision/.test(e.message)) {
          return json(res, 400, { error: 'base_revision must be a non-negative integer' });
        }
        throw e;
      }

      if (!row) {
        return conflict(res, user.id, base === 0
          ? 'Another device already saved a calendar to this account.'
          : 'Another device saved changes to this account since you loaded it.');
      }
      return json(res, 200, { updated_at: row.updated_at, revision: row.revision });
    }

    if (req.method === 'DELETE') {
      if (crossOrigin(req)) return json(res, 403, { error: 'Cross-origin request refused' });
      // Deleting a snapshot another device has since replaced would destroy
      // their work, so an explicit revision is honoured as a precondition.
      // Omitting it stays allowed: it is the signed-in user's own copy and the
      // UI asks for confirmation first.
      const base = req.headers['x-solstice-base-revision'];
      if (base !== undefined) {
        if (!/^\d+$/.test(String(base))) {
          return json(res, 400, { error: 'Invalid revision' });
        }
        const current = await readState(user.id);
        const currentRevision = current ? current.revision : 0;
        if (currentRevision !== Number(base)) {
          return conflict(res, user.id,
            'Another device changed this account since you loaded it.');
        }
      }
      await deleteState(user.id);
      return json(res, 200, { ok: true, revision: 0 });
    }

    res.setHeader('Allow', 'GET, PUT, DELETE');
    return json(res, 405, { error: 'Method not allowed' });
  } catch (error) {
    if (error instanceof DatabaseNotConfigured || error instanceof MissingAuthSecret) {
      return json(res, 503, { error: error.message });
    }
    console.error('[sync] request failed', error);
    return json(res, 500, { error: 'Sync is unavailable' });
  }
}
