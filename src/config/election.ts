/**
 * ============================================================
 *  KUB Community Council Election Round 2 — on-chain config
 * ============================================================
 * ทุกค่าด้านล่างยืนยันจากแหล่งจริง ไม่มีการเดา:
 *
 * 1) PROPOSAL_CONTRACT  = GKubProposalV2
 *    - kubscan.com getsourcecode (keyless): ContractName=GKubProposalV2,
 *      Compiler v0.8.17+commit.8df45f5f, Optimization true (20000 runs), IsProxy=false
 *    - owner ของทุก proposal ในเลือกตั้ง Round 2 (สแกน tx จริงจาก kubscan txlist)
 *    - constructor args (จาก kubscan): adminRouter=0x15122c…4eba, kyc=0xf98d63…49d5,
 *      callHelper=0xa755a1…2716, voteToken=0x584871…5dab (gKUB)
 *
 * 2) GKUB_TOKEN = 0x5848718437583e7a086c97836344aa43bfa55dab
 *    - ยืนยัน 3 ชั้น: (a) constructor word4 (b) receipt ของ tx โหวตจริง
 *      0x63202d33… เห็น KAP20 Transfer( user → address(0) ) จาก emitter นี้
 *      (source: voteProposal เรียก voteToken.burn(user, amount)) (c) logic ใน source
 *
 * 3) ช่วงเลือกตั้ง: start 1792558800 (21 ต.ค. 2026 12:00 น. ICT) → end 1794286800
 *    (10 พ.ย. 2026 12:00 น. ICT) — ตรงกับ tx createProposal จริง
 *
 * 4) SCAN_START_BLOCK = 36255000 (proposal id 15–19 ถูกสร้างที่ block 36255246–36255256)
 *
 * 5) tally จาก getLogs ProposalVoted ตรวจเทียบกับ choiceVoted บนเชนทุกครั้งที่โหลด
 * ============================================================
 */

export const PROPOSAL_CONTRACT = "0x5aF70a51ddbb02e717540Dcda351706a1589F5B1" as const;
export const GKUB_TOKEN = "0x5848718437583e7a086c97836344aa43bfa55dab" as const;

export const ROUND_START_TS = 1792558800; // 21 ต.ค. 2026 12:00 น. (ไทย)
export const ROUND_END_TS = 1794286800; // 10 พ.ย. 2026 12:00 น. (ไทย)

export const SCAN_START_BLOCK = 36255000;

export const PROPOSAL_IDS = [15, 16, 17, 18, 19] as const;
export type ProposalId = (typeof PROPOSAL_IDS)[number];

/** หมวดของ proposal — เรียงตามหน้า kubcouncil จริง */
export const CATEGORY_BY_ID: Record<ProposalId, string> = {
  19: "Builder & Developer",
  18: "Community Contributor",
  17: "KOL",
  16: "KUB Coin Holder",
  15: "Node Validator",
};

/** ลำดับการแสดงผล: Builder & Developer → Community Contributor → KOL → KUB Coin Holder → Node Validator */
export const DISPLAY_ORDER: ProposalId[] = [19, 18, 17, 16, 15];

export const APP_CONFIG = {
  // 4000 บล็อก/ครั้ง ทำให้ช่วงเลือกตั้ง (1.3M บล็อก) ต้องยิง ~324 request
  // → ชน rate limit "Request exceeds defined limit" แล้วขึ้น unavailable
  // 300k บล็อก/ครั้ง ทดสอบกับ rpc.kubchain.io แล้วผ่าน (เหลือ ~5 request)
  VOTE_CHUNK_BLOCKS: 300_000,
  /** ช่วงบล็อกต่อ request สำหรับ KUBScan API (ใช้เป็น fallback เมื่อ RPC ชน rate limit) */
  EXPLORER_CHUNK_BLOCKS: 400_000,
  API_TIMEOUT_MS: 8000,
  TX_FEED_LIMIT: 25,
} as const;

/** ABI ย่อที่ใช้จริง — ตัดมาจาก ABI เต็มของ GKubProposalV2 (kubscan getsourcecode)
 *  event/function ทุกตัวรวม struct คงชื่อ field ตามต้นฉบับ */
