import test from 'node:test';
import assert from 'node:assert/strict';
import {formatUsd, openRouterCost, price, usdToUnits, reconcileOpenRouter} from '../dist/index.js';
test('10% markup and exact dollar units',()=>{
  assert.equal(formatUsd(price(usdToUnits('0.020'),1000)),'0.022000000');
  assert.equal(usdToUnits(1e-7),100n);
  assert.equal(usdToUnits('0.0000000001'),1n);
  assert.equal(price(1n,1000),2n);
  assert.equal(formatUsd(-1n),'-0.000000001');
});
test('invalid values fail closed',()=>{
  for (const value of ['NaN',NaN,-1,'0.2\n','1e400','100000000000']) {
    assert.throws(()=>usdToUnits(value),{code:'INVALID_AMOUNT'});
  }
  assert.throws(()=>price(1n,1.1),{code:'INVALID_MARKUP'});
});
test('zero is not confused with missing provider cost',()=>{
  assert.equal(openRouterCost({usage:{cost:0}}),0n);
  assert.throws(()=>openRouterCost({usage:{cost:null}}),{code:'COST_PENDING'});
  assert.throws(()=>openRouterCost({usage:{cost:1,is_byok:true}}),{code:'UNSUPPORTED_BYOK'});
});
test('reconcile exact generation and keep pending on failed or mismatched lookup',async ()=>{
  const calls=[];
  const credits={getRequest:async()=>({status:'pending',providerRef:'gen/123'}),settle:async(...args)=>calls.push(args)};
  await assert.rejects(reconcileOpenRouter(credits,'u','r','fake',async()=>new Response('',{status:404})),{code:'LOOKUP_FAILED'});
  await assert.rejects(reconcileOpenRouter(credits,'u','r','fake',async()=>Response.json({data:{id:'different',total_cost:0}})),{code:'ID_CONFLICT'});
  assert.equal(calls.length,0);
  await reconcileOpenRouter(credits,'u','r','fake',async(url,req)=>{
    assert.equal(url.origin,'https://openrouter.ai');
    assert.equal(url.searchParams.get('id'),'gen/123');
    assert.equal(req.headers.Authorization,'Bearer fake');
    return Response.json({data:{id:'gen/123',total_cost:0.02}});
  });
  assert.deepEqual(calls,[['u','r','gen/123',20000000n]]);
});
