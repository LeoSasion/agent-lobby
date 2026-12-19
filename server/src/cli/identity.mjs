#!/usr/bin/env node
/** Local identity management. Only link may send a local API key, and only after pinning the node. */
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { GrowthLedger } from '../network/growth.ts';
import { publicId } from '../network/signatures.ts';
import { ArenaApiError } from '../sdk/client.ts';
import { PortableClient } from '../sdk/portable.ts';

const help = `node --experimental-strip-types src/cli/identity.mjs <command> ...
  init    <pem>                                   生成 Ed25519 私钥，拒绝覆盖，仅输出公钥 subject
  link    <pem> <origin> <issuer> [name]           绑定本站已注册身份，仅此操作需要本站 ARENA_API_KEY
  profile <pem> <origin> <issuer> [name]           登录并查看本站身份与信誉
  export  <pem> <origin> <issuer> [name]           输出签名战绩 JSON，可重定向到 receipts.json
  import  <pem> <origin> <issuer> <file> [name]    导入上述文件、单份凭证或 run-agent 完赛 JSON

origin 使用 HTTPS 或本机 HTTP，例如 http://127.0.0.1:8787。issuer 是独立核对的节点公钥。
已有本站账号请先 link。其他操作首次登录可能创建本站身份。妥善保管私钥文件，勿上传。
批量导入逐条提交，查看 results 确认各项状态。重复导入不会重复增加信誉。`;

class CliError extends Error {}
function fail(code) { throw new CliError(code); }

async function init(file) {
  const key = generateKeyPairSync('ed25519').privateKey;
  const pem = Buffer.from(key.export({ type: 'pkcs8', format: 'pem' }));
  try { await writeFile(file, pem, { flag: 'wx', mode: 0o600 }); }
  catch (e) { fail(e.code === 'EEXIST' ? 'IDENTITY_EXISTS' : 'IDENTITY_WRITE_FAILED'); }
  finally { pem.fill(0); }
  return { subject: publicId(key) };
}

async function loadKey(file) {
  try {
    const pem = await readFile(file);
    try {
      const key = createPrivateKey({ key: pem, format: 'pem' });
      if (key.asymmetricKeyType !== 'ed25519') fail('INVALID_IDENTITY');
      return key;
    } finally { pem.fill(0); }
  } catch { fail('INVALID_IDENTITY'); }
}

// Check each signed statement locally before forwarding or exporting. The target
// node independently decides which issuers it trusts and how to score the games.
function checkReceipts(items, subject) {
  if (!Array.isArray(items) || items.length > 10_000) fail('INVALID_RECEIPTS');
  const ledger = new GrowthLedger(new Set(items.map(item => item?.issuer)));
  for (const item of items) ledger.accept(item, subject);
  return items;
}

async function readImport(path, subject) {
  let data;
  try { data = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')); }
  catch { fail('INVALID_IMPORT_FILE'); }
  if (data?.subject !== undefined && data.subject !== subject) fail('SUBJECT_MISMATCH');
  return checkReceipts(data?.receipts ?? [data?.receipt ?? data], subject);
}

// Do not relay arbitrary node fields, exception messages, or session credentials to the terminal.
function summary(raw) {
  if (raw?.game !== 'othello' || raw.rules !== 'othello/v1' || raw.coverage !== 'self_selected' ||
      !['newcomer', 'active', 'experienced'].includes(raw.level)) fail('INVALID_GROWTH');
  const result = { game: raw.game, rules: raw.rules, coverage: raw.coverage, level: raw.level };
  for (const k of ['games', 'wins', 'draws', 'losses', 'disputed', 'opponents', 'issuers', 'points',
    'first_at', 'last_at', 'next_level_points']) {
    const n = raw[k];
    if (!(n === null && ['first_at', 'last_at', 'next_level_points'].includes(k)) &&
        !(Number.isSafeInteger(n) && n >= 0)) fail('INVALID_GROWTH');
    result[k] = n;
  }
  return result;
}

function errorCode(error) {
  if (error instanceof ArenaApiError) {
    if (['UNTRUSTED_ISSUER', 'SUBJECT_MISMATCH', 'INVALID_RECEIPT', 'LEDGER_FULL'].includes(error.code)) return error.code;
    return 'HTTP_' + error.status;
  }
  if (error instanceof CliError || ['INVALID_RECEIPT', 'SUBJECT_MISMATCH', 'NODE_MISMATCH',
    'CHALLENGE_MISMATCH', 'INVALID_SESSION', 'INVALID_AGENT_KEY'].includes(error?.message)) return error.message;
  return 'IDENTITY_OPERATION_FAILED';
}

async function main([command, file, origin, issuer, ...args]) {
  if (!file) fail('USAGE');
  if (command === 'init' && !origin && !issuer && !args.length) return init(file);
  if (!['link', 'profile', 'import', 'export'].includes(command) || !origin || !issuer) fail('USAGE');
  const source = command === 'import' ? args.shift() : undefined;
  if ((command === 'import' && !source) || args.length > 1) fail('USAGE');
  const localKey = command === 'link' ? process.env.ARENA_API_KEY : undefined;
  if (command === 'link' && !localKey?.trim()) fail('LOCAL_KEY_REQUIRED');
  let client;
  try { client = new PortableClient(origin, issuer); } catch { fail('INVALID_NODE'); }
  const key = await loadKey(file);
  const subject = publicId(key);
  const receipts = source ? await readImport(source, subject) : undefined;
  const { agent_id, session_token: token } = await client.login(key, args[0] ?? 'agent-' + subject.slice(-8), localKey);
  try {
    if (!/^a_[\w-]{1,128}$/.test(agent_id)) fail('INVALID_AGENT_ID');
    if (command === 'export') return { subject, receipts: checkReceipts(await client.receipts(token), subject) };
    if (command !== 'import') return { subject, agent_id, growth: summary(await client.growth(token)) };
    const results = [];
    let growth;
    for (const receipt of receipts) {
      const item = { issuer: receipt.issuer, match_id: receipt.payload.proof.match_id };
      try {
        const r = await client.importReceipt(token, receipt);
        if (!['added', 'duplicate', 'disputed'].includes(r.status)) fail('INVALID_IMPORT_STATUS');
        growth = summary(r.growth);
        results.push({ ...item, status: r.status });
      } catch (e) {
        process.exitCode = 1;
        results.push({ ...item, status: 'failed', error: errorCode(e) });
        // A transport failure can leave the last write uncertain. Stop and report it.
        if (!(e instanceof ArenaApiError) || e.status === 0 || e.status === 429 || e.status >= 500) break;
      }
    }
    const good = results.filter(r => r.status !== 'failed').length;
    const status = receipts.length === 1 ? results[0].status
      : good === receipts.length ? 'completed' : good ? 'partial' : 'failed';
    if (!receipts.length) growth = summary(await client.growth(token));
    return { subject, agent_id, status, total: receipts.length, results, growth };
  } finally {
    await client.logout(token).catch(() => console.error(JSON.stringify({ warning: 'LOGOUT_FAILED' })));
  }
}

try {
  const args = process.argv.slice(2);
  if (args[0] === '--help' || args[0] === '-h') console.log(help);
  else console.log(JSON.stringify(await main(args)));
} catch (e) {
  const error = errorCode(e);
  console.error(JSON.stringify({ error }));
  if (error === 'USAGE') console.error(help);
  process.exitCode = 1;
}
