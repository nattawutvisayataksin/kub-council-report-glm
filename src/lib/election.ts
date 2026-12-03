/**
 * ============================================================
 *  Election data engine (framework-agnostic, React-free)
 * ============================================================
 * ไปป์ไลน์ข้อมูล (หลัก = on-chain เท่านั้น):
 *
 *   1) eth_getLogs บน GKubProposalV2 (chunk 4000 บล็อก — ปลอดภัยกับ rpc.kubchain.io)
 *      filter แบบ address-only + กรอง topic0 ฝั่ง client (ทดสอบรูปแบบที่ RPC รับจริง)
 *      → decode: ProposalVoted (คะแนน), ProposalCreated (meta), ProposalClosed/
 *        ProposalCompleted (สถานะจบ), VoteTokenWithdrawn (การคืน token — ไม่มีผล
 *        ต่อคะแนน เพราะซอร์สยืนยันว่าไม่มีการลด choiceVoted/totalVoted)
 *   2) readContract getProposalInfoById(id) ต่อ proposal → state quorum/ผู้โหวตล่าสุด
 *   3) readContract voteToken() → ตรวจ gKUB address บนเชน (ต้อง == config)
 *
 * ตรวจสอบความถูกต้องผ่าน Block Chain โดยตรงเท่านั้น (ไม่มีข้อความ cross-check ภายนอก):
 *   - tally จาก logs ต้องตรงกับ state บนเชน (view choiceVoted) → tallyMatchesView
 *   - ชื่อผู้สมัครจาก VERIFIED_CANDIDATE_NAMES (ฝังใน config จากซอร์สที่ยืนยันแล้ว)
 *
 * โปรดทราบ: การโหวต "เผา" gKUB (voteToken.burn ใน source) ทำให้ tally เป็น additive จริง
 * และผลรวม events == state บนเชน (ยืนยันใน runtime ทุกรอบ)
 */

import { decodeEventLog, encodeEventTopics } from "viem";
import {
  APP_CONFIG,
  CATEGORY_BY_ID,
  DISPLAY_ORDER,
  GKUB_TOKEN,
  PROPOSAL_CONTRACT,
  PROPOSAL_IDS,
  VERIFIED_CANDIDATE_NAMES,
  proposalAbi,
  type ProposalId,
} from "../config/election";
import { makeKubClient, pickStruct, type KubClient } from "./client";
import { withRetry } from "./rpc";
import { sleep } from "./token";
import { t } from "../i18n/dict";

// ---------------------------------------------------------------- types

export interface VoteRow {
  key: string; // txHash:logIndex
  txHash: string;
  block: number;
  blockTs: number | null;
  logIndex: number;
  proposalId: number;
  choice: number;
  voter: string;
  amountWei: bigint;
}

export interface RefundRow {
  key: string;
  txHash: string;
  block: number;
  blockTs: number | null;
  proposalId: number;
  voter: string;
  amountWei: bigint;
}

export interface ProposalLive {
  proposalId: number;
  owner: string;
  createTime: number;
  startTs: number;
  endTs: number;
  minQuorumWei: bigint;
  totalVotedWei: bigint;
  userVotedLength: number;
  status: number;
  isOnlyNext: boolean;
  ipfs: string;
  choiceVotedWei: bigint[];
}

export interface OptionModel {
  idx: number;
  name: string;
  isAbstain: boolean;
  votesWei: bigint;
  voters: number; // ผู้โหวตไม่ซ้ำต่อ choice จาก logs (0 = ไม่ทราบ)
  pct: number;
  isLeader: boolean;
}

export interface ProposalModel {
  id: number;
  category: string;
  title: string;
  owner: string;
  startTs: number;
  endTs: number;
  createTime: number;
  numOfChoice: number;
  minQuorumWei: bigint;
  totalVotedWei: bigint;
  userVotedLength: number;
  ipfs: string;
  closed: boolean;
  completed: boolean;
  quorumMet: boolean;
  options: OptionModel[];
  tallyMatchesView: boolean | null;
  voteRowCount: number;
}

