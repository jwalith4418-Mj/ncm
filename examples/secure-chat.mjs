import { CreditError } from '../dist/index.js';

// Inject your real session verification and a distributed rate limiter on the server.
// Only send the trusted upstream's assistant text back to the browser.
export function createChatHandler({meter, trustedOrigin, getUserId, allowRequest, callProvider, extractText, allowedRoutes}) {
  const routes = new Set(allowedRoutes);
  const reply = (data, status=200)=>Response.json(data,{status,headers:{'cache-control':'no-store'}});
  return async function handle(request) {
    if (request.method!=='POST') return reply({error:'Method not allowed'},405);
    if (request.headers.get('origin')!==trustedOrigin) return reply({error:'Forbidden'},403);
    const userId = await getUserId(request);
    if (!userId) return reply({error:'Sign in first'},401);
    if (!(await allowRequest(userId))) return reply({error:'Too many requests'},429);
    if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return reply({error:'Expected JSON'},415);
    const requestId=request.headers.get('idempotency-key')??'';
    if (!/^[a-zA-Z0-9_-]{16,100}$/.test(requestId)) return reply({error:'Idempotency-Key required'},400);
    const input = await readBody(request).catch(()=>null);
    if (!input || typeof input!=='object' || Array.isArray(input) ||
        Object.keys(input).some(key=>!['prompt','route'].includes(key)) ||
        typeof input.route!=='string' || !routes.has(input.route) ||
        typeof input.prompt!=='string' || !input.prompt.trim() || input.prompt.length>8000) {
      return reply({error:'Invalid prompt or route'},400);
    }
    try {
      const result=await meter.run({userId,requestId,route:input.route},route=>
        // This must bound prompt tokens for the configured model and enforce maxOutputTokens
        // in the provider call. Do not pass raw request options to the provider.
        callProvider({route,prompt:input.prompt}));
      return result.executed
        ? reply({text:extractText(result.response)})
        : reply({status:result.request.status},result.request.status==='pending'?202:200);
    } catch(error) {
      if(error instanceof CreditError) {
        if(error.code==='INSUFFICIENT_CREDITS')return reply({error:'Not enough credits'},402);
        if(error.code==='POLICY_CONFLICT')return reply({error:'Request ID already used'},409);
      }
      return reply({error:'Chat could not be completed. Check request status before retrying.'},502);
    }
  };
}

async function readBody(request) {
  const reader=request.body?.getReader();
  if (!reader) return null;
  const decoder=new TextDecoder('utf-8',{fatal:true});
  let size=0,text='';
  try {
    for(;;) {
      const {done,value}=await reader.read();
      if(done)break;
      size+=value.byteLength;
      if(size>32768) {void reader.cancel();return null;}
      text+=decoder.decode(value,{stream:true});
    }
    return JSON.parse(text+decoder.decode());
  } finally {reader.releaseLock();}
}
