const net = require('net');
const db = require('../../db');

// Reserves a port, then frees it, so that nothing listens there until the test does.
function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

describe('database connection', () => {
  const originalUri = process.env.MONGO_URI;
  let proxy;

  afterAll(async () => {
    process.env.MONGO_URI = originalUri;
    await db.close();
    proxy?.close();
  });

  it('recovers when the database is unreachable at the first request', async () => {
    const [target] = new URL(originalUri).host.split(',');
    const [targetHost, targetPort] = target.split(':');
    const port = await freePort();
    await db.close();
    process.env.MONGO_URI = `mongodb://127.0.0.1:${port}/roisalen-test?directConnection=true`;

    await expect(db.getDb().command({ ping: 1 })).rejects.toThrow();

    const sockets = new Set();
    proxy = net.createServer((socket) => {
      const upstream = net.connect(Number(targetPort), targetHost);
      sockets.add(socket).add(upstream);
      socket.on('error', () => upstream.destroy());
      upstream.on('error', () => socket.destroy());
      socket.pipe(upstream).pipe(socket);
    });
    await new Promise((resolve) => proxy.listen(port, '127.0.0.1', resolve));

    try {
      await expect(db.getDb().command({ ping: 1 })).resolves.toMatchObject({ ok: 1 });
    } finally {
      await db.close();
      sockets.forEach((socket) => socket.destroy());
    }
  }, 20000);
});
