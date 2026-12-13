import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:net';

// Some Windows hosts allocate ephemeral ports from a range that includes
// Fetch's blocked ports. Keep HTTP fixtures in the private/dynamic range.
export async function listenForFetch(server: Server) {
  for (let attempt = 0; attempt < 32; attempt++) {
    const port = randomInt(49152, 65536);
    try {
      server.listen(port, '127.0.0.1');
      await once(server, 'listening');
      return port;
    } catch (error) {
      if (!['EADDRINUSE', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  throw new Error('No available local HTTP fixture port.');
}
