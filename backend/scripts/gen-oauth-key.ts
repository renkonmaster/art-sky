/**
 * コンフィデンシャルクライアント用の ES256 秘密鍵（JWK）を生成し、1 行の JSON として出力する。
 * 出力をそのまま wrangler secret put OAUTH_PRIVATE_KEY や .env.production の OAUTH_PRIVATE_KEY に渡せる。
 *
 *   node scripts/gen-oauth-key.ts
 *   node scripts/gen-oauth-key.ts | pnpm exec wrangler secret put OAUTH_PRIVATE_KEY
 */
import { generateOAuthPrivateKey } from "../src/auth/oauth.ts";

const kid = process.argv[2] || undefined;
const jwk = await generateOAuthPrivateKey(kid);
process.stdout.write(`${JSON.stringify(jwk)}\n`);
