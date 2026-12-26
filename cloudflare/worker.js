// Cloudflare Workers version of src/index.js. It reuses the parsing, Discord, email
// and config code; the on-disk queue is replaced by D1 and the retry timer by a cron.
import { config } from '../src/config.js';
import { logger } from '../src/logger.js';
import { parseEnrollment, shouldSendWelcome } from '../src/services/enrollment.js';
import { discordChannelForProduct, discordEnabledForProduct, createUniqueInvite } from '../src/services/discord.js';
import { sendWelcomeEmail } from '../src/services/mailer.js';

const DEDUPE_MS = 30 * 24 * 3600_000;
const STUCK_MS = 10 * 60_000;   // a run that died mid-send is picked up again after this
const BATCH = 5;

const json = (body, status = 200) => Response.json(body, { status });

// Unlike the Node server, this refuses everything when no token is configured:
// the URL is public and each accepted call emails a course invite.
function tokenOk(request, url) {
  const given = url.searchParams.get('token') || request.headers.get('x-webhook-token')
    || (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  return Boolean(config.webhookToken) && given === config.webhookToken;
}

async function readPayload(request) {
  const type = request.headers.get('content-type') || '';
  if (type.includes('application/json')) return (await request.json().catch(() => null)) || {};
  const out = {};
  for (const [k, v] of new URLSearchParams(await request.text())) {
    const nested = k.match(/^([^[]+)\[([^\]]+)\]$/);
    if (nested) (out[nested[1]] ||= {})[nested[2]] = v;
    else out[k] = v;
  }
  return out;
}

async function accept(payload, env, now) {
  const enrollment = parseEnrollment(payload);
  const decision = shouldSendWelcome(enrollment, config.welcomeEvents);
  if (!decision.ok) return { skipped: decision.reason };
  if (!discordEnabledForProduct(enrollment.product)) {
    logger.info(`Skipped: no Discord mapping for product=${enrollment.product || '?'}`);
    return { skipped: 'product_not_discord_mapped' };
  }
  const key = [enrollment.event || 'event', enrollment.email, enrollment.product].join('|').toLowerCase();
  const res = await env.DB.prepare(`INSERT INTO jobs (key, enrollment, next_at, updated_at) VALUES (?1, ?2, ?3, ?3)
    ON CONFLICT (key) DO UPDATE SET enrollment = ?2, status = 'pending', attempts = 0, next_at = ?3, updated_at = ?3, last_error = NULL
    WHERE jobs.status = 'dead' OR (jobs.status = 'sent' AND jobs.updated_at < ?4)`)
    .bind(key, JSON.stringify(enrollment), now, now - DEDUPE_MS).run();
  return res.meta.changes ? { queued: true } : { deduped: true };
}

export async function processDue(env, now = Date.now()) {
  const db = env.DB;
  await db.prepare("UPDATE jobs SET status = 'pending' WHERE status = 'sending' AND updated_at < ?").bind(now - STUCK_MS).run();
  // Claim in one statement so the webhook call and the cron can't both send a job.
  const { results } = await db.prepare(`UPDATE jobs SET status = 'sending', updated_at = ?1
    WHERE key IN (SELECT key FROM jobs WHERE status = 'pending' AND next_at <= ?1 ORDER BY next_at LIMIT ${BATCH})
    RETURNING key, enrollment, attempts`).bind(now).all();

  for (const job of results) {
    const enrollment = JSON.parse(job.enrollment);
    try {
      if (!enrollment.discordInvite) {
        const invite = await createUniqueInvite(discordChannelForProduct(enrollment.product), {
          reason: encodeURIComponent(`Enrollment: ${enrollment.email}`),
        });
        enrollment.discordInvite = invite.url;
        // Saved first, so an email retry reuses the same single-use link.
        await db.prepare('UPDATE jobs SET enrollment = ? WHERE key = ?').bind(JSON.stringify(enrollment), job.key).run();
      }
      await sendWelcomeEmail(enrollment);
      await db.prepare("UPDATE jobs SET status = 'sent', updated_at = ?, last_error = NULL WHERE key = ?").bind(now, job.key).run();
    } catch (err) {
      const attempts = job.attempts + 1;
      const status = attempts >= config.retry.maxAttempts ? 'dead' : 'pending';
      const wait = config.retry.backoffMs[Math.min(attempts, config.retry.backoffMs.length - 1)];
      await db.prepare('UPDATE jobs SET status = ?, attempts = ?, next_at = ?, updated_at = ?, last_error = ? WHERE key = ?')
        .bind(status, attempts, now + wait, now, String(err.message).slice(0, 500), job.key).run();
      logger.error(`Attempt ${attempts} failed (${status}): ${err.message}`);
    }
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/health') return json({ ok: true });

    if (url.pathname === '/webhook/learnyst' && request.method === 'POST') {
      if (!tokenOk(request, url)) return json({ ok: false, error: 'unauthorized' }, 401);
      const result = await accept(await readPayload(request), env, Date.now());
      if (result.queued) ctx.waitUntil(processDue(env));
      return json({ ok: true, ...result });
    }

    if (url.pathname === '/status') {
      if (!tokenOk(request, url)) return json({ ok: false, error: 'unauthorized' }, 401);
      const { results: counts } = await env.DB.prepare('SELECT status, COUNT(*) AS n FROM jobs GROUP BY status').all();
      const { results: problems } = await env.DB.prepare('SELECT key, status, attempts, last_error FROM jobs WHERE last_error IS NOT NULL LIMIT 50').all();
      return json({ ok: true, counts, problems });
    }

    return json({ ok: false, error: 'not_found' }, 404);
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(processDue(env));
  },
};
