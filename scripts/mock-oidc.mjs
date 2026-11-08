// Runs the fictional OpenID provider for local development and the container test. Never use it in production:
// it signs in anyone as whatever identity they type and does not sign its ID tokens.
// Usage: node scripts/mock-oidc.mjs [PORT]   (client: openai-dev / dev-secret)
import { CLIENT_ID, startMockOidc } from "../tests/support/mock-oidc.mjs";

const port = Number(process.argv[2] ?? process.env.MOCK_OIDC_PORT ?? 9090);
const mock = await startMockOidc(port);
console.log(`Mock OIDC provider at ${mock.issuer} (client ${CLIENT_ID})`);
process.on("SIGTERM", () => void mock.close().then(() => process.exit(0)));
