import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { runDemo } from './demo.js';

const filename = resolve('data', `demo-${randomUUID()}.sqlite`);
try {
  console.log(`Demo database: ${filename}`);
  await runDemo(filename);
  console.log('Demo complete. Server and clients stopped; the database is saved.');
} catch (error: unknown) {
  console.error(`Demo failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
