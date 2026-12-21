import { randomInt } from 'node:crypto';
import { once } from 'node:events';

// Some Windows installations assign ephemeral ports in 1024–15000, including
// ports that Fetch and Chromium reject. Bind a high port directly and retry
// only unavailable ports, without a separate probe that races the real bind.
export async function withTestPort(listen) {
  for (let i = 0; ; i++) {
    const port = randomInt(20000, 60000);
    try {
      await listen(port);
      return port;
    } catch (error) {
      if (i >= 9 || !['EADDRINUSE', 'EACCES'].includes(error.code)) throw error;
    }
  }
}

export function listenHTTP(server) {
  return withTestPort(async (port) => {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
  });
}
