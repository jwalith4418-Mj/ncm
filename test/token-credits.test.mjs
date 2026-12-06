import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Credits, TokenCredits } from '../dist/index.js';

const options = {route:'chat:standard',maxInputTokens:2000,maxOutputTokens:500,inputCreditsPerToken:1n,outputCreditsPerToken:2n};
const usage = {inputTokens:1000,outputTokens:250};

test('token quote uses exact integer weights, optional markup and valid counts', () => {
  const pool = { connect: () => assert.fail('a quote should not connect to the database') };
  const credits = new TokenCredits(pool, options);
  assert.equal(credits.quote(usage), 1500n);
  assert.equal(credits.quote({inputTokens:0,outputTokens:0}), 0n);
  assert.equal(new TokenCredits(pool,{...options,inputCreditsPerToken:undefined,outputCreditsPerToken:undefined}).quote(usage),1250n);
  assert.equal(new TokenCredits(pool,{...options,markupBps:1000}).quote({inputTokens:1,outputTokens:0}),2n);
  assert.throws(()=>credits.quote({inputTokens:1.2,outputTokens:1}),{code:'INVALID_USAGE'});
  assert.throws(()=>credits.quote({inputTokens:2001,outputTokens:0}),{code:'USAGE_OUT_OF_BOUNDS'});
  assert.throws(()=>new TokenCredits(pool,{...options,inputCreditsPerToken:-1n}),{code:'INVALID_AMOUNT'});
  assert.throws(()=>new TokenCredits(pool,{...options,inputCreditsPerToken:0n,outputCreditsPerToken:0n}),{code:'INVALID_AMOUNT'});
});

test('token wallets are separate and reserve, reconcile, and settle exactly once', {skip:!process.env.TEST_DATABASE_URL},async()=>{
  const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});
  try {
    await pool.query(await readFile(new URL('../schema.sql',import.meta.url),'utf8'));
    const user=randomUUID();
    const other=randomUUID();
    const upstream=randomUUID();
    const token=new TokenCredits(pool,options);
    const usd=new Credits(pool);
    assert.deepEqual(await usd.credit(user,user,500n),{applied:true});
    assert.deepEqual(await token.grant(user,user,5000n),{applied:true});
    assert.deepEqual(await token.grant(user,user,5000n),{applied:false});
    await assert.rejects(token.grant(user,user,5001n),{code:'ID_CONFLICT'});
    await assert.rejects(token.begin(other,'job'),{code:'INSUFFICIENT_CREDITS'});
    const results=await Promise.all([token.begin(user,'job'),token.begin(user,'job')]);
    assert.equal(results.filter(r=>r.accepted).length,1);
    assert.equal((await token.balance(user)).available,2000n);
    await assert.rejects(token.begin(user,'second-job'),{code:'INSUFFICIENT_CREDITS'});
    await assert.rejects(new TokenCredits(pool,{...options,outputCreditsPerToken:3n}).complete(user,'job',upstream,usage),{code:'POLICY_CONFLICT'});
    await assert.rejects(token.complete(user,'job',upstream,{...usage,inputTokens:2001}),{code:'USAGE_OUT_OF_BOUNDS'});
    assert.equal((await token.getRequest(user,'job')).status,'pending');
    await assert.rejects(token.releaseUncharged(user,'job'),{code:'POSSIBLY_BILLED'});
    const states=await Promise.all([token.complete(user,'job',upstream,usage),token.complete(user,'job',upstream,usage)]);
    assert.deepEqual(states[0],states[1]);
    assert.equal(states[0].baseCredits,1500n);
    assert.equal(states[0].charge,1500n);
    assert.equal('providerCost' in states[0],false);
    await assert.rejects(token.complete(user,'job',upstream,{...usage,inputTokens:1001}),{code:'COST_CONFLICT'});
    assert.deepEqual(await token.balance(user),{balance:3500n,reserved:0n,available:3500n});
    assert.deepEqual(await usd.balance(user),{balance:500n,reserved:0n,available:500n});
    await token.begin(user,'second-job');
    await assert.rejects(token.track(user,'second-job',upstream),{code:'ID_CONFLICT'});
    assert.equal((await token.releaseUncharged(user,'second-job')).status,'released');
    assert.equal((await token.balance(user)).available,3500n);
  } finally {await pool.end();}
});
