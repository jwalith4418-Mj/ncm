import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {Credits,ServerMeter,usdToUnits} from '../dist/index.js';

test('provider route lock and reconciliation preserve a single ledger debit', {skip:!process.env.TEST_DATABASE_URL},async()=>{
  const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});
  try {
    const compiled=JSON.parse(await readFile(new URL('../policies/example.json',import.meta.url),'utf8'));
    const schema=await readFile(new URL('../schema.sql',import.meta.url),'utf8');
    await pool.query(schema);
    const userId=randomUUID();
    const credits=new Credits(pool);
    await credits.credit(userId,'seed:'+userId,usdToUnits('0.20'));
    const meter=new ServerMeter(credits,compiled);
    const req={userId,requestId:'one',route:'openrouter-demo'};
    const callback=async()=>({id:'gen-'+userId,usage:{}});
    await assert.rejects(meter.run(req,callback),{code:'COST_PENDING'});
    assert.equal((await credits.getRequest(userId,'one')).upstreamId,'gen-'+userId);
    assert.equal((await meter.run(req,()=>assert.fail('retry must not run'))).executed,false);
    await assert.rejects(meter.begin({...req,route:'requesty-demo'}),{code:'POLICY_CONFLICT'});
    await assert.rejects(credits.settle(userId,'one','fake',0n),{code:'POLICY_CONFLICT'});
    const changed=new ServerMeter(credits,{version:1,routes:compiled.routes.map(r=>r.name===req.route?{...r,maxProviderUnits:'60000000'}:r)});
    await assert.rejects(changed.complete(req,{id:'gen-'+userId,usage:{cost:0}}),{code:'POLICY_CONFLICT'});
    await assert.rejects(meter.reconcileOpenRouter(req,'fake',async()=>new Response('',{status:404})),{code:'LOOKUP_FAILED'});
    const responses=await Promise.all([1,2].map(()=>meter.reconcileOpenRouter(req,'fake',async(url)=>{
      assert.equal(url.searchParams.get('id'),'gen-'+userId);
      return Response.json({data:{id:'gen-'+userId,total_cost:0.02}});
    })));
    assert.equal(responses[0].charge,usdToUnits('0.022'));
    assert.equal((await credits.balance(userId)).balance,usdToUnits('0.178'));
    const cf={userId,requestId:'two',route:'cloudflare-demo'};
    await meter.begin(cf);
    await meter.track(cf,'log_'+userId);
    const config={accountId:'demo',gatewayId:'demo',apiToken:'fake'};
    await assert.rejects(meter.reconcileCloudflare(cf,config,async()=>Response.json({success:true,result:{id:'wrong',cost:0}})),{code:'ID_CONFLICT'});
    const charge=await meter.reconcileCloudflare(cf,config,async(url,options)=>{
      assert.equal(options.headers.Authorization,'Bearer fake');
      assert.equal(url.pathname,'/client/v4/accounts/demo/ai-gateway/gateways/demo/logs/log_'+userId);
      return Response.json({success:true,result:{id:'log_'+userId,cost:0.001}});
    });
    assert.equal(charge.charge,usdToUnits('0.0011'));
    assert.deepEqual(await credits.balance(userId),{balance:usdToUnits('0.1769'),reserved:0n,available:usdToUnits('0.1769')});
  } finally {await pool.end();}
});