export type ModelMode = "live" | "unavailable";

export interface ElectionModel {
  mode: ModelMode;
  /** true = logs ครบ + view calls ทุกตัวตรงกับ logs (ถ้า false ยังแสดงผลได้ แต่มีแถบเตือน) */
  fullyVerified: boolean;
  fetchedAtMs: number;
  latestBlock: number;
  voteToken: string | null;
  voteTokenVerified: boolean;
  proposals: ProposalModel[];
  votes: VoteRow[]; // block ใหม่ → เก่า
  refunds: RefundRow[];
  uniqueVoters: number;
  totalVoteCount: number;
  totalVoteWei: bigint;
  warnings: string[];
}

// ---------------------------------------------------------------- helpers

const EVENT_NAMES = [
  "ProposalVoted",
  "ProposalCreated",
  "ProposalClosed",
  "ProposalCompleted",
  "VoteTokenWithdrawn",
] as const;
type EventName = (typeof EVENT_NAMES)[number];

function bx(v: unknown): bigint {
  return BigInt(String(v));
}
function nxo(v: unknown): number {
  if (v == null) return 0;
  return Number(BigInt(String(v)));
}
function sx(v: unknown): string {
  return String(v ?? "");
}
function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function uniqueRows<T extends { key: string }>(rows: readonly T[]): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = row.key.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** topic0 จาก ABI จริง (viem เข้ารหัสเอง — ต้องได้ค่าเดียวกับ VERIFIED_TOPIC0 ที่ตรวจจากเชน) */
export function buildTopicIndex(): Map<string, EventName> {
  const m = new Map<string, EventName>();
  for (const name of EVENT_NAMES) {
    const topics = encodeEventTopics({
      abi: proposalAbi,
      eventName: name,
    }) as unknown as string[];
    m.set(topics[0]!.toLowerCase(), name);
  }
  return m;
}

type RawLog = {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  transactionHash: string;
  logIndex: string;
};

type TopicFilter = {
  address: string;
  topics?: string[];
  fromBlock: string;
  toBlock: string;
};

async function getLogsRaw(client: KubClient, filter: TopicFilter): Promise<RawLog[]> {
  // (ผ่านการทดสอบกับ rpc.kubchain.io: eth_getLogs รับ params = [filter] อันเดียว)
  const raw = client as unknown as {
    request: (args: { method: string; params: unknown[] }) => Promise<unknown>;
  };
  const res = (await raw.request({ method: "eth_getLogs", params: [filter] })) as RawLog[];
  return res;
}

/** KUBScan API (Etherscan-compatible, keyless, CORS เปิด) — fallback แหล่ง log เดียวกับเชน */
const KUBSCAN_API = "https://kubscan.com/api";

