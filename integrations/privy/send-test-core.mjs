// Fixed testnet request builder shared with transport tests. No generic signing interface.
import { PrivyClient } from '@privy-io/node';
const USDC='0x036cbd53842c5426634e7929541ec2318f3dcf7e';
export async function sendTest(p,env=process.env,clientFactory=options=>new PrivyClient(options)){
  if (p.chain_id!==84532 || p.kind!=='testnet_self_transfer' || p.mode!=='TESTNET'
      || p.debit_units!==10000 || p.sponsor!==true || p.token_address.toLowerCase()!==USDC
      || !/^0x[0-9a-f]{40}$/i.test(p.source) || p.source!==p.destination
      || !/^[0-9a-f-]{36}$/i.test(p.proposal_id)
      || p.app_id!==env.PRIVY_APP_ID || p.owner_id!==env.PRIVY_WALLET_OWNER_ID
      || !env.PRIVY_AUTHORIZATION_PRIVATE_KEY) throw Error('Invalid test request');
  const privy=clientFactory({appId:env.PRIVY_APP_ID,appSecret:env.PRIVY_APP_SECRET});
  const wallet=await privy.wallets().get(p.wallet_id);
  if(wallet.owner_id!==p.owner_id || wallet.address.toLowerCase()!==p.source || wallet.chain_type!=='ethereum') throw Error('Wallet mismatch');
  const data='0xa9059cbb'+p.destination.slice(2).padStart(64,'0')+'2710'.padStart(64,'0');
  const result=await privy.wallets().ethereum().sendTransaction(p.wallet_id,{
    caip2:'eip155:84532',sponsor:true,idempotency_key:p.proposal_id,
    authorization_context:{authorization_private_keys:[env.PRIVY_AUTHORIZATION_PRIVATE_KEY]},
    params:{transaction:{to:USDC,data,value:'0x0',chain_id:84532}},
  });
  if(result.caip2!=='eip155:84532'||!/^0x[0-9a-f]{64}$/i.test(result.hash))throw Error('Unexpected response');
  return {hash:result.hash,chain_id:84532};
}
