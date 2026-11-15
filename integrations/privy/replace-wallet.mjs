// User-invoked private setup. Create a fresh test wallet and retain its authorization key.
import { PrivyClient, generateP256KeyPair } from '@privy-io/node';
import { randomUUID } from 'node:crypto';
import { readFileSync,writeFileSync,mkdirSync,existsSync,renameSync } from 'node:fs';
import { join,dirname } from 'node:path';
import { homedir } from 'node:os';
const root=join(homedir(),'.config/bailey/privy');
const current=join(root,'wallet.json');
const pending=join(root,'replacement-pending.json');
function write(path,data){const temp=path+'.'+randomUUID()+'.tmp';writeFileSync(temp,JSON.stringify(data,null,2),{mode:0o600,flag:'wx'});renameSync(temp,path);}
try {
  const old=JSON.parse(readFileSync(current,'utf8'));
  if(!process.env.PRIVY_APP_SECRET || old.appId!==process.env.PRIVY_APP_ID)throw Error('App credentials required');
  if(old.authorizationKeyPath && existsSync(old.authorizationKeyPath)) {
    console.log(JSON.stringify({address:old.address,chainId:84532,authorizationKeySaved:true,alreadyPrepared:true}));
    process.exit(0);
  }
  let state;
  if(existsSync(pending))state=JSON.parse(readFileSync(pending,'utf8'));
  else {
    const id=randomUUID(),folder=join(root,'replacements',id);
    mkdirSync(folder,{recursive:true,mode:0o700});
    const {privateKey,publicKey}=await generateP256KeyPair();
    const keyPath=join(folder,'authorization-private-key');
    writeFileSync(keyPath,privateKey,{mode:0o600,flag:'wx'});
    state={provider:'privy',chainId:84532,appId:old.appId,requestId:id,publicKey,authorizationKeyPath:keyPath,previousWalletId:old.walletId};
    write(pending,state);
  }
  if(state.appId!==old.appId || state.previousWalletId!==old.walletId || state.chainId!==84532)throw Error('Replacement state mismatch');
  const p=new PrivyClient({appId:state.appId,appSecret:process.env.PRIVY_APP_SECRET});
  const wallet=await p.wallets().create({chain_type:'ethereum',owner:{public_key:state.publicKey},idempotency_key:state.requestId});
  if(!wallet.owner_id || wallet.chain_type!=='ethereum' || !/^0x[0-9a-f]{40}$/i.test(wallet.address))throw Error('Invalid wallet');
  state.walletId=wallet.id;state.address=wallet.address;state.ownerId=wallet.owner_id;
  // Preserve old metadata. No key changes or movements occur on the old wallet.
  write(join(root,'wallet-history.'+state.requestId+'.json'),old);
  write(current,state);
  renameSync(pending,join(dirname(state.authorizationKeyPath),'provisioned.json'));
  console.log(JSON.stringify({address:state.address,chainId:84532,authorizationKeySaved:true,oldWalletUntouched:true}));
} catch {
  console.error('Replacement setup incomplete. Private state was preserved for retry; no old wallet was modified.');
  process.exitCode=1;
}
