import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {Credits,usdToUnits,settleOpenRouter} from '../dist/index.js';
const n=usdToUnits;
test('real Postgres: concurrent holds, dedup, settlement and release', {skip:!process.env.TEST_DATABASE_URL},async()=>{
  const {Pool}=pg;
  const pool=new Pool({connectionString:process.env.TEST_DATABASE_URL});
  const user=randomUUID(), other=randomUUID(), pay=randomUUID(), gen='gen-'+user;
  const a = new Credits(pool);
  try {
    await pool.query(await readFile(new URL('../schema.sql',import.meta.url),'utf8'));
    const credits=await Promise.all([a.credit(user,pay,n('1')),a.credit(user,pay,n('1'))]);
    assert.equal(credits.filter(r=>r.applied).length,1);
    await assert.rejects(a.credit(other,pay,n('1')),{code:'ID_CONFLICT'});
    const rs=await Promise.allSettled([a.reserve(user,'first',n('0.7')),a.reserve(user,'second',n('0.7'))]);
    assert.equal(rs.filter(r=>r.status==='fulfilled').length,1);
    assert.equal(rs.find(r=>r.status==='rejected').reason.code,'INSUFFICIENT_CREDITS');
    const requestId=rs.find(r=>r.status==='fulfilled').value.request.requestId;
    assert.equal((await a.reserve(user,requestId,n('0.7'))).accepted,false);
    assert.equal((await a.balance(user)).available,n('0.23'));
    await assert.rejects(settleOpenRouter(a,user,requestId,{id:gen}),{code:'COST_PENDING'});
    assert.equal((await a.getRequest(user,requestId)).providerRef,gen);
    await assert.rejects(a.releaseUncharged(user,requestId),{code:'POSSIBLY_BILLED'});
    const changedConfig=new Credits(pool,{markupBps:2000});
    const result=await Promise.all([a.settle(user,requestId,gen,n('0.2')),changedConfig.settle(user,requestId,gen,n('0.2'))]);
    assert.equal(result[0].charge,n('0.22'));
    assert.equal(result[1].charge,n('0.22'));
    assert.deepEqual(await a.balance(user),{balance:n('0.78'),reserved:0n,available:n('0.78')});
    await assert.rejects(a.settle(user,requestId,gen,n('0.3')),{code:'COST_CONFLICT'});
    await a.reserve(user,'other',n('0.1'));
    await assert.rejects(a.attachGeneration(user,'other',gen),{code:'ID_CONFLICT'});
    await a.releaseUncharged(user,'other');
    await a.releaseUncharged(user,'other');
    assert.equal((await a.balance(user)).reserved,0n);
    await a.reserve(user,'over',n('0.1'));
    await a.settle(user,'over','over-'+gen,n('1'));
    assert.equal((await a.balance(user)).available,-n('0.32'));
    await assert.rejects(a.reserve(user,'no',n('0.01')),{code:'INSUFFICIENT_CREDITS'});
  } finally {
    await pool.end();
  }
});
