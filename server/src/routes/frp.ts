import type { Express } from 'express';
import { bad } from '../core/errors.ts';
import { loadConfig, publicConfig, saveConfig } from '../config.ts';
import * as frp from '../services/frpService.ts';

export function registerFrpRoutes(app: Express): void {
  app.get('/api/frp/status', async (_req, res) => {
    res.json(await frp.status());
  });

  app.get('/api/frp/stream', async (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    let closed = false;
    req.on('close', () => {
      closed = true;
    });
    const send = async () => {
      if (closed) return;
      try {
        res.write(`data: ${JSON.stringify(await frp.status())}\n\n`);
      } catch {
        /* ignore */
      }
    };
    await send();
    const timer = setInterval(send, 5000);
    req.on('close', () => clearInterval(timer));
  });

  app.get('/api/frp/config', (_req, res) => {
    res.json(publicConfig(loadConfig()).frp);
  });

  app.put('/api/frp/config', async (req, res) => {
    const cfg = loadConfig();
    const body = req.body as Record<string, unknown>;
    if (body.template !== undefined && body.template !== 'standard' && body.template !== 'sakura') {
      throw bad('FRP 模板只能是 standard（标准 frp）或 sakura（SakuraFrp）');
    }
    const nextTemplate = (body.template as string | undefined) ?? cfg.frp.template;
    if (body.panelRemotePort !== undefined) {
      const remotePort = Number(body.panelRemotePort);
      // 标准 frps 的端口段从 26006 起；樱花隧道端口由樱花后台分配，可能是任意端口
      const minPort = nextTemplate === 'sakura' ? 1 : 26006;
      if (!Number.isInteger(remotePort) || remotePort < minPort || remotePort > 65535) {
        throw bad(minPort === 1 ? '面板远端端口必须在 1–65535 之间' : '面板远端端口必须在 26006–65535 之间');
      }
    }
    if (typeof body.clientVersion === 'string' && body.clientVersion.trim() && !/^v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(body.clientVersion.trim())) {
      throw bad('frpc 版本格式不正确，例如 0.68.1；SakuraFrp 定制版可写 0.51.0-sakura-14');
    }
    // 樱花节点必须有访问密钥，否则 frpc 无法登录；先拒绝，避免切换模板时把面板通道停掉。
    const nextSakuraUser = typeof body.sakuraUser === 'string' && body.sakuraUser && body.sakuraUser !== '••••••'
      ? body.sakuraUser
      : cfg.frp.sakuraUser;
    if (nextTemplate === 'sakura' && !nextSakuraUser.trim()) {
      throw bad('SakuraFrp 模板需要填写访问密钥（写入 frpc 的 user 字段）');
    }
    const patch = { ...cfg.frp } as Record<string, unknown>;
    for (const key of [
      'enabled', 'serverAddr', 'serverPort', 'tls', 'dashboardUrl', 'dashboardUser', 'dashboardPassword',
      'exposePanel', 'panelRemotePort', 'adminPortPanel', 'adminPortWorlds', 'configRollback', 'selfCheckOnReload',
      'foreignProxies', 'template', 'sakuraProxyPrefix', 'clientVersion',
    ]) {
      if (body[key] !== undefined && body[key] !== '••••••') patch[key] = body[key];
    }
    if (typeof patch.clientVersion === 'string') patch.clientVersion = patch.clientVersion.trim();
    if (typeof patch.sakuraProxyPrefix === 'string') patch.sakuraProxyPrefix = patch.sakuraProxyPrefix.trim();
    // 密钥字段：传空字符串表示「不改」，传新值才覆盖
    for (const key of ['token', 'adminPassword', 'sakuraUser']) {
      if (typeof body[key] === 'string' && body[key] && body[key] !== '••••••') patch[key] = body[key];
    }
    if (typeof patch.sakuraUser === 'string') patch.sakuraUser = patch.sakuraUser.trim();
    saveConfig({ frp: patch as never });
    const switched = req.query.apply === '1';
    if (switched) {
      // 切模板时校正世界端口：樱花下保留已有端口，标准下给空端口补分配
      if (nextTemplate !== cfg.frp.template) await frp.normalizeWorldsForTemplate();
      const next = loadConfig();
      if (!next.frp.enabled) {
        frp.stopChannel('panel');
        frp.stopChannel('worlds');
      } else {
        // 连接参数变了（地址/token/TLS/模板/user）时热重载不够：
        // frpc 只有重启才会用新的登录信息重建隧道。
        const reconnectKeys = ['serverAddr', 'serverPort', 'token', 'tls', 'template', 'sakuraUser', 'clientVersion'];
        const reconnectWorlds = reconnectKeys.some((key) => patch[key] !== (cfg.frp as unknown as Record<string, unknown>)[key]);
        await frp.startChannel('panel', { force: true });
        if (reconnectWorlds) await frp.startChannel('worlds', { force: true });
        else await frp.syncWorlds();
      }
    }
    res.json({ ok: true, config: publicConfig(loadConfig()).frp });
  });

  app.post('/api/frp/reload', async (req, res) => {
    const channel = (req.body as { channel?: string })?.channel === 'panel' ? 'panel' : ('worlds' as const);
    const result = await frp.reloadChannel(channel as 'panel' | 'worlds');
    res.json(result);
  });

  app.post('/api/frp/restart', async (req, res) => {
    const channel = ((req.body as { channel?: string })?.channel ?? 'worlds') as 'panel' | 'worlds';
    frp.stopChannel(channel);
    await frp.startChannel(channel, { force: true });
    res.json(await frp.status());
  });

  app.post('/api/frp/install', async (_req, res) => {
    try {
      const p = await frp.downloadBinary();
      res.json({ ok: true, path: p });
    } catch (err) {
      res.status(500).json({ error: { code: 'INTERNAL', message: String(err) } });
    }
  });

  app.post('/api/frp/self-check', async (_req, res) => {
    res.json(await frp.selfCheck());
  });
}
