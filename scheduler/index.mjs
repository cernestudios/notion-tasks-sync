function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function derLength(length) {
  if (length < 128) return [length];
  const bytes = [];
  for (; length; length >>= 8) bytes.unshift(length & 255);
  return [128 | bytes.length, ...bytes];
}

function tlv(tag, bytes) {
  return new Uint8Array([tag, ...derLength(bytes.length), ...bytes]);
}

async function appJWT(appId, pem) {
  pem = String(pem).trim().replace(/^\uFEFF/, '');
  if (pem.startsWith('"')) {
    try { pem = JSON.parse(pem); } catch { throw new Error('Signing key is not a valid quoted PEM string'); }
  }
  pem = pem.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\\r/g, '\n').trim();
  const match = pem.match(/^-----BEGIN (RSA )?PRIVATE KEY-----\s*([A-Za-z0-9+/=\s]+)\s*-----END (?:RSA )?PRIVATE KEY-----$/);
  if (!match) throw new Error('Signing key must contain the complete PEM contents, including BEGIN and END PRIVATE KEY lines');
  let der;
  try { der = Uint8Array.from(atob(match[2].replace(/\s/g, '')), c => c.charCodeAt(0)); }
  catch { throw new Error('Signing key PEM body is invalid base64'); }
  // GitHub downloads PKCS#1. WebCrypto imports PKCS#8; wrap without changing the key.
  const pkcs8 = pem.includes('BEGIN RSA PRIVATE KEY')
    ? tlv(0x30, new Uint8Array([2, 1, 0, 0x30, 0x0d, 6, 9, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 1, 1, 1, 5, 0, ...tlv(4, der)]))
    : der;
  const key = await crypto.subtle.importKey('pkcs8', pkcs8, {name:'RSASSA-PKCS1-v1_5', hash:'SHA-256'}, false, ['sign']);
  const now = Math.floor(Date.now() / 1000);
  const encoder = new TextEncoder();
  const unsigned = base64url(encoder.encode(JSON.stringify({alg:'RS256', typ:'JWT'}))) + '.'
    + base64url(encoder.encode(JSON.stringify({iat:now - 60, exp:now + 540, iss:String(appId)})));
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(unsigned));
  return unsigned + '.' + base64url(new Uint8Array(signature));
}

async function installationToken(env, repositories) {
  if (!env.GITHUB_APP_ID || !env.GITHUB_INSTALLATION_ID || !env.GITHUB_APP_PRIVATE_KEY) {
    throw new Error('Missing GitHub App ID, installation ID, or private key');
  }
  const jwt = await appJWT(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY);
  const response = await fetch(`https://api.github.com/app/installations/${env.GITHUB_INSTALLATION_ID}/access_tokens`, {
    method:'POST',
    headers:{Accept:'application/vnd.github+json', Authorization:`Bearer ${jwt}`, 'Content-Type':'application/json',
      'User-Agent':'cerne-calendar-sync-scheduler', 'X-GitHub-Api-Version':'2026-03-10'},
    body:JSON.stringify({repositories, permissions:{actions:'write'}}),
    signal:AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`GitHub App authentication failed with HTTP ${response.status}`);
  const result = await response.json();
  if (!result.token || Date.parse(result.expires_at) <= Date.now() + 60000) {
    throw new Error('GitHub App returned an invalid or expiring installation token');
  }
  return result.token;
}

const repositories = [
  "notion-tasks-sync",
  "notion-shoots-sync",
  "notion-meetings-sync",
  "notion-dealmeetings-sync",
];

async function dispatchWorkflow(repository, token) {
  const workflowUrl = `https://api.github.com/repos/cernestudios/${repository}/actions/workflows/sync.yml/dispatches`;
  for (let attempt = 0; attempt < 3; attempt++) {
    let response;
    try {
      response = await fetch(workflowUrl, {
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "User-Agent": "cerne-calendar-sync-scheduler",
          "X-GitHub-Api-Version": "2026-03-10",
        },
        body: JSON.stringify({ ref: "main" }),
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      if (attempt === 2) throw new Error(`${repository}: dispatch connection failed`);
      continue;
    }
    if (response.ok) {
      console.log(`${repository}: workflow dispatch accepted`);
      return;
    }
    // Never repeat an authentication/permission failure or rate-limit request.
    if (response.status < 500 || attempt === 2) {
      throw new Error(`${repository}: dispatch failed with HTTP ${response.status}`);
    }
  }
}

export default {
  fetch() {
    return new Response("Not found", { status: 404 });
  },
  async scheduled(_event, env) {
    let token;
    try {
      token = await installationToken({
        ...env,
        GITHUB_APP_ID: "6053605",
        GITHUB_INSTALLATION_ID: "188899434",
      }, repositories);
    } catch (error) {
      console.error(`Scheduler app authentication: ${error.name}: ${error.message}`);
      throw error;
    }

    // Dispatch every calendar independently; one failure cannot suppress the rest.
    const results = await Promise.allSettled(
      repositories.map((repository) => dispatchWorkflow(repository, token)),
    );
    const failures = results.filter((result) => result.status === "rejected");
    if (failures.length) {
      for (const failure of failures) console.error(failure.reason.message);
      throw new Error(failures.map((result) => result.reason.message).join("; "));
    }
  },
};

