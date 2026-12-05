import assert from 'node:assert/strict';
import test from 'node:test';
import {
  configFormatForVersion,
  frpConfigFormat,
  isSakuraTemplate,
  renderFrpcConfig,
  sakuraProxyName,
} from '../src/services/frpConfig.ts';

function makePanel(overrides = {}) {
  return {
    frp: {
      enabled: true,
      serverAddr: 'frp-web.com',
      serverPort: 8088,
      token: 'secret-token',
      tls: true,
      template: 'standard',
      sakuraUser: '',
      sakuraProxyPrefix: 'mc',
      clientVersion: '',
      adminUser: 'panel',
      adminPassword: 'admin-pass',
      ...overrides,
    },
  };
}

test('frpc 版本决定配置格式：0.52 起 TOML，更早用 INI', () => {
  assert.equal(configFormatForVersion('0.51.0-sakura-14'), 'ini');
  assert.equal(configFormatForVersion('0.51.0'), 'ini');
  assert.equal(configFormatForVersion('0.52.0'), 'toml');
  assert.equal(configFormatForVersion('v0.68.1'), 'toml');
  assert.equal(configFormatForVersion(''), 'toml');
  assert.equal(configFormatForVersion('sakura'), 'toml');
  assert.equal(frpConfigFormat(makePanel({ clientVersion: '0.51.0-sakura-14' })), 'ini');
  assert.equal(frpConfigFormat(makePanel({ clientVersion: '0.68.1' })), 'toml');
});

test('SakuraFrp TOML 头部：user 填访问密钥、TLS 关闭', () => {
  const panel = makePanel({ template: 'sakura', sakuraUser: 's-00a7eif1xvks6z' });
  assert.equal(isSakuraTemplate(panel), true);
  const text = renderFrpcConfig(panel, 7401, [{ name: 'mc-survival', localPort: 26006, remotePort: 26006 }]);
  assert.match(text, /^user = "s-00a7eif1xvks6z"$/m);
  assert.match(text, /^auth\.token = "secret-token"$/m);
  assert.match(text, /^serverAddr = "frp-web\.com"$/m);
  assert.match(text, /^serverPort = 8088$/m);
  assert.match(text, /^transport\.tls\.enable = false$/m);
  assert.match(text, /^transport\.tls\.disableCustomTLSFirstByte = false$/m);
  assert.doesNotMatch(text, /^auth\.method/m);
  assert.match(text, /^webServer\.port = 7401$/m);
  const lines = text.split('\n');
  const proxyAt = lines.indexOf('[[proxies]]');
  assert.ok(proxyAt >= 0, '应生成 [[proxies]] 块');
  assert.equal(lines[proxyAt + 1], 'name = "mc-survival"');
  assert.equal(lines[proxyAt + 2], 'type = "tcp"');
  assert.equal(lines[proxyAt + 3], 'localIP = "127.0.0.1"');
  assert.equal(lines[proxyAt + 4], 'localPort = 26006');
  assert.equal(lines[proxyAt + 5], 'remotePort = 26006');
});

test('标准 frp TOML 头部保持 token 认证与 TLS 开关', () => {
  const text = renderFrpcConfig(makePanel(), 7400, [{ name: 'panel', localPort: 8081, remotePort: 26006 }]);
  assert.match(text, /^auth\.method = "token"$/m);
  assert.match(text, /^auth\.token = "secret-token"$/m);
  assert.match(text, /^transport\.tls\.enable = true$/m);
  assert.doesNotMatch(text, /^user =/m);
  assert.doesNotMatch(text, /disableCustomTLSFirstByte/);
});

test('标准模板可以关闭 TLS：TOML 与 INI 都写入 false', () => {
  const toml = renderFrpcConfig(makePanel({ tls: false }), 7400, []);
  assert.match(toml, /^transport\.tls\.enable = false$/m);
  const ini = renderFrpcConfig(makePanel({ tls: false, clientVersion: '0.51.0' }), 7400, []);
  assert.match(ini, /^tls_enable = false$/m);
});

test('旧版 frpc 生成 INI：Sakura 关闭 TLS，标准版保留 tls_enable', () => {
  const sakura = renderFrpcConfig(
    makePanel({ template: 'sakura', sakuraUser: 's-abc', clientVersion: '0.51.0-sakura-14' }),
    7401,
    [{ name: 'mc-world', localPort: 25565, remotePort: 30001 }],
  );
  assert.match(sakura, /^\[common\]$/m);
  assert.match(sakura, /^user = s-abc$/m);
  assert.match(sakura, /^tls_enable = false$/m);
  assert.match(sakura, /^disable_custom_tls_first_byte = false$/m);
  assert.match(sakura, /^sakura_mode = true$/m);
  assert.match(sakura, /^\[webServer\]$/m);
  const iniLines = sakura.split('\n');
  const sectionAt = iniLines.indexOf('[mc-world]');
  assert.ok(sectionAt >= 0, '应生成 [mc-world] 代理段');
  assert.equal(iniLines[sectionAt + 1], 'type = tcp');
  assert.equal(iniLines[sectionAt + 2], 'local_ip = 127.0.0.1');
  assert.equal(iniLines[sectionAt + 3], 'local_port = 25565');
  assert.equal(iniLines[sectionAt + 4], 'remote_port = 30001');

  const standard = renderFrpcConfig(makePanel({ clientVersion: '0.51.0' }), 7400, []);
  assert.match(standard, /^token = secret-token$/m);
  assert.match(standard, /^tls_enable = true$/m);
  assert.doesNotMatch(standard.split('[webServer]')[0], /^user =/m);
});

test('樱花代理名按「前缀-世界id」生成，前缀为空或含空格时兜底', () => {
  assert.equal(sakuraProxyName('mc', 'survival'), 'mc-survival');
  assert.equal(sakuraProxyName('', 'panel'), 'panel');
  assert.equal(sakuraProxyName('  ', 'panel'), 'panel');
  assert.equal(sakuraProxyName('我的 mc', 'survival'), 'mc-survival');
  assert.equal(sakuraProxyName('a[b]', 'x'), 'a-b-x');
  assert.ok(sakuraProxyName('p'.repeat(200), 'x').length <= 120);
});
