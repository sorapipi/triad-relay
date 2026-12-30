#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { loadConfig, validateConfig } from '../src/config.mjs';
import { createStateStore } from '../src/state.mjs';
import { createReportWatcher } from '../src/watcher.mjs';
import { createRelayServer } from '../src/server.mjs';
import { createNotifier } from '../src/notify.mjs';

const usage = `triad-relay [--config <path>] [--port <num>] [--check-config] [--no-open]
  --config <path>  配置文件，默认 ./config.json
  --port <num>     覆盖端口，范围 1024..65535
  --check-config   仅校验配置并输出摘要
  --no-open        保留参数，不启动浏览器
  --help, -h       显示帮助`;

function options(args) {
  const result = { config: './config.json' };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--no-open') continue;
    if (arg === '--check-config') {
      result.check = true;
    } else if (arg === '--config' || arg === '--port') {
      const value = args[++i];
      if (!value || value.startsWith('-')) throw new Error(arg + ' 缺少有效参数');
      if (arg === '--config') result.config = value;
      else {
        if (!/^\d+$/.test(value) || Number(value) < 1024 || Number(value) > 65535) {
          throw new Error('--port 必须是 1024..65535 的整数');
        }
        result.port = Number(value);
      }
    } else {
      throw new Error('未知参数 ' + arg + '，请使用 --help 查看用法');
    }
  }
  return result;
}

async function main(args) {
  if (args.includes('--help') || args.includes('-h')) return console.log(usage);
  const flags = options(args);
  let config = await loadConfig(flags.config);
  const configuredPort = config.server.port;
  if (flags.port !== undefined) {
    config.server.port = flags.port;
    config = validateConfig(config);
  }
  if (flags.check) {
    const { host, port } = config.server;
    console.log(`配置有效 · ${host}:${port} · ${config.projects.length} 个项目`);
    for (const project of config.projects) console.log(project.id, project.defaultRelayMode);
    return;
  }

  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const stateStore = createStateStore(config);
  await stateStore.load();
  const watcher = createReportWatcher({
    config, stateStore, onEvent: (event, data) => server.broadcast(event, data),
  });
  const notifier = createNotifier(config.notifications);
  const server = createRelayServer({
    config, configPath: flags.config, configuredPort, watcher, stateStore, notifier, version,
  });
  const { url } = await server.start();
  let stopping;
  function stop() {
    stopping ??= server.stop();
    return stopping;
  }
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => stop().catch(error => {
      console.error(error.message);
      process.exitCode = 1;
    }));
  }
  try {
    await watcher.start();
    if (!stopping) console.log(`triad-relay ${version} · ${url}`);
  } catch (error) {
    await stop();
    throw error;
  }
}

main(process.argv.slice(2)).catch(error => {
  if (error.cause?.code === 'ENOENT') {
    console.error('找不到配置文件。请复制 config.example.json 为 config.json，或通过 --config 指定已有配置。');
  } else {
    console.error(error.message);
  }
  process.exitCode = 1;
});
