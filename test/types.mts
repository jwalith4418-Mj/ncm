import pg from 'pg';
import {Credits, TokenCredits, withOpenRouterCredits} from '../dist/index.js';
const credits = new Credits(new pg.Pool());
void withOpenRouterCredits(credits,{userId:'user',requestId:'request',maxProviderCost:500n},
  async()=>({id:'generation',usage:{cost:0}}));
const tokenWallet = new TokenCredits(new pg.Pool(), {route:'model',maxInputTokens: 1000,maxOutputTokens: 100});
const amount: bigint = tokenWallet.quote({inputTokens: 30,outputTokens: 40});
void tokenWallet.grant('user', 'grant', amount);
