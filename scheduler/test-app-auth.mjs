import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync, createVerify} from 'node:crypto';
import {installationToken} from './github-app-auth.mjs';
import appScheduler from './index.mjs';

const pair = generateKeyPairSync('rsa', {modulusLength:2048});
const repos = ['notion-tasks-sync','notion-shoots-sync','notion-meetings-sync','notion-dealmeetings-sync'];
const env = encoding => ({GITHUB_APP_ID:'6053605', GITHUB_INSTALLATION_ID:'188899434',
  GITHUB_APP_PRIVATE_KEY:pair.privateKey.export({type:encoding,format:'pem'})});
const success = () => Response.json({token:'test-installation-token',expires_at:new Date(Date.now()+3600000).toISOString()});

for (const encoding of ['pkcs1','pkcs8']) {
  test(`GitHub ${encoding} key signs a valid scoped installation request`,async () => {
    globalThis.fetch = async (url, options) => {
      assert.equal(url,'https://api.github.com/app/installations/188899434/access_tokens');
      const jwt=options.headers.Authorization.slice(7);
      const [head,payload,signature] = jwt.split('.');
      const verifier=createVerify('RSA-SHA256');
      verifier.update(head+'.'+payload);
      assert.equal(verifier.verify(pair.publicKey,Buffer.from(signature,'base64url')),true);
      const claims=JSON.parse(Buffer.from(payload,'base64url').toString());
      assert.equal(claims.iss,'6053605');
      assert.ok(claims.exp-Math.floor(Date.now()/1000)<=540);
      assert.deepEqual(JSON.parse(options.body),{repositories:repos, permissions:{actions:'write'}});
      return success();
    };
    assert.equal(await installationToken(env(encoding),repos),'test-installation-token');
  });
}

test('a fresh token is requested every invocation, with no personal-token fallback',async () => {
  let count=0;
  globalThis.fetch=async()=>{count++;return success();};
  await installationToken(env('pkcs1'),repos);
  await installationToken(env('pkcs1'),repos);
  assert.equal(count,2);
});

test('missing app secret fails before contacting GitHub',async () => {
  globalThis.fetch=async()=>{throw new Error('must not fetch');};
  await assert.rejects(installationToken({GITHUB_ACTIONS_TOKEN:'old-personal-token'},repos),/Missing GitHub App/);
});

test('GitHub permission failure is reported without exposing credentials',async () => {
  globalThis.fetch=async()=>new Response(null,{status:403});
  await assert.rejects(installationToken(env('pkcs1'),repos),/^Error: GitHub App authentication failed with HTTP 403$/);
});

test('an already expired token is rejected',async () => {
  globalThis.fetch=async()=>Response.json({token:'test-expired',expires_at:'2020-01-01T00:00:00Z'});
  await assert.rejects(installationToken(env('pkcs1'),repos),/invalid or expiring/);
});

test('complete scheduler authenticates once and dispatches all four calendars',async () => {
  const calls=[];
  globalThis.fetch=async(url,options)=>{
    calls.push({url,options});
    if(url.endsWith('/access_tokens'))return success();
    assert.equal(options.headers.Authorization,'Bearer test-installation-token');
    return new Response(null,{status:204});
  };
  await appScheduler.scheduled({},env('pkcs1'));
  assert.equal(calls.length,5);
  for(const repo of repos)assert.ok(calls.some(x=>x.url.includes('/'+repo+'/')));
});

for (const format of ['escaped','json','windows']) {
  test(`copied PEM in ${format} format authenticates`, async () => {
    const settings=env('pkcs1');
    const original=settings.GITHUB_APP_PRIVATE_KEY;
    settings.GITHUB_APP_PRIVATE_KEY=format==='escaped'?original.replace(/\n/g,'\\n'):format==='json'?JSON.stringify(original):original.replace(/\n/g,'\r\n');
    globalThis.fetch=async()=>success();
    assert.equal(await installationToken(settings,repos),'test-installation-token');
  });
}

test('filenames and truncated PEM fail without logging key material',async () => {
  globalThis.fetch=async()=>{throw new Error('must not fetch');};
  await assert.rejects(installationToken({...env('pkcs1'),GITHUB_APP_PRIVATE_KEY:'C:/Downloads/private-key.pem'},repos),/complete PEM contents/);
  await assert.rejects(installationToken({...env('pkcs1'),GITHUB_APP_PRIVATE_KEY:'-----BEGIN RSA PRIVATE KEY-----\nABC'},repos),/complete PEM contents/);
});

