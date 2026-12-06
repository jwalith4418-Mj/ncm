import pg from 'pg';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { Credits, formatUsd, usdToUnits, withOpenRouterCredits } from '../dist/index.js';

if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL to a test database.');
const pool = new pg.Pool({connectionString:process.env.DATABASE_URL});
try {
  await pool.query(await readFile(new URL('../schema.sql',import.meta.url),'utf8'));
  const credits = new Credits(pool,{markupBps:1000});
  const user = 'demo-' + randomUUID();
  await credits.credit(user,'demo-payment-' + user,usdToUnits('5'));
  const run = () => withOpenRouterCredits(credits,
    {userId:user,requestId:'demo-chat',maxProviderCost:usdToUnits('0.10')},
    async () => ({id:'demo-generation-'+user,usage:{cost:0.020}}));
  const result = await run();
  if (!result.executed || (await run()).executed) throw new Error('Duplicate execution');
  console.log({ providerCost:formatUsd(result.request.providerCost), customerCharge:formatUsd(result.request.charge), remaining:formatUsd((await credits.balance(user)).available) });
} finally { await pool.end(); }
