import type { PanelConfig } from '../types.ts';

/**
 * frpc 配置生成。
 *
 * 两套模板：
 *  - standard：自建 frps，token 认证 + 可选 TLS。
 *  - sakura：SakuraFrp 樱花节点，访问密钥写在 user 字段，TLS 必须关闭；
 *    代理名按「前缀-世界id」生成，方便和樱花隧道列表对应。
 *
 * 两套格式：
 *  - frp 0.52 起只接受 TOML；更早的版本（SakuraFrp 定制 0.51 系列）用 INI。
 *    由 PanelConfig.frp.clientVersion 决定，留空按 TOML 生成。
 *
 * SakuraFrp 节点只允许隧道列表里的 remotePort，因此世界远端端口要用固定
 * （pinned）模式，不能由面板自动分配覆盖。
 */

export type FrpConfigFormat = 'toml' | 'ini';

export interface FrpProxyBinding {
  name: string;
  localPort: number;
  remotePort: number;
}

export function configFormatForVersion(version: string): FrpConfigFormat {
  const match = String(version ?? '').trim().match(/^v?(\d+)\.(\d+)/);
  if (!match) return 'toml';
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major === 0 && minor < 52 ? 'ini' : 'toml';
}

export function frpConfigFormat(panel: PanelConfig): FrpConfigFormat {
  return configFormatForVersion(panel.frp.clientVersion);
}

export function isSakuraTemplate(panel: PanelConfig): boolean {
  return panel.frp.template === 'sakura';
}

/** 樱花模式下的代理名：前缀-世界id。前缀为空时退回世界id。 */
export function sakuraProxyName(prefix: string, base: string): string {
  // frp 代理名只允许 ASCII 字母、数字和 _ . -，中文/空格一律折叠成 -
  const clean = String(prefix ?? '')
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .replace(/-{2,}/g, '-');
  const raw = clean ? `${clean}-${base}` : base;
  return raw.replace(/[^A-Za-z0-9_.-]+/g, '-').slice(0, 120).replace(/[-.]+$/, '') || base;
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function header(panel: PanelConfig, adminPort: number, format: FrpConfigFormat): string[] {
  const f = panel.frp;
  const sakura = isSakuraTemplate(panel);
  const lines = [
    sakura ? '# 本文件由 BlockCraft 面板生成（SakuraFrp 模板），请勿手改' : '# 本文件由 BlockCraft 面板生成，请勿手改',
  ];

  if (format === 'ini') {
    lines.push('[common]', `server_addr = ${f.serverAddr}`, `server_port = ${f.serverPort}`);
    if (sakura) {
      // SakuraFrp 定制版 frpc（0.51 系列）用 INI：user = 访问密钥，token 不参与节点认证，
      // sakura_mode 开启樱花自己的连接协议。
      lines.push(
        `user = ${f.sakuraUser}`,
        `token = ${f.token}`,
        'tls_enable = false',
        'disable_custom_tls_first_byte = false',
        'sakura_mode = true',
      );
    } else {
      lines.push(`token = ${f.token}`, `tls_enable = ${f.tls}`);
    }
    lines.push(
      '',
      '[webServer]',
      'addr = 127.0.0.1',
      `port = ${adminPort}`,
      `user = ${f.adminUser}`,
      `password = ${f.adminPassword}`,
      '',
    );
    return lines;
  }

  if (sakura) {
    // 与 SakuraFrp 节点握手所需的最小头部：user = 访问密钥，TLS 关闭
    lines.push(
      `user = ${tomlString(f.sakuraUser)}`,
      `auth.token = ${tomlString(f.token)}`,
      `serverAddr = ${tomlString(f.serverAddr)}`,
      `serverPort = ${f.serverPort}`,
      'transport.tls.enable = false',
      'transport.tls.disableCustomTLSFirstByte = false',
    );
  } else {
    lines.push(
      `serverAddr = ${tomlString(f.serverAddr)}`,
      `serverPort = ${f.serverPort}`,
      'auth.method = "token"',
      `auth.token = ${tomlString(f.token)}`,
      `transport.tls.enable = ${f.tls}`,
    );
  }
  lines.push(
    '',
    'webServer.addr = "127.0.0.1"',
    `webServer.port = ${adminPort}`,
    `webServer.user = ${tomlString(f.adminUser)}`,
    `webServer.password = ${tomlString(f.adminPassword)}`,
    '',
  );
  return lines;
}

function proxyBlock(proxy: FrpProxyBinding, format: FrpConfigFormat): string[] {
  const name = proxy.name.replace(/[\r\n[\]]/g, '-');
  if (format === 'ini') {
    return [
      `[${name}]`,
      'type = tcp',
      'local_ip = 127.0.0.1',
      `local_port = ${proxy.localPort}`,
      `remote_port = ${proxy.remotePort}`,
      '',
    ];
  }
  return [
    '[[proxies]]',
    `name = ${tomlString(name)}`,
    'type = "tcp"',
    'localIP = "127.0.0.1"',
    `localPort = ${proxy.localPort}`,
    `remotePort = ${proxy.remotePort}`,
    '',
  ];
}

/** 生成一份完整的 frpc 配置文件（头部 + webServer + 代理块） */
export function renderFrpcConfig(panel: PanelConfig, adminPort: number, proxies: FrpProxyBinding[] = []): string {
  const format = frpConfigFormat(panel);
  const lines = header(panel, adminPort, format);
  for (const proxy of proxies) lines.push(...proxyBlock(proxy, format));
  return lines.join('\n');
}
