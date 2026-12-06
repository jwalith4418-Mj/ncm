import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHmac} from 'node:crypto';
import {ServerMeter,loadPolicy,verifyPaymentHmac} from '../dist/index.js';
import {createChatHandler} from '../examples/secure-chat.mjs';
const p=JSON.parse(await readFile(new URL('../policies/example.json',import.meta.url),'utf8'));
const meter=new ServerMeter({},p);

test('four gateways use reported USD and keep missing costs pending',()=>{
  for(const [route,payload] of [
    ['openrouter-demo',{id:'g',usage:{cost:0.02}}],
    ['requesty-demo',{id:'g',usage:{cost:'0.02'}}],
    ['cloudflare-demo',{success:true,result:{id:'g',cost:0.02}}],
    ['vercel-demo',{providerMetadata:{gateway:{generationId:'g',cost:'0.02'}}}]
  ]) assert.deepEqual(meter.preview(route,payload),{id:'g',providerCost:20000000n,source:'reported'});
  assert.throws(()=>meter.preview('openrouter-demo',{id:'g',usage:{}}),{code:'COST_PENDING'});
  assert.throws(()=>meter.preview('requesty-demo',{id:'g',usage:{cost:1,is_byok:true}}),{code:'UNSUPPORTED_BYOK'});
  assert.throws(()=>meter.preview('cloudflare-demo',{id:'g',usage:{cost:0}}),{code:'COST_PENDING'});
  assert.equal(meter.preview('requesty-demo',{id:'g',usage:{cost:0}}).providerCost,0n);
});

test('four direct APIs meter token counts and price cache reads separately',()=>{
  const openai={id:'g',model:'model-example',usage:{prompt_tokens:100,completion_tokens:50,prompt_tokens_details:{cached_tokens:20}}};
  const bedrock={$metadata:{requestId:'g'},usage:{inputTokens:80,outputTokens:50,cacheReadInputTokens:20,cacheWriteInputTokens:10}};
  const anthropic={id:'g',model:'model-example',usage:{input_tokens:80,output_tokens:50,cache_read_input_tokens:20,cache_creation_input_tokens:10}};
  assert.equal(meter.preview('openai-demo',openai).providerCost,182000n);
  assert.equal(meter.preview('mistral-demo',openai).providerCost,182000n);
  assert.equal(meter.preview('bedrock-demo',bedrock).providerCost,197000n);
  assert.equal(meter.preview('anthropic-demo',anthropic).providerCost,197000n);
  assert.throws(()=>meter.preview('mistral-demo',{...openai,model:'different'}),{code:'UNSUPPORTED_USAGE'});
  assert.throws(()=>meter.preview('openai-demo',{...openai,usage:{prompt_tokens:2,completion_tokens:1,prompt_tokens_details:{cached_tokens:4}}}),{code:'INVALID_USAGE'});
});

test('reject duplicate and tampered holds; clone and freeze valid rules',()=>{
  const route=p.routes.find(r=>r.name==='openai-demo');
  assert.throws(()=>loadPolicy({version:1,routes:[route,route]}),{code:'BAD_POLICY'});
  assert.throws(()=>loadPolicy({version:1,routes:[{...route,maxProviderUnits:'1'}]}),{code:'BAD_POLICY'});
  assert.throws(()=>meter.route('__proto__'),{code:'UNKNOWN_ROUTE'});
  assert.equal(Object.isFrozen(meter.route('openai-demo').rates),true);
});

test('own HMAC scheme rejects altered payloads, stale timestamps, and weak keys',()=>{
  const raw=Buffer.from('{"paid":true}'), secret=Buffer.alloc(32,7);
  const sig=createHmac('sha256',secret).update('1000.').update(raw).digest('hex');
  assert.equal(verifyPaymentHmac(raw,1000,sig,secret,1020),true);
  assert.equal(verifyPaymentHmac(Buffer.from('{"paid":false}'),1000,sig,secret,1020),false);
  assert.equal(verifyPaymentHmac(raw,1000,sig,secret,1301),false);
  assert.equal(verifyPaymentHmac(raw,1000,sig,Buffer.alloc(4),1020),false);
});

test('web example rejects browser-supplied billing fields and derives identity from the session',async()=>{
  const calls=[];
  const url='https://example.com';
  const handler=createChatHandler({
    meter:{run:async(input,upstream)=>{calls.push(input);return {executed:true,response:await upstream({model:'pinned',maxOutputTokens:20})};}},
    trustedOrigin:url, getUserId:async()=> 'verified-user', allowRequest:async()=>true,
    callProvider:async({route})=>({reply:route.model}), extractText:r=>r.reply,allowedRoutes:['default'],
  });
  const req=(payload,origin=url)=>new Request(url+'/api/chat',{method:'POST',body:JSON.stringify(payload),headers:{origin,'content-type':'application/json','idempotency-key':'stable_nonce_a_long_value'}});
  for(const key of ['cost','credits','userId','markup','model','provider','apiKey']) {
    assert.equal((await handler(req({prompt:'test',route:'default',[key]:'spoofed'}))).status,400);
  }
  assert.equal((await handler(req({prompt:'test',route:'default'},'https://other.example'))).status,403);
  assert.equal((await handler(req({prompt:'test',route:'unknown'}))).status,400);
  assert.equal(calls.length,0);
  assert.deepEqual(await (await handler(req({prompt:'test',route:'default'}))).json(),{text:'pinned'});
  assert.deepEqual(calls,[{userId:'verified-user',requestId:'stable_nonce_a_long_value',route:'default'}]);
});
