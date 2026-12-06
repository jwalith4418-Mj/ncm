import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { TokenCredits } from '../dist/index.js';

if (!process.env.NCM_DEMO_DATABASE_URL) {
  throw new Error('Set NCM_DEMO_DATABASE_URL to a disposable local PostgreSQL database.');
}

const pool = new pg.Pool({ connectionString: process.env.NCM_DEMO_DATABASE_URL });

try {
  await pool.query(await readFile(new URL('../schema.sql', import.meta.url), 'utf8'));

  const userId = `demo-${randomUUID()}`;
  const requestId = `chat-${randomUUID()}`;
  const grantRef = `grant-${userId}`;
  const wallet = new TokenCredits(pool, {
    route: 'demo:fixture',
    maxInputTokens: 2_000,
    maxOutputTokens: 500,
    inputCreditsPerToken: 1n,
    outputCreditsPerToken: 2n,
  });

  await wallet.grant(userId, grantRef, 5_000n);

  const hold = await wallet.begin(userId, requestId);
  if (!hold.accepted) throw new Error('The first request unexpectedly already exists.');

  // A local fixture stands in for the provider. No API call or credentials are used.
  const response = {
    id: `fixture-${requestId}`,
    usage: { inputTokens: 1_000, outputTokens: 250 },
  };
  const settled = await wallet.complete(userId, requestId, response.id, response.usage);
  const afterSettlement = await wallet.balance(userId);

  // Retrying the same request ID must not start another provider call or debit again.
  const retry = await wallet.begin(userId, requestId);
  const afterRetry = await wallet.balance(userId);
  if (retry.accepted || afterRetry.balance !== afterSettlement.balance) {
    throw new Error('Retrying the request changed the wallet balance.');
  }

  console.log({
    chargedCredits: settled.charge,
    retryAccepted: retry.accepted,
    balance: afterRetry.balance,
    reserved: afterRetry.reserved,
    available: afterRetry.available,
  });
} finally {
  await pool.end();
}
