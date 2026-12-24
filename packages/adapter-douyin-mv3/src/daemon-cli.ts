import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { DouyinMv3BridgeDaemon } from './bridge-daemon.js';
import { DouyinPatrolLedger, getDefaultDouyinLedgerPath } from './ledger.js';

function parseArgs(argv: string[]): {
  port: number;
  allowSend: boolean;
  dbPath: string;
} {
  let port = 18766;
  let allowSend = false;
  let dbPath = getDefaultDouyinLedgerPath();

  for (const arg of argv) {
    if (arg === '--allow-send') {
      allowSend = true;
    } else if (arg === '--dry-run') {
      allowSend = false;
    } else if (arg.startsWith('--port=')) {
      const p = Number(arg.slice('--port='.length));
      if (Number.isInteger(p) && p > 0 && p <= 65535) port = p;
    } else if (arg.startsWith('--db=')) {
      const custom = arg.slice('--db='.length).trim();
      if (custom) dbPath = custom;
    }
  }
  return { port, allowSend, dbPath };
}

const isDirect =
  process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isDirect) {
  const opts = parseArgs(process.argv.slice(2));
  const ledger = new DouyinPatrolLedger({ dbPath: opts.dbPath });
  const daemon = new DouyinMv3BridgeDaemon({
    host: '127.0.0.1',
    port: opts.port,
    dryRun: !opts.allowSend,
    ledger
  });

  const addr = await daemon.start();
  const pair = daemon.createPairingRequest();
  daemon.approvePairingCode(pair.requestId, pair.code);

  console.log(
    `[MutePilot Douyin MV3 Daemon] Listening on http://${addr.host}:${addr.port} | mode=${daemon.isDryRun() ? 'DRY_RUN (shadow)' : 'LIVE_SEND'} | sqlite=${ledger.backend}`
  );
  console.log(
    `[Bootstrap Pairing] requestId=${pair.requestId} | 6-digit code=${pair.code} (valid for 5 min)`
  );

  const shutdown = async () => {
    await daemon.stop();
    ledger.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}
