// Runs the test fake of the OpenAI API on a fixed loopback port for the container test.
// Usage: node scripts/fake-openai.mjs PORT
import { startFakeOpenAI } from "../tests/support/fake-openai.mjs";

const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port < 1) throw new Error("Usage: node scripts/fake-openai.mjs PORT");
const fake = await startFakeOpenAI(port);
console.log(`fake OpenAI listening on ${fake.url}`);
process.on("SIGTERM", () => void fake.close().then(() => process.exit(0)));
