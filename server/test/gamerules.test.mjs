import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// paths.ts 在模块加载时读取这些环境变量，所以项目模块必须用动态 import。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'blockcraft-gamerules-'));
process.env.BC_DATA_DIR = path.join(tmp, 'data');
process.env.BC_INSTANCE_DIR = path.join(tmp, 'instances');

const id = 'gamerule-test';
const instanceDir = path.join(process.env.BC_INSTANCE_DIR, id);
fs.mkdirSync(instanceDir, { recursive: true });

function writeConfig(rconPort) {
  fs.writeFileSync(path.join(instanceDir, 'config.json'), JSON.stringify({
    schemaVersion: 2,
    id,
    name: 'gamerule test',
    mc: '1.21.4',
    loader: 'vanilla',
    loaderVersion: '',
    port: 25565,
    rconPort,
    rconPassword: 'test',
    gamerules: { spawn_phantoms: false },
  }));
}

function packet(packetId, type, body) {
  const payload = Buffer.from(body, 'utf8');
  const buf = Buffer.alloc(payload.length + 14);
  buf.writeInt32LE(payload.length + 10, 0);
  buf.writeInt32LE(packetId, 4);
  buf.writeInt32LE(type, 8);
  payload.copy(buf, 12);
  buf.writeInt16LE(0, payload.length + 12);
  return buf;
}

/** 最小 RCON 服务端：认证放行，命令原样记录并返回成功。 */
function startFakeRcon(commands) {
  return new Promise((resolve) => {
    const server = net.createServer((sock) => {
      let buf = Buffer.alloc(0);
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 4) {
          const size = buf.readInt32LE(0);
          if (size < 10 || buf.length < 4 + size) break;
          const pkt = buf.subarray(4, 4 + size);
          buf = buf.subarray(4 + size);
          const packetId = pkt.readInt32LE(0);
          const type = pkt.readInt32LE(4);
          const body = pkt.subarray(8, pkt.length - 2).toString('utf8');
          if (type === 3) {
            sock.write(packet(packetId, 2, ''));
          } else if (type === 2) {
            commands.push(body);
            sock.write(packet(packetId, 0, 'ok'));
          }
        }
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

test('gamerule 内部键会翻译成原版规则名再下发', async (t) => {
  const commands = [];
  const fake = await startFakeRcon(commands);
  t.after(async () => {
    await new Promise((resolve) => fake.server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  writeConfig(fake.port);

  const { applyGamerules } = await import('../src/services/supervisor.ts');
  const result = await applyGamerules(id);

  assert.deepEqual(result.failed, []);
  // 生成幻翼对应 doInsomnia，绝不能把内部键 spawn_phantoms 直接发出去。
  assert.ok(commands.includes('gamerule doInsomnia false'));
  assert.ok(commands.includes('gamerule keepInventory true'));
  assert.ok(!commands.some((command) => command.includes('spawn_phantoms')));
  assert.equal(result.applied.length, commands.length);
});