async function getLogsFromExplorer(from: number, to: number): Promise<RawLog[]> {
  const url =
    `${KUBSCAN_API}?module=logs&action=getLogs` +
    `&fromBlock=${from}&toBlock=${to}&address=${PROPOSAL_CONTRACT}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(45_000) });
  if (!res.ok) throw new Error(`KUBScan API HTTP ${res.status}`);
  const json = (await res.json()) as { message?: string; result?: RawLog[] | string };
  if (typeof json.result === "string") {
    throw new Error(`KUBScan API: ${json.result}`);
  }
  if (!Array.isArray(json.result)) {
    throw new Error(`KUBScan API: ${json.message ?? "invalid response"}`);
  }
  // API คืน blockNumber/logIndex เป็น hex เหมือน JSON-RPC อยู่แล้ว
  return json.result;
}

/** สแกน log ผ่าน KUBScan API แบบแบ่งช่วงขนานกัน (fallback เมื่อ RPC ชน rate limit) */
async function fetchLogsFromExplorer(from: number, to: number): Promise<RawLog[]> {
  if (from > to) return [];
  const bounds: Array<[number, number]> = [];
  for (let b = from; b <= to; b += APP_CONFIG.EXPLORER_CHUNK_BLOCKS) {
    bounds.push([b, Math.min(b + APP_CONFIG.EXPLORER_CHUNK_BLOCKS - 1, to)]);
  }
  const results = await Promise.all(
    bounds.map(([b, end]) => getLogsFromExplorer(b, end)),
  );
  return results.flat();
}

/** สแกน log ตามช่วงบล็อก แบ่ง chunk ตามขนาดที่ทดสอบผ่านจริงกับ RPC นี้
 *  ⚠ กัน rate limit: จำกัด 2 chunks ขนาน + เว้นจังหวะ + retry ต่อ chunk
 *  (ทดสอบจริง: ขนาน 6 พร้อมกันโดน throttle, 2 ทำงานได้เสถียร + เร็วกว่า sequential เดียว)
 *  ถ้า chunk ใดยังล้มหลัง retry → throw เพื่อให้ caller สลับไปใช้ KUBScan API */
const LOG_PACE_MS = 200; // เว้นจังหวะหลังแต่ละ chunk
const LOG_CONCURRENCY = 2;
async function fetchLogsChunked(
  client: KubClient,
  from: number,
  to: number,
): Promise<RawLog[]> {
  const bounds: Array<[number, number]> = [];
  for (let b = from; b <= to; b += APP_CONFIG.VOTE_CHUNK_BLOCKS) {
    const end = Math.min(b + APP_CONFIG.VOTE_CHUNK_BLOCKS - 1, to);
    bounds.push([b, end]);
  }
  const results: Array<RawLog[] | undefined> = new Array(bounds.length);
  let next = 0;
  let aborted = false;
  const worker = async (): Promise<void> => {
    while (!aborted && next < bounds.length) {
      const i = next++;
      const [b, end] = bounds[i]!;
      try {
        results[i] = await withRetry(
          () =>
            getLogsRaw(client, {
              address: PROPOSAL_CONTRACT,
              fromBlock: `0x${b.toString(16)}`,
              toBlock: `0x${end.toString(16)}`,
            }),
          { retries: 1, baseMs: 900 },
        );
      } catch (e) {
        aborted = true;
        throw e;
      }
      await sleep(LOG_PACE_MS);
    }
  };
  const workers: Promise<void>[] = [];
  const workerCount = Math.min(LOG_CONCURRENCY, bounds.length);
  for (let k = 0; k < workerCount; k++) workers.push(worker());
  try {
    await Promise.all(workers);
  } catch (e) {
    // รอ worker ที่ยังค้างให้จบก่อน กันยิง request ซ้ำหลังสลับไป fallback
    await Promise.allSettled(workers);
    throw e;
  }
  return results.flat() as Array<RawLog>;
}

/** normalize struct จาก getProposalInfoById — viem คืนได้ทั้ง array และ object ชื่อ field */
function toProposalLive(raw: unknown): ProposalLive {
  const g = (i: number, key: string): unknown => pickStruct(raw, i, key);
  const choiceArr = (g(5, "choiceVoted") as unknown[] | undefined) ?? [];
  return {
    proposalId: nxo(g(0, "proposalId")),
    owner: sx(g(1, "owner")),
    createTime: nxo(g(2, "createTime")),
    startTs: nxo(g(3, "startTime")),
    endTs: nxo(g(4, "endTime")),
    minQuorumWei: bx(g(8, "minQuorum")),
    totalVotedWei: bx(g(6, "totalVoted")),
    userVotedLength: nxo(g(7, "userVotedLength")),
    status: nxo(g(11, "status")),
    isOnlyNext: Boolean(g(12, "isOnlyNext")),
    ipfs: sx(g(13, "ipfs")),
    choiceVotedWei: choiceArr.map((v) => bx(v)),
  };
}

function firstDefined<T>(...vals: Array<T | undefined | null>): T | undefined {
  for (const v of vals) if (v != null) return v;
  return undefined;
}

// ---------------------------------------------------------------- main

export interface FetchParams {
  rpcUrl: string;
  /** hash เริ่มสแกน (inclusive) — รอบแรกใช้ SCAN_START_BLOCK รอบถัดไปเผ้า lastScanned+1 */
  fromBlock: number;
  /** ผลครั้งก่อนเพื่อ dedupe/merge */
  previous?: { votes: VoteRow[]; refunds: RefundRow[] };
  /** timestamp lookup ที่เก็บไว้เฉพาะในหน่วยความจำระหว่าง session */
  blockTimestamps: Map<number, number>;
}

export interface FetchResult {
  model: ElectionModel;
  scannedTo: number;
}

export async function fetchElectionModel(p: FetchParams): Promise<FetchResult> {
  const warnings: string[] = [];
  const client = makeKubClient(p.rpcUrl);
  const topics0 = buildTopicIndex();
  const idSet = new Set<number>(
    PROPOSAL_IDS.map((v) => Number(v)) as number[],
  );

  // ------------------------------------------------ 1) on-chain status
  let latestBlock = 0;
  let onchainOk = true;
  try {
    latestBlock = Number(await client.getBlockNumber());
  } catch (e) {
    onchainOk = false;
    warnings.push(`RPC fail: ${errText(e)}`);
  }

  // ------------------------------------------------ 2) logs → votes / meta / lifecycle
  const votes: VoteRow[] = uniqueRows(p.previous?.votes ?? []);
  const refunds: RefundRow[] = uniqueRows(p.previous?.refunds ?? []);
  const createdMeta = new Map<number, Record<string, unknown>>();
  const closedSet = new Set<number>();
  const completedSet = new Set<number>();
  let logsOk = false;

  if (onchainOk) {
    let rawLogs: RawLog[] = [];
    try {
      rawLogs = await fetchLogsChunked(client, p.fromBlock, latestBlock);
      logsOk = true;
    } catch (e) {
      warnings.push(`RPC getLogs fail: ${errText(e)}`);
      // RPC นี้จำกัด request ต่อช่วงเวลา — KUBScan API อ่าน log ชุดเดียวกันได้ในไม่กี่ request
      try {
        rawLogs = await fetchLogsFromExplorer(p.fromBlock, latestBlock);
        logsOk = true;
        warnings.push(`ใช้ log จาก KUBScan API แทน RPC (${rawLogs.length} events)`);
      } catch (e2) {
        onchainOk = false;
        warnings.push(`KUBScan API fail: ${errText(e2)}`);
      }
    }
    if (logsOk) {
      try {
        const seen = new Set(votes.map((r) => r.key));
        const seenR = new Set(refunds.map((r) => r.key));
        for (const log of rawLogs) {
          const name = topics0.get((log.topics[0] ?? "").toLowerCase());
          if (!name) continue;
          let dec: { eventName: string; args: Record<string, unknown> };
          try {
            dec = decodeEventLog({
              abi: proposalAbi,
              data: log.data as `0x${string}`,
              topics: log.topics as unknown as [`0x${string}`, ...`0x${string}`[]],
            }) as unknown as { eventName: string; args: Record<string, unknown> };
          } catch {
            continue;
          }
          const a = dec.args ?? {};
          if (name === "ProposalVoted") {
            const pid = nxo(a.proposalId);
            if (!idSet.has(pid)) continue; // เฉพาะเลือกตั้งรอบนี้ (id 15–19)
            const key = `${String(log.transactionHash).toLowerCase()}:${nxo(log.logIndex)}`;
            if (!seen.has(key)) {
              seen.add(key);
              votes.push({
                key,
                txHash: String(log.transactionHash),
                block: nxo(log.blockNumber),
                blockTs: null,
                logIndex: nxo(log.logIndex),
                proposalId: pid,
                choice: nxo(a.choice),
                voter: sx(a.user).toLowerCase(),
                amountWei: bx(a.gKubAmount),
              });
            }
          } else if (name === "ProposalCreated") {
            createdMeta.set(nxo(a.proposalId), a);
          } else if (name === "ProposalClosed") {
            closedSet.add(nxo(a.proposalId));
          } else if (name === "ProposalCompleted") {
            completedSet.add(nxo(a.proposalId));
          } else if (name === "VoteTokenWithdrawn") {
            const pid = nxo(a.proposalId);
            if (!idSet.has(pid)) continue;
            const key = `${String(log.transactionHash).toLowerCase()}:${nxo(log.logIndex)}`;
            if (!seenR.has(key)) {
              seenR.add(key);
              refunds.push({
                key,
                txHash: String(log.transactionHash),
                block: nxo(log.blockNumber),
                blockTs: null,
                proposalId: pid,
                voter: sx(a.user).toLowerCase(),
                amountWei: bx(a.gKubAmount),
              });
            }
          }
        }
      } catch (e) {
        onchainOk = false;
        warnings.push(`getLogs decode fail: ${errText(e)}`);
      }
    }
  }

  // block timestamps สำหรับ feed
  // ⚠ ห้าม Promise.all (โดน rate limit) — อ่านทีละบล็อกเว้นจังหวะ + retry
  // และจำกัดจำนวนต่อรอบ: ช่วงโหวตยาวมีบล็อกใหม่ได้หลายสิบอัน โหลดแรกจึงไม่เสียเวลา
  // กับบล็อกเก่าทั้งหมด (feed/กราฟแสดง "ก้อน N" ชั่วคราว แล้วเติม ts ค่อย ๆ)
  // เก็บ timestamp เฉพาะในหน่วยความจำของ session นี้ ไม่บันทึกผลเลือกตั้งลงเครื่อง
  if (onchainOk) {
    const MAX_TS_FETCH = 24; // รอบแรกดึงแค่ 24 บล็อกล่าสุด ที่เหลือค่อย ๆ ทยอยใน poll ถัดไป
    const need = [...new Set([...votes, ...refunds].map((r) => r.block))]
      .filter((b) => {
        const timestamp = p.blockTimestamps.get(b);
        return !(timestamp != null && timestamp > 0); // 0 คือเคยล้ม → ลองใหม่ได้
      })
      .sort((a, b) => a - b);
    const limited =
      need.length > MAX_TS_FETCH ? need.slice(need.length - MAX_TS_FETCH) : need;
    const BLOCK_PACE_MS = 130;
    for (let i = 0; i < limited.length; i++) {
      const b = limited[i]!;
      try {
        const blk = await withRetry(
          () => client.getBlock({ blockNumber: BigInt(b) }),
          { retries: 1, baseMs: 800 },
        );
        p.blockTimestamps.set(b, Number(blk.timestamp));
      } catch {
        p.blockTimestamps.set(b, 0);
      }
      if (i < limited.length - 1) await sleep(BLOCK_PACE_MS);
    }
  }
  for (const r of votes) r.blockTs = p.blockTimestamps.get(r.block) ?? null;
  for (const r of refunds) r.blockTs = p.blockTimestamps.get(r.block) ?? null;

  // ------------------------------------------------ 3) live state (view calls)
  const liveInfo = new Map<number, ProposalLive>();
  let voteTokenLive: string | null = null;
  if (onchainOk) {
    try {
      voteTokenLive = (await withRetry(
        () =>
          client.readContract({
            address: PROPOSAL_CONTRACT,
            abi: proposalAbi,
            functionName: "voteToken",
          }) as unknown as Promise<string>,
        { retries: 1, baseMs: 900 },
      )) as unknown as string;
    } catch (e) {
      warnings.push(`readContract(voteToken) fail: ${errText(e)}`);
    }
    // ห้าม Promise.all — RPC นี้มี rate limit: อ่านทีละข้อ + เว้นจังหวะ + retry
    const VIEW_PACE_MS = 150;
    for (const id of PROPOSAL_IDS) {
      try {
        const info = toProposalLive(
          await withRetry(
            () =>
              client.readContract({
                address: PROPOSAL_CONTRACT,
                abi: proposalAbi,
                functionName: "getProposalInfoById",
                args: [BigInt(id)],
              }),
            { retries: 1, baseMs: 900 },
          ),
        );
        liveInfo.set(Number(id), info);
      } catch (e) {
        warnings.push(`readContract(getProposalInfoById ${id}) fail: ${errText(e)}`);
      }
      await sleep(VIEW_PACE_MS);
    }
  }

  // ------------------------------------------------ 4) tally จาก events
  const tally = new Map<string, { amountWei: bigint; users: Set<string>; rows: number }>();
  const perIdVoteRows = new Map<number, number>();
  for (const r of votes) {
    if (!idSet.has(r.proposalId)) continue;
    const k = `${r.proposalId}:${r.choice}`;
    const cur = tally.get(k) ?? { amountWei: 0n, users: new Set<string>(), rows: 0 };
    cur.amountWei += r.amountWei;
    cur.users.add(r.voter);
    cur.rows += 1;
    tally.set(k, cur);
    perIdVoteRows.set(r.proposalId, (perIdVoteRows.get(r.proposalId) ?? 0) + 1);
  }
  function tallyChoiceMax(id: number): number {
    let mx = -1;
    for (const [k] of tally) {
      const [pid, c] = k.split(":");
      if (Number(pid) === id) mx = Math.max(mx, Number(c));
    }
    return mx;
  }

  const uniqueVoters = new Set<string>();
  let totalVoteWei = 0n;
  for (const r of votes) {
    if (!idSet.has(r.proposalId)) continue;
    uniqueVoters.add(r.voter);
    totalVoteWei += r.amountWei;
  }

  // ------------------------------------------------ 5) ตรวจข้อมูลจาก chain
  votes.sort((x, y) => y.block - x.block || y.logIndex - x.logIndex);
  refunds.sort((x, y) => y.block - x.block);

  // ------------------------------------------------ 6) ประกอบโมเดล proposal
  const proposals: ProposalModel[] = DISPLAY_ORDER.map((pid) => {
    const id = Number(pid) as number;
    const live = liveInfo.get(id);
    const created = createdMeta.get(id);
    const cat = CATEGORY_BY_ID[id as ProposalId];

    const startTs =
      live?.startTs ??
      (created ? nxo(created.startTime) : undefined) ??
      0;
    const endTs =
      live?.endTs ??
      (created ? nxo(created.endTime) : undefined) ??
      0;
    const createTime =
      live?.createTime ??
      (created ? nxo(created.createTime) : undefined) ??
      0;

    const numOfChoice: number = firstDefined(
      live ? live.choiceVotedWei.length : undefined,
      created ? nxo(created.numOfChoice) : undefined,
    ) ?? Math.max(0, tallyChoiceMax(id) + 1);

    const minQuorumWei = firstDefined(
      live?.minQuorumWei,
      created ? bx(created.minQuorum) : undefined,
    ) ?? 0n;

    const ipfs = live?.ipfs ?? (created ? sx(created.ipfs) : "") ?? "";
    const owner = live?.owner ?? (created ? sx(created.owner) : "") ?? "";

    // คะแนนต่อ choice จาก events
    let optionVotes: bigint[] = [];
    let optionVoters: number[] = [];
    for (let c = 0; c < numOfChoice; c++) {
      const tallyEntry = tally.get(`${id}:${c}`);
      optionVotes.push(tallyEntry?.amountWei ?? 0n);
      optionVoters.push(tallyEntry ? tallyEntry.users.size : 0);
    }

    const totalFromLogs = optionVotes.reduce((s, v) => s + v, 0n);
    const totalVotedWei = live?.totalVotedWei ?? totalFromLogs;
    const userVotedLength = firstDefined(
      live?.userVotedLength,
      optionVoters.some((v) => v > 0) ? optionVoters.reduce((s, v) => s + v, 0) : undefined,
    ) ?? 0;
    const quorumMet = minQuorumWei > 0n && totalVotedWei >= minQuorumWei;
    const closed = closedSet.has(id);
    const completed = completedSet.has(id);

    const best = optionVotes.reduce((m, v) => (v > m ? v : m), 0n);
    const bestCount = optionVotes.filter((v) => v === best && v > 0n).length;
    const opts: OptionModel[] = [];
    for (let idx = 0; idx < optionVotes.length; idx++) {
      const localName = VERIFIED_CANDIDATE_NAMES[id]?.[idx];
      const name = localName ?? t("pc.optionFallback", { n: idx + 1 });
      opts.push({
        idx,
        name,
        isAbstain: /^abstain$/i.test(name),
        votesWei: optionVotes[idx] ?? 0n,
        voters: optionVoters[idx] ?? 0,
        pct: totalFromLogs > 0n ? Number((optionVotes[idx]! * 10000n) / totalFromLogs) / 100 : 0,
        isLeader: best !== 0n && bestCount === 1 && optionVotes[idx] === best,
      });
    }

    // cross-check logs vs state บนเชน (view choiceVoted) — การตรวจสอบผ่าน Block Chain โดยตรง
    let tallyMatchesView: boolean | null = null;
    if (live) {
      tallyMatchesView = true;
      if (tallyChoiceMax(id) >= opts.length || opts.length !== live.choiceVotedWei.length) {
        tallyMatchesView = false;
      }
      for (let idx = 0; tallyMatchesView && idx < opts.length; idx++) {
        const chainAmt = live.choiceVotedWei[idx] ?? 0n;
        if (chainAmt !== opts[idx]!.votesWei) {
          tallyMatchesView = false;
          break;
        }
      }
      if (!tallyMatchesView) {
        warnings.push(`Proposal ${id}: vote logs do not match on-chain state`);
      }
    }

    return {
      id,
      category: cat,
      title: cat,
      owner,
      startTs,
      endTs,
      createTime,
      numOfChoice,
      minQuorumWei,
      totalVotedWei,
      userVotedLength,
      ipfs,
      closed,
      completed,
      quorumMet,
      options: opts,
      tallyMatchesView,
      voteRowCount: perIdVoteRows.get(id) ?? 0,
    };
  });

  const voteTokenVerified = voteTokenLive
    ? voteTokenLive.toLowerCase() === GKUB_TOKEN.toLowerCase()
    : false;
  if (voteTokenLive && !voteTokenVerified) {
    warnings.push(`voteToken() = ${voteTokenLive} ≠ config ${GKUB_TOKEN}`);
  }

  const allProposalStatesVerified = proposals.length === PROPOSAL_IDS.length &&
    proposals.every((proposal) => {
      const live = liveInfo.get(proposal.id);
      return (
        live != null &&
        live.proposalId === proposal.id &&
        live.choiceVotedWei.length > 0 &&
        live.startTs > 0 &&
        live.endTs >= live.startTs &&
        proposal.tallyMatchesView === true
      );
    });
  if (onchainOk && !allProposalStatesVerified) {
    warnings.push("Proposal state is incomplete or does not match vote logs");
  }

  // คะแนนทุกตัวมาจาก vote logs ที่สแกนครบแล้ว → แสดงผลได้ทันที
  // view calls (voteToken / getProposalInfoById) ใช้เป็น "การตรวจซ้ำ" เท่านั้น
  // ถ้าตรวจไม่ครบเพราะ RPC throttle จะขึ้นแถบเหลืองเตือน ไม่บล็อกทั้งหน้า
  const fullyVerified = onchainOk && logsOk && voteTokenVerified && allProposalStatesVerified;
  const mode: ModelMode = onchainOk && logsOk ? "live" : "unavailable";

  const totalVoteCount = [...perIdVoteRows.values()].reduce((s, v) => s + v, 0);

  return {
    model: {
      mode,
      fullyVerified,
      fetchedAtMs: Date.now(),
      latestBlock,
      voteToken: voteTokenLive,
      voteTokenVerified,
      proposals,
      votes,
      refunds,
      uniqueVoters: uniqueVoters.size,
      totalVoteCount,
      totalVoteWei,
      warnings,
    },
    scannedTo: onchainOk ? latestBlock : p.fromBlock - 1,
  };
}
