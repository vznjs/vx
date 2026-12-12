// vxcache-infra.ts <issuerPort> <s3Port> <tokenPort> <claimsFile>: a CI issuer (keys), a GitHub-style
// GitLab-style token minter: GET /t?audience=<origin> signs claims read from <claimsFile> ({"ref_path":"refs/heads/main",...}); jobs pass it as VX_CACHE_TOKEN, and fake S3.
// Run from packages/vx-cache-server (imports its test fake). Prints the ALLOW line when ready.
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { fakeS3 } from '/home/user/vx/packages/vx-cache-server/tests/fake-s3.ts'
const [ip, sp, tp, claimsFile] = process.argv.slice(2)
const iss = `http://127.0.0.1:${ip}`
const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true })
const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' }] }
Bun.serve({ hostname: '127.0.0.1', port: Number(ip), fetch: (req) =>
  new URL(req.url).pathname === '/.well-known/openid-configuration' ? Response.json({ jwks_uri: `${iss}/keys` }) : Response.json(jwks) })
Bun.serve({ hostname: '127.0.0.1', port: Number(tp), async fetch(req) {
  const aud = new URL(req.url).searchParams.get('audience') ?? ''
  const c = JSON.parse(await Bun.file(claimsFile!).text())
  const value = await new SignJWT({ project_path: 'acme/app', ci_config_ref_uri: `127.0.0.1:${ip}/acme/app//ci.yml@${c.ref_path}`, ...c })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(iss).setAudience(aud).setIssuedAt().setExpirationTime('1h').sign(privateKey)
  return Response.json({ value })
} })
const s3 = fakeS3(Number(sp))
Bun.serve({ hostname: '127.0.0.1', port: Number(sp) + 100, fetch: () => Response.json([...s3.objects.keys()]) })
console.log(`${iss}:acme/app:ci.yml`)
