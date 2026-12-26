import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createConnection } from 'node:net';

const privateSocket = stat => stat.isSocket() && stat.uid === process.getuid() && (stat.mode & 0o077) === 0;

// Send one best-effort snapshot on a private Unix socket; never create or retry a path.
export async function publishLiveUsage(snapshot, isCurrent) {
  let path, before;
  try {
    if (process.platform !== 'darwin' && process.platform !== 'linux') return;
    path = join(homedir(), '.dsh-codex-cli-native-live.sock');
    if (Buffer.byteLength(path) >= (process.platform === 'darwin' ? 104 : 108)) return;
    before = await lstat(path);
  } catch {
    return;
  }
  if (!privateSocket(before) || !isCurrent()) return;
  let socket;
  try {
    socket = createConnection({ path });
    socket.unref();
    socket.setTimeout(100, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.once('connect', () => {
      lstat(path).then(after => {
        if (socket.destroyed) return;
        if (!isCurrent() || !privateSocket(after) || after.dev !== before.dev || after.ino !== before.ino) return socket.destroy();
        socket.end(JSON.stringify(snapshot) + '\n');
      }).catch(() => socket.destroy());
    });
  } catch {
    socket?.destroy();
  }
}
