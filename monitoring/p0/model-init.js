import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { Transform, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const name = 'qwen2.5-0.5b-instruct-q4_k_m.gguf';
const revision = '9217f5db79a29953eb74d5343926648285ec7e67';
const checksum = '74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db';
const directory = new URL('../../.pulse-models/', import.meta.url);
const model = new URL(name, directory);

await mkdir(directory, { recursive: true });
const existing = createHash('sha256');
try {
  for await (const chunk of createReadStream(model)) existing.update(chunk);
  if (existing.digest('hex') === checksum) {
    console.log('Using the verified local Qwen model.');
    process.exit(0);
  }
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

const temporary = new URL(`${name}.${process.pid}.download`, directory);
console.log('Downloading Qwen2.5 0.5B Instruct for local inference (491 MB).');
try {
  const response = await fetch(`https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/${revision}/${name}`,
    { signal: AbortSignal.timeout(300_000) });
  if (!response.ok || !response.body) throw new Error(`Model download failed (HTTP ${response.status}).`);
  const digest = createHash('sha256');
  const verify = new Transform({
    transform(chunk, _encoding, callback) {
      digest.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(response.body), verify, createWriteStream(temporary, { flags: 'wx', mode: 0o644 }));
  if (digest.digest('hex') !== checksum) throw new Error('The Qwen model checksum did not match the pinned artifact.');
  await rename(temporary, model);
  console.log('Installed the verified local Qwen model.');
} finally {
  await rm(temporary, { force: true });
}
