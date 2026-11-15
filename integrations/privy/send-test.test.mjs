import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sendTest} from './send-test-core.mjs';
const address='0x'+'ab'.repeat(20),hash='0x'+'12'.repeat(32);
const env={PRIVY_APP_ID:'app',PRIVY_APP_SECRET:'private-test-value',PRIVY_WALLET_OWNER_ID:'owner',PRIVY_AUTHORIZATION_PRIVATE_KEY:'private-test-key'};
const request={chain_id:84532,kind:'testnet_self_transfer',mode:'TESTNET',debit_units:10000,sponsor:true,
  token_address:'0x036CbD53842c5426634e7929541eC2318f3dCF7e',source:address,destination:address,
  proposal_id:'fcae7580-517c-4420-97e8-0e46397ce9d4',wallet_id:'wallet',app_id:'app',owner_id:'owner'};
function transport(wallet={owner_id:'owner',address,chain_type:'ethereum'},result={hash,caip2:'eip155:84532'}){
  const calls=[];
  return {calls,client:()=>({wallets:()=>({get:async id=>{assert.equal(id,'wallet');return wallet;},
    ethereum:()=>({sendTransaction:async (id,p)=>{calls.push({id,p});return result;}})})})};
}
test('requests sponsorship on Base Sepolia with exact self-transfer calldata and retry key',async()=>{
  const t=transport();const result=await sendTest(request,env,t.client);
  assert.deepEqual(result,{hash,chain_id:84532});assert.equal(t.calls.length,1);
  const p=t.calls[0].p;
  assert.equal(p.sponsor,true);assert.equal(p.caip2,'eip155:84532');assert.equal(p.params.transaction.chain_id,84532);
  assert.equal(p.idempotency_key,request.proposal_id);
  assert.equal(p.params.transaction.value,'0x0');
  assert.equal(p.params.transaction.to,request.token_address.toLowerCase());
  assert.equal(p.params.transaction.data,'0xa9059cbb'+address.slice(2).padStart(64,'0')+'2710'.padStart(64,'0'));
  assert.deepEqual(p.authorization_context.authorization_private_keys,[env.PRIVY_AUTHORIZATION_PRIVATE_KEY]);
});
test('rejects mainnet, a different recipient, amount, token or sponsorship setting before calling Privy',async()=>{
  for(const change of [{chain_id:8453},{destination:'0x'+'cd'.repeat(20)},{debit_units:20000},{token_address:'0x'+'cd'.repeat(20)},{sponsor:false}]){
    const t=transport();await assert.rejects(sendTest({...request,...change},env,t.client));assert.equal(t.calls.length,0);
  }
});
test('refuses a wallet whose owner does not match',async()=>{
  const t=transport({owner_id:'somebody-else',address,chain_type:'ethereum'});
  await assert.rejects(sendTest(request,env,t.client));assert.equal(t.calls.length,0);
});
test('never retries a rejected sponsored request without sponsorship',async()=>{
  let calls=0;
  const factory=()=>({wallets:()=>({get:async()=>({owner_id:'owner',address,chain_type:'ethereum'}),
    ethereum:()=>({sendTransaction:async()=>{calls++;throw Error('Sponsor unavailable');}})})});
  await assert.rejects(sendTest(request,env,factory));assert.equal(calls,1);
});
