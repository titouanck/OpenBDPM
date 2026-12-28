import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

/** SHA-256 natif OpenSSL (C++) : évite les allocations mémoire pur JS. */
export function sha256NodeBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function sha256NodeText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** SHA-256 en flux sur un fichier disque (~64 Ko de RAM quelle que soit la taille). */
export async function sha256NodeFile(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}