export const proposalAbi = [
  // ============ events ============
  {
    type: "event",
    name: "ProposalVoted",
    inputs: [
      { name: "proposalId", type: "uint256", indexed: true },
      { name: "choice", type: "uint256", indexed: true },
      { name: "user", type: "address", indexed: true },
      { name: "gKubAmount", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "ProposalCreated",
    inputs: [
      { name: "proposalId", type: "uint256", indexed: true },
      { name: "owner", type: "address", indexed: true },
      { name: "createTime", type: "uint256" },
      { name: "startTime", type: "uint256" },
      { name: "endTime", type: "uint256" },
      { name: "numOfChoice", type: "uint256" },
      { name: "minQuorum", type: "uint256" },
      { name: "minVotePerTime", type: "uint256" },
      { name: "maxVotePerUser", type: "uint256" },
      { name: "isOnlyNext", type: "bool" },
      { name: "ipfs", type: "string" },
    ],
  },
  {
    type: "event",
    name: "ProposalClosed",
    inputs: [{ name: "proposalId", type: "uint256", indexed: true }],
  },
  {
    type: "event",
    name: "ProposalCompleted",
    inputs: [{ name: "proposalId", type: "uint256", indexed: true }],
  },
  {
    type: "event",
    name: "VoteTokenWithdrawn",
    inputs: [
      { name: "proposalId", type: "uint256", indexed: true },
      { name: "user", type: "address", indexed: true },
      { name: "gKubAmount", type: "uint256" },
    ],
  },
  // ============ read functions ============
  {
    type: "function",
    name: "getProposalInfoById",
    stateMutability: "view",
    inputs: [{ name: "proposalId", type: "uint256" }],
    outputs: [
      {
        name: "",
        type: "tuple",
        components: [
          { name: "proposalId", type: "uint256" },
          { name: "owner", type: "address" },
          { name: "createTime", type: "uint256" },
          { name: "startTime", type: "uint256" },
          { name: "endTime", type: "uint256" },
          { name: "choiceVoted", type: "uint256[]" },
          { name: "totalVoted", type: "uint256" },
          { name: "userVotedLength", type: "uint256" },
          { name: "minQuorum", type: "uint256" },
          { name: "minVotePerTime", type: "uint256" },
          { name: "maxVotePerUser", type: "uint256" },
          { name: "status", type: "uint256" },
          { name: "isOnlyNext", type: "bool" },
          { name: "ipfs", type: "string" },
        ],
      },
    ],
  },
  {
    type: "function",
    name: "getOpenProposalIdAll",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256[]" }],
  },
  {
    type: "function",
    name: "getProposalUserVotedByPage",
    stateMutability: "view",
    inputs: [
      { name: "proposalId", type: "uint256" },
      { name: "page", type: "uint256" },
      { name: "limit", type: "uint256" },
    ],
    outputs: [{ name: "", type: "address[]" }],
  },
  {
    type: "function",
    name: "voteToken",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
] as const;

/** topic0 ที่ยืนยันจาก log จริงบนเชน (24 logs ของช่วงเลือกตั้ง — ตรวจกับ ABI ตอนรันด้วย viem อัตโนมัติ) */
export const VERIFIED_TOPIC0 = {
  ProposalVoted: "0xf3801d77e9bff0fe5c3de5dfbdbe6cf3d04bb3e22005abfe7bf389dc78476fd1",
} as const;

/**
 * ชื่อผู้สมัคร (label สำหรับแสดงผล) — ตรวจตรงกับ index ของ choice บนเชนแล้ว
 * ณ 2026-10-22T07:42Z โดยเทียบ choice index กับ state บนเชน
 *
 * สำคัญ: ชื่อใช้เพื่อ label เท่านั้น คะแนนทุกตัววัดจากบล็อกเชน
 */
export const VERIFIED_CANDIDATE_NAMES: Record<number, readonly string[]> = {
  19: ["VUTICHAI KUNPIPAT", "NUTCHAITAT TANTANASUWAN", "Abstain"],
  18: ["NATTAWUT VISAYATAKSIN", "JAKKAPAN WINTHACHAI", "Abstain"],
  17: ["RATTAPOLWARICH PUNCHAN", "NOPNARONG YOOKONGDEE", "Abstain"],
  16: ["NARAYUT TITAWIRIYO", "NUTTAPORN JUNPRANOTE", "NOTHCHANON MALLIKAMAS", "Abstain"],
  15: ["CHATREE YUKEE", "SIRINUPONG JANTHONG", "Abstain"],
};
export const NAMES_VERIFIED_AT = "2026-10-22T07:42Z";
