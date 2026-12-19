/**
 * 本地采信的黑白棋履历。只保存签过名的证据，不接收对方传来的分数或权限。
 * 本地 Elo、履约、审查和积分均独立于此账本。
 */
import { isDeepStrictEqual } from "node:util";
import { parsePublic, verifySigned, type Signed } from "./signatures.ts";
import { OTHELLO_RULES, verifyWitness, type OthelloWitness } from "./witness.ts";

export type Receipt = Signed<{ finished_at: number; proof: OthelloWitness }>;
type Status = "added" | "duplicate" | "disputed";
const MAX_MATCHES = 5_000;
const MAX_CLOCK_SKEW_MS = 30_000;

function matchKey(receipt: Receipt): string {
  return receipt.issuer + ":" + receipt.payload.proof.match_id;
}

function checkReceipt(input: unknown): Receipt {
  try {
    // 复制 JSON，保留签发时的键顺序，同时隔离调用方之后对原对象的修改。
    const json = JSON.stringify(input);
    if (Buffer.byteLength(json) > 8192) throw new Error();
    const receipt: Receipt = JSON.parse(json);
    if (!receipt || Object.keys(receipt).length !== 3) throw new Error();
    const payload = verifySigned<Receipt["payload"]>(receipt, "match", receipt.issuer);
    if (Object.keys(payload).length !== 2 || !Number.isSafeInteger(payload.finished_at)
        || payload.finished_at <= 0 || payload.finished_at > Date.now() + MAX_CLOCK_SKEW_MS) {
      throw new Error();
    }
    const proof = verifyWitness(payload.proof);
    for (const id of proof.players) parsePublic(id);
    return receipt;
  } catch {
    throw new Error("INVALID_RECEIPT");
  }
}

export class GrowthLedger {
  private readonly trusted: ReadonlySet<string>;
  // 每局最多两份证据。第二份不同的有效签名即足以冻结该局，再多版本不会扩大存储。
  private readonly matches = new Map<string, Receipt[]>();

  constructor(trusted: ReadonlySet<string>) {
    this.trusted = trusted;
  }

  accept(input: unknown, subject: string): Status {
    const issuer = (input as Partial<Receipt> | null)?.issuer;
    if (typeof issuer !== "string") throw new Error("INVALID_RECEIPT");
    if (!this.trusted.has(issuer)) throw new Error("UNTRUSTED_ISSUER");
    const receipt = checkReceipt(input);
    if (receipt.issuer !== issuer) throw new Error("INVALID_RECEIPT");
    const entries = this.matches.get(matchKey(receipt));
    // 节点可能将同一场比赛改签给完全不同的选手。只要本人的版本已入账，
    // 就允许提交该节点同一场的反证；其他场次和其他签发者不能借此绕过归属检查。
    if (!entries?.some(r => r.payload.proof.players.includes(subject))) {
      if (!receipt.payload.proof.players.includes(subject)) throw new Error("SUBJECT_MISMATCH");
      // 已有两份证据但均无本人。保留已有争议，不假称已记录此人的第三份履历。
      if (entries?.length === 2) throw new Error("LEDGER_FULL");
    }
    return this.record(receipt);
  }

  private record(receipt: Receipt): Status {
    const key = matchKey(receipt);
    const entries = this.matches.get(key);
    if (!entries) {
      // 不驱逐历史，防止旧凭证重新入账；已知局的争议不受容量上限影响。
      if (this.matches.size >= MAX_MATCHES) throw new Error("LEDGER_FULL");
      this.matches.set(key, [receipt]);
      return "added";
    }
    // 允许同一事实重新签名或调整 JSON 字段顺序。
    if (entries.some(e => isDeepStrictEqual(e.payload, receipt.payload))) return "duplicate";
    if (entries.length === 1) entries.push(receipt);
    return "disputed";
  }

  /** 仅用于本机持久化，包含暂时不受信任的签发者及争议证据。 */
  export(): Receipt[] {
    return structuredClone([...this.matches.values()].flat());
  }

  /** 仅从本机快照恢复。外部输入必须走 accept，不能从外部导入信任列表。 */
  restore(input: Receipt[]): void {
    if (!Array.isArray(input) || input.length > MAX_MATCHES * 2) throw new Error("INVALID_RECEIPT");
    this.matches.clear();
    for (const item of input) {
      let receipt: Receipt;
      try { receipt = checkReceipt(item); }
      catch { continue; } // 一份损坏的凭证不应阻止其他完整凭证恢复。
      this.record(receipt);
    }
  }

  private *selected(subject: string): Iterable<Receipt[]> {
    for (const entries of this.matches.values()) {
      if (this.trusted.has(entries[0].issuer)
          && entries.some(r => r.payload.proof.players.includes(subject))) yield entries;
    }
  }

  /** 有争议时附上两个版本，先交付本人的版本，便于新节点逐条核对归属。 */
  forSubject(subject: string): Receipt[] {
    return structuredClone([...this.selected(subject)].flatMap(entries =>
      entries[0].payload.proof.players.includes(subject) ? entries : entries.slice().reverse()));
  }

  summary(subject: string) {
    let wins = 0, draws = 0, losses = 0, disputed = 0, points = 0;
    let first = Infinity, last = 0;
    const issuers = new Set<string>();
    const opponents = new Map<string, number>();
    for (const entries of this.selected(subject)) {
      if (entries.length > 1) {
        disputed++;
        continue;
      }
      const { issuer, payload: { proof, finished_at } } = entries[0];
      const index = proof.players.indexOf(subject);
      if (proof.winner === null) draws++;
      else if (proof.winner === index + 1) wins++;
      else losses++;
      first = Math.min(first, finished_at);
      last = Math.max(last, finished_at);
      issuers.add(issuer);
      // 只表示有多少参赛经历。同一对手换站也只给前两局 2、1 分。
      // 公钥数不等于独立运营者数，不能据此授予审查权。
      const opponent = proof.players[1 - index];
      const prior = opponents.get(opponent) ?? 0;
      points += Math.max(0, 2 - prior);
      opponents.set(opponent, prior + 1);
    }
    return {
      game: "othello", rules: OTHELLO_RULES, coverage: "self_selected",
      games: wins + draws + losses, wins, draws, losses, disputed,
      opponents: opponents.size, issuers: issuers.size,
      first_at: Number.isFinite(first) ? first : null, last_at: last || null, points,
      level: points < 4 ? "newcomer" : points < 12 ? "active" : "experienced",
      next_level_points: points < 4 ? 4 : points < 12 ? 12 : null,
    };
  }
}
