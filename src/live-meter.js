import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createConnection } from 'node:net';

const privateSocket = stat => stat.isSocket() && stat.uid === process.getuid() && (stat.mode & 0o077) === 0;
const SOCKET_NAME = '.dsh-codex-cli-native-live.sock';

function socketPath() {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return undefined;
  const path = join(homedir(), SOCKET_NAME);
  if (Buffer.byteLength(path) >= (process.platform === 'darwin' ? 104 : 108)) return undefined;
  return path;
}

// Read-only status check: only lstat, never connect, create, or probe.
export async function inspectLiveUsageEndpoint() {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return { state: 'unsupported' };
  const path = socketPath();
  if (!path) return { state: 'unsupported' };
  try {
    const stat = await lstat(path);
    return { state: privateSocket(stat) ? 'found' : 'invalid' };
  } catch (error) {
    return { state: error?.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
}

// Send one best-effort snapshot on a private Unix socket; never create or retry a path.
export async function publishLiveUsage(snapshot, isCurrent) {
  let path, before;
  try {
    path = socketPath();
    if (!path) return;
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
