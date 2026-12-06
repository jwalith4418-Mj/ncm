import pg from 'pg';
import {Credits, withOpenRouterCredits} from '../dist/index.js';
const credits = new Credits(new pg.Pool());
void withOpenRouterCredits(credits,{userId:'user',requestId:'request',maxProviderCost:500n},
  async()=>({id:'generation',usage:{cost:0}}));
