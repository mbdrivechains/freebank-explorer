import config from '../config';
import logger from '../logger';
import { IDifficultyAdjustment } from '../mempool.interfaces';
import blocks from './blocks';
import bitcoinApi from './bitcoin/bitcoin-api-factory';
import bitcoinClient from './bitcoin/bitcoin-client';
import DB from '../database';

export interface DifficultyAdjustment {
  progressPercent: number;       // Percent: 0 to 100
  difficultyChange: number;      // Percent: -75 to 300
  estimatedRetargetDate: number; // Unix time in ms
  remainingBlocks: number;       // Block count
  remainingTime: number;         // Duration of time in ms
  previousRetarget: number;      // Percent: -75 to 300
  previousTime: number;          // Unix time in ms
  nextRetargetHeight: number;    // Block Height
  timeAvg: number;               // Duration of time in ms
  adjustedTimeAvg;               // Expected block interval with hashrate implied over last 504 blocks
  timeOffset: number;            // (Testnet) Time since last block (cap @ 20min) in ms
  expectedBlocks: number;         // Block count
  asert?: AsertInfo | null;      // easynet: above the ASERT anchor, the per-block difficulty (the fields above are then moot)
  retarget?: Retarget288Info | null; // easynet: from the 288-block rule's height, its next retarget (the same)
}

// easynet: ASERT (aserti3-2d, as in ABC and eCash; ecash-com/bitcoin PR #2). Above the anchor height every block's
// target is set from the anchor block's target and how far the chain is ahead of or behind a 10-minute schedule,
// counted from the anchor's parent:
//   target(h) = anchor target * 2^((time(h-1) - time(anchor parent) - 600 * (h-1 - anchor + 1)) / half-life)
// computed here exactly as consensus does (integer arithmetic, the cubic approximation of 2^x, compact bits), so the
// figures equal the node's. The testnet 20-minute rule ends at the anchor: from easynet-3.1 (2026-10-13; Michael: "for
// now just take out the 20 min rule") no block above it may be mined at the minimum difficulty.
export interface AsertInfo {
  anchorHeight: number;
  halfLife: number;          // seconds
  tipDifficulty: number;     // the tip's ASERT difficulty (what a normal block at its height needed)
  nextDifficulty: number;    // what the next normal block needs: fixed once the tip is known
  nextBits: number;          // its compact target (nBits)
  nextChange: number;        // percent, next vs tip
  scheduleOffset: number;    // seconds; > 0: the chain is behind its 10-minute schedule (difficulty falls), < 0: ahead
  timeAvg: number;           // ms, average block time over the last timeAvgBlocks blocks
  timeAvgBlocks: number;
  endHeight: number;         // the first block no longer under ASERT (the 288-block rule's height); 0 = ASERT never ends
}

// easynet-4.2 (D-2026-12-10-2): eCash's ASERT (ecash-com/bitcoin PR #6, ported by easynet) replaces the 288-block rule
// at the node's `ecx_asert_height` (getblockchaininfo; 6,624 planned, 6,912 if late). The order is then the other way
// round: the 288-block rule from genesis up to the anchor (the block before that height, whose bits the rule sets) and
// ASERT above it, with the same aserti3-2d (half-life 172,800 s, the clock from the anchor's parent, clamped to the
// proof-of-work limit) and no 20-minute rule. The explorer reads the height from the node, so it follows whatever
// easynet ships; ASERT_ANCHOR_HEIGHT, when set, overrides it.
export type DifficultyRule = 'pre' | 'asert' | 'r288';

/** Which rule sets the difficulty of the block at `height`, given the ASERT anchor (0: no ASERT) and the 288-block
 *  rule's height (0: none). Two orders: easynet-3, ASERT above the anchor until the rule's height (anchor < rule's
 *  height; the 2016-block rule before the anchor); easynet-4 and 4.2, the rule from genesis (the blocks before its
 *  height keep their parent's bits) up to the anchor, then ASERT. */
export function difficultyRuleAt(height: number, anchorHeight: number, retarget288Height: number): DifficultyRule {
  if (anchorHeight > 0 && (retarget288Height <= 0 || anchorHeight < retarget288Height)) {
    return retarget288Height > 0 && height >= retarget288Height ? 'r288' : height > anchorHeight ? 'asert' : 'pre';
  }
  if (anchorHeight > 0 && height > anchorHeight) {
    return 'asert';
  }
  return retarget288Height > 0 ? 'r288' : 'pre';
}

/** Whether the 288-block rule runs from genesis (no ASERT before it): easynet-4 and 4.2. */
export function retarget288FromGenesis(anchorHeight: number, retarget288Height: number): boolean {
  return retarget288Height > 0 && !(anchorHeight > 0 && anchorHeight < retarget288Height);
}

// easynet-3.2 (D-2026-10-27-1, Michael: "lets apply same daa there too"): from RETARGET288_HEIGHT (the node's
// EcashHeight, 4032; ASERT ends there, EcashAsertEndHeight) eCash mainnet's 288-block retarget (ecash-com/bitcoin
// 5bd8690) replaces ASERT. Only a block at a multiple of 288 can change the difficulty. The block at the rule's height
// (4032 = 14 x 288) carries RETARGET288_FORK_BITS whatever came before; each later retarget block gets
//   target = old target * (6T + measured) / 7T,   T = 288 x 600 s,
// where measured runs from the previous window's last block to this window's last (the first window starts at the fork
// block itself, 287 intervals) and is clamped to T/4 .. 4T, so a step moves the difficulty at most +12% or -30%. The old
// target is the window's first block's (enforce_BIP94). No 20-minute rule. Computed as pow.cpp does
// (GetNextWorkRequired, CalculateNextWorkRequired), so the figures equal the node's.
// easynet-4 (D-2026-10-29-5): no ASERT (ASERT_ANCHOR_HEIGHT 0) and the rule from block 288, so blocks 1-287 keep
// genesis's bits (the node's 2016-block retarget is never reached) and the rule's figures apply from genesis on.
export const RETARGET_INTERVAL = 288;
export const RETARGET_TIMESPAN = RETARGET_INTERVAL * 600;

export interface Retarget288Rule {
  height: number;            // the rule's first block (the fork block)
  forkBits: number;          // the bits that block must carry
  powLimitBits: number;
}

/** A block's timestamp and bits by height, on the chain being extended. */
export type HeaderAt = (height: number) => { time: number, bits: number } | undefined;

export interface Retarget288Info {
  height: number;                 // the rule's first block
  tipDifficulty: number;
  nextBits: number;               // what the next block needs: exact
  nextDifficulty: number;
  nextChange: number;             // percent, next vs tip (0 except at a retarget)
  retargetHeight: number;         // the next block that can change the difficulty
  remainingBlocks: number;        // blocks to mine up to and including it
  windowStart: number | null;     // the block that retarget measures from; null: it is the fork block (a fixed difficulty)
  windowIntervals: number;        // the intervals it measures (287 in the first window, 288 after)
  minedIntervals: number;         // how many of them are mined
  elapsed: number | null;         // seconds from the window's start to the tip
  projectedChange: number | null; // percent: that retarget's change if blocks keep the window's pace (exact once it is
                                  // next, and for the fork block, whose difficulty is fixed)
  forkDifficulty: number;         // the fork block's fixed difficulty
  previousRetargetHeight: number | null;
  previousChange: number | null;  // percent, at the previous retarget (or the fork block)
  estimatedRetargetTime: number;  // ms, at the window's pace
  timeAvg: number;                // ms, average block time over the last timeAvgBlocks blocks
  timeAvgBlocks: number;
  endHeight: number;              // easynet-4.2: ASERT's first block, when the rule ends before its next retarget
                                  // (retargetHeight is then that block, and projectedChange null); 0 otherwise
}

export interface AsertAnchor {
  height: number;
  hash: string;
  bits: number;              // the anchor block's nBits
  parentTime: number;        // the anchor's parent's timestamp: ASERT's clock starts there
  powLimitBits: number;      // the proof-of-work limit as compact bits (ASERT_POW_LIMIT_BITS, else the genesis nBits)
}

/** easynet: one block of the ASERT page's series (GET /api/v1/mining/asert). */
export interface AsertBlock {
  height: number;
  hash: string;
  time: number;              // block timestamp, seconds
  interval: number | null;   // seconds since its parent's timestamp (can be negative: timestamps need not rise)
  bits: number;
  difficulty: number;
  expectedBits: number | null;   // above the anchor: the bits ASERT (or, from its height, the 288-block rule) gives this block
  scheduleOffset: number | null; // under ASERT: seconds behind (> 0) or ahead (< 0) of the 10-minute schedule
  windowOffset: number | null;   // under the 288-block rule: the same within its window, from the block it measures from
  txCount: number;
  pool: string | null;
}

const BLOCK_SPACING = 600n;

/** Core's arith_uint256::SetCompact (no negative or overflow targets reach here). */
export function targetFromBits(bits: number): bigint {
  const size = bits >>> 24;
  const word = BigInt(bits & 0x007fffff);
  return size <= 3 ? word >> BigInt(8 * (3 - size)) : word << BigInt(8 * (size - 3));
}

/** Core's arith_uint256::GetCompact. */
export function bitsFromTarget(target: bigint): number {
  let size = target === 0n ? 0 : target.toString(16).length + 1 >> 1;
  let compact = size <= 3 ? Number(target << BigInt(8 * (3 - size))) : Number(target >> BigInt(8 * (size - 3)));
  if (compact & 0x00800000) {
    compact >>= 8;
    size++;
  }
  return (compact | (size << 24)) >>> 0;
}

/** Core's GetDifficulty for an nBits. */
export function difficultyFromBits(bits: number): number {
  let shift = (bits >>> 24) & 0xff;
  let diff = 0x0000ffff / (bits & 0x00ffffff);
  while (shift < 29) {
    diff *= 256;
    shift++;
  }
  while (shift > 29) {
    diff /= 256;
    shift--;
  }
  return diff;
}

/** CalculateASERT (aserti3-2d): the nBits of the block at `height` whose parent has timestamp `prevTime`. */
export function asertBits(anchor: AsertAnchor, height: number, prevTime: number, halfLife: number): number {
  const powLimit = targetFromBits(anchor.powLimitBits);
  const timeDiff = BigInt(prevTime - anchor.parentTime);
  const heightDiff = BigInt(height - 1 - anchor.height);
  const exponent = ((timeDiff - BLOCK_SPACING * (heightDiff + 1n)) * 65536n) / BigInt(halfLife); // truncates, as C++
  let shifts = exponent >> 16n;           // arithmetic shift (floor), as in consensus
  const frac = exponent & 0xffffn;
  const factor = 65536n + ((195766423245049n * frac + 971821376n * frac * frac + 5127n * frac * frac * frac + (1n << 47n)) >> 48n);
  let next = targetFromBits(anchor.bits) * factor;
  shifts -= 16n;
  // consensus shifts a 256-bit number and takes powLimit on overflow; a BigInt cannot overflow, and anything that big
  // is above powLimit, so the clamp below gives the same
  next = shifts <= 0n ? next >> -shifts : next << shifts;
  if (next === 0n) {
    next = 1n;
  } else if (next > powLimit) {
    next = powLimit;
  }
  return bitsFromTarget(next);
}

/** ASERT figures for a tip above the anchor; `recent` holds the latest blocks in height order, ending at the tip. */
export function calcAsert(anchor: AsertAnchor, halfLife: number, recent: { height: number, timestamp: number }[], endHeight = 0): AsertInfo | null {
  const tip = recent[recent.length - 1];
  if (!tip || tip.height < anchor.height) {
    return null;
  }
  const parent = recent.find((b) => b.height === tip.height - 1);
  const nextBits = asertBits(anchor, tip.height + 1, tip.timestamp, halfLife);
  const nextDifficulty = difficultyFromBits(nextBits);
  // the anchor itself is the other rule's block: its own bits
  const tipDifficulty = tip.height === anchor.height ? difficultyFromBits(anchor.bits)
    : parent ? difficultyFromBits(asertBits(anchor, tip.height, parent.timestamp, halfLife)) : NaN;
  // the run of consecutive heights that ends at the tip
  let first = recent.length - 1;
  while (first > 0 && recent[first - 1].height === recent[first].height - 1) {
    first--;
  }
  const span = tip.height - recent[first].height;
  return {
    anchorHeight: anchor.height,
    halfLife,
    tipDifficulty,
    nextDifficulty,
    nextBits,
    nextChange: tipDifficulty > 0 ? (nextDifficulty / tipDifficulty - 1) * 100 : 0,
    scheduleOffset: tip.timestamp - anchor.parentTime - 600 * (tip.height - anchor.height + 1),
    timeAvg: span > 0 ? Math.round((tip.timestamp - recent[first].timestamp) / span * 1000) : 0,
    timeAvgBlocks: span,
    endHeight,
  };
}

/** The block a retarget at `height` measures from: the previous window's last block, never before the fork block. */
export function retargetWindowStart(rule: Retarget288Rule, height: number): number {
  const first = height - RETARGET_INTERVAL;
  return height > rule.height ? Math.max(first - 1, rule.height) : first;
}

function capBits(target: bigint, powLimitBits: number): number {
  const powLimit = targetFromBits(powLimitBits);
  return bitsFromTarget(target > powLimit ? powLimit : target);
}

/** CalculateNextWorkRequired from the fork on: the old target moved 1/7 of the way to the measured rate. */
export function dampedBits(oldBits: number, measured: number, powLimitBits: number): number {
  const clamped = Math.min(Math.max(measured, RETARGET_TIMESPAN / 4), RETARGET_TIMESPAN * 4);
  return capBits(targetFromBits(oldBits) * BigInt(6 * RETARGET_TIMESPAN + clamped) / BigInt(7 * RETARGET_TIMESPAN), powLimitBits);
}

/** GetNextWorkRequired from the rule's height, or below it when no ASERT runs first (the parent's bits: no 20-minute
 *  rule, and the 2016-block retarget lies beyond the rule's height): the nBits of the block at `height`; null if a
 *  block it reads is missing from `headerAt`. */
export function retarget288Bits(rule: Retarget288Rule, height: number, headerAt: HeaderAt): number | null {
  const parent = headerAt(height - 1);
  if (!parent) {
    return null;
  }
  if (height < rule.height || height % RETARGET_INTERVAL !== 0) {
    return parent.bits; // between retargets the parent's bits hold, however late the block
  }
  if (height === rule.height) {
    return capBits(targetFromBits(rule.forkBits), rule.powLimitBits);
  }
  const start = headerAt(retargetWindowStart(rule, height));
  const first = headerAt(height - RETARGET_INTERVAL); // the window's first block (enforce_BIP94)
  if (!start || !first) {
    return null;
  }
  return dampedBits(first.bits, parent.time - start.time, rule.powLimitBits);
}

/** The 288-block rule's figures for a tip whose next block is at or above the rule's height, or any tip when no rule
 *  runs before it (`fromGenesis`, easynet-4: the fork block is then the next retarget). `headerAt` must hold the tip,
 *  the next retarget's window start and first block, and the block before that first block. */
export function calcRetarget288(rule: Retarget288Rule, tip: { height: number, timestamp: number, bits: number },
  headerAt: HeaderAt, recent: { height: number, timestamp: number }[], fromGenesis = false, endHeight = 0): Retarget288Info | null {
  const next = tip.height + 1;
  if ((next < rule.height && !fromGenesis) || (endHeight > 0 && next >= endHeight)) {
    return null;
  }
  const nextBits = retarget288Bits(rule, next, headerAt);
  if (nextBits === null) {
    return null;
  }
  const tipDifficulty = difficultyFromBits(tip.bits);
  const nextDifficulty = difficultyFromBits(nextBits);
  const change = (bits: number, from: number) => (difficultyFromBits(bits) / from - 1) * 100;
  const ruleRetargetHeight = Math.ceil(next / RETARGET_INTERVAL) * RETARGET_INTERVAL;
  // easynet-4.2: ASERT takes over before (or at) the rule's next retarget, which then never comes
  const ends = endHeight > 0 && ruleRetargetHeight >= endHeight;
  const retargetHeight = ends ? endHeight : ruleRetargetHeight;
  const remainingBlocks = retargetHeight - tip.height;
  const forkDifficulty = difficultyFromBits(capBits(targetFromBits(rule.forkBits), rule.powLimitBits));

  let windowStart: number | null = null;
  let windowIntervals = 0;
  let minedIntervals = 0;
  let elapsed: number | null = null;
  let projectedChange: number | null = ends ? null : retargetHeight === next ? change(nextBits, tipDifficulty)
    : retargetHeight === rule.height ? (forkDifficulty / tipDifficulty - 1) * 100 : null;
  if (ruleRetargetHeight > rule.height) {
    windowStart = retargetWindowStart(rule, ruleRetargetHeight);
    const start = headerAt(windowStart);
    windowIntervals = ruleRetargetHeight - 1 - windowStart;
    minedIntervals = tip.height - windowStart;
    if (start && minedIntervals > 0) {
      elapsed = tip.timestamp - start.time;
      if (projectedChange === null && !ends) {
        // between retargets every block in the window carries the tip's bits, the window's first block's included
        const projected = Math.round(elapsed * windowIntervals / minedIntervals);
        projectedChange = change(dampedBits(tip.bits, projected, rule.powLimitBits), tipDifficulty);
      }
    }
  }

  const previousRetargetHeight = ruleRetargetHeight - RETARGET_INTERVAL >= rule.height ? ruleRetargetHeight - RETARGET_INTERVAL : null;
  let previousChange: number | null = null;
  if (previousRetargetHeight !== null) {
    const before = headerAt(previousRetargetHeight - 1);
    const at = headerAt(previousRetargetHeight);
    if (before && at) {
      previousChange = change(at.bits, difficultyFromBits(before.bits));
    }
  }

  // the window's average block time once it has a few blocks; until then the run of recent blocks
  let timeAvgBlocks = minedIntervals;
  let timeAvg = elapsed !== null && minedIntervals > 0 ? Math.round(elapsed / minedIntervals * 1000) : 0;
  if (minedIntervals < 6) {
    let first = recent.length - 1;
    while (first > 0 && recent[first - 1].height === recent[first].height - 1) {
      first--;
    }
    timeAvgBlocks = recent.length ? tip.height - recent[first].height : 0;
    timeAvg = timeAvgBlocks > 0 ? Math.round((tip.timestamp - recent[first].timestamp) / timeAvgBlocks * 1000) : 0;
  }

  return {
    height: rule.height,
    tipDifficulty,
    nextBits,
    nextDifficulty,
    nextChange: change(nextBits, tipDifficulty),
    retargetHeight,
    remainingBlocks,
    windowStart,
    windowIntervals,
    minedIntervals,
    elapsed,
    projectedChange,
    previousRetargetHeight,
    previousChange,
    forkDifficulty,
    estimatedRetargetTime: tip.timestamp * 1000 + remainingBlocks * (timeAvg || 600_000),
    timeAvg,
    timeAvgBlocks,
    endHeight: ends ? endHeight : 0,
  };
}

/**
 * Calculate the difficulty increase/decrease by using the `bits` integer contained in two
 * block headers.
 *
 * Warning: Only compare `bits` from blocks in two adjacent difficulty periods. This code
 * assumes the maximum difference is x4 or /4 (as per the protocol) and will throw an
 * error if an exponent difference of 2 or more is seen.
 *
 * @param {number} oldBits The 32 bit `bits` integer from a block header.
 * @param {number} newBits The 32 bit `bits` integer from a block header in the next difficulty period.
 * @returns {number} A floating point decimal of the difficulty change from old to new.
 *          (ie. 21.3 means 21.3% increase in difficulty, -21.3 is a 21.3% decrease in difficulty)
 */
export function calcBitsDifference(oldBits: number, newBits: number): number {
  // Must be
  // - integer
  // - highest exponent is 0x20, so max value (as integer) is 0x207fffff
  // - min value is 1 (exponent = 0)
  // - highest bit of the number-part is +- sign, it must not be 1
  const verifyBits = (bits: number): void => {
    if (
      Math.floor(bits) !== bits ||
      bits > 0x207fffff ||
      bits < 1 ||
      (bits & 0x00800000) !== 0 ||
      (bits & 0x007fffff) === 0
    ) {
      throw new Error('Invalid bits');
    }
  };
  verifyBits(oldBits);
  verifyBits(newBits);

  // No need to mask exponents because we checked the bounds above
  const oldExp = oldBits >> 24;
  const newExp = newBits >> 24;
  const oldNum = oldBits & 0x007fffff;
  const newNum = newBits & 0x007fffff;
  // The diff can only possibly be 1, 0, -1
  // (because maximum difficulty change is x4 or /4 (2 bits up or down))
  let result: number;
  switch (newExp - oldExp) {
    // New less than old, target lowered, difficulty increased
    case -1:
      result = ((oldNum << 8) * 100) / newNum - 100;
      break;
    // Same exponent, compare numbers as is.
    case 0:
      result = (oldNum * 100) / newNum - 100;
      break;
    // Old less than new, target raised, difficulty decreased
    case 1:
      result = (oldNum * 100) / (newNum << 8) - 100;
      break;
    default:
      throw new Error('Impossible exponent difference');
  }

  // Min/Max values
  return result > 300 ? 300 : result < -75 ? -75 : result;
}

export function calcDifficultyAdjustment(
  DATime: number,
  quarterEpochTime: number | null,
  nowSeconds: number,
  blockHeight: number,
  previousRetarget: number,
  network: string,
  latestBlockTimestamp: number,
  twentyMinuteRule = network === 'testnet', // easynet: false once the next block is above the ASERT anchor
): DifficultyAdjustment {
  const EPOCH_BLOCK_LENGTH = 2016; // Bitcoin mainnet
  const BLOCK_SECONDS_TARGET = 600; // Bitcoin mainnet
  const TESTNET_MAX_BLOCK_SECONDS = 1200; // Bitcoin testnet

  const diffSeconds = Math.max(0, nowSeconds - DATime);
  const blocksInEpoch = (blockHeight >= 0) ? blockHeight % EPOCH_BLOCK_LENGTH : 0;
  const progressPercent = (blockHeight >= 0) ? blocksInEpoch / EPOCH_BLOCK_LENGTH * 100 : 100;
  const remainingBlocks = EPOCH_BLOCK_LENGTH - blocksInEpoch;
  const nextRetargetHeight = (blockHeight >= 0) ? blockHeight + remainingBlocks : 0;
  const expectedBlocks = diffSeconds / BLOCK_SECONDS_TARGET;
  const actualTimespan = (blocksInEpoch === 2015 ? latestBlockTimestamp : nowSeconds) - DATime;

  let difficultyChange = 0;
  let timeAvgSecs = blocksInEpoch ? diffSeconds / blocksInEpoch : BLOCK_SECONDS_TARGET;
  let adjustedTimeAvgSecs = timeAvgSecs;

  // for the first 504 blocks of the epoch, calculate the expected avg block interval
  // from a sliding window over the last 504 blocks
  if (quarterEpochTime && blocksInEpoch < 503) {
    const timeLastEpoch = DATime - quarterEpochTime;
    const adjustedTimeLastEpoch = timeLastEpoch * (1 + (previousRetarget / 100));
    const adjustedTimeSpan = diffSeconds + adjustedTimeLastEpoch;
    adjustedTimeAvgSecs = adjustedTimeSpan / 503;
    difficultyChange = (BLOCK_SECONDS_TARGET / (adjustedTimeSpan / 504) - 1) * 100;
  } else {
    difficultyChange = (BLOCK_SECONDS_TARGET / (actualTimespan / (blocksInEpoch + 1)) - 1) * 100;
  }

  // Max increase is x4 (+300%)
  if (difficultyChange > 300) {
    difficultyChange = 300;
  }
  // Max decrease is /4 (-75%)
  if (difficultyChange < -75) {
    difficultyChange = -75;
  }

  // Testnet difficulty is set to 1 after 20 minutes of no blocks,
  // therefore the time between blocks will always be below 20 minutes (1200s).
  let timeOffset = 0;
  if (twentyMinuteRule) {
    if (timeAvgSecs > TESTNET_MAX_BLOCK_SECONDS) {
      timeAvgSecs = TESTNET_MAX_BLOCK_SECONDS;
    }

    const secondsSinceLastBlock = nowSeconds - latestBlockTimestamp;
    if (secondsSinceLastBlock + timeAvgSecs > TESTNET_MAX_BLOCK_SECONDS) {
      timeOffset = -Math.min(secondsSinceLastBlock, TESTNET_MAX_BLOCK_SECONDS) * 1000;
    }
  }

  const timeAvg = Math.floor(timeAvgSecs * 1000);
  const adjustedTimeAvg = Math.floor(adjustedTimeAvgSecs * 1000);
  const remainingTime = remainingBlocks * adjustedTimeAvg;
  const estimatedRetargetDate = remainingTime + nowSeconds * 1000;

  return {
    progressPercent,
    difficultyChange,
    estimatedRetargetDate,
    remainingBlocks,
    remainingTime,
    previousRetarget,
    previousTime: DATime,
    nextRetargetHeight,
    timeAvg,
    adjustedTimeAvg,
    timeOffset,
    expectedBlocks,
  };
}

class DifficultyAdjustmentApi {
  private asertAnchor: AsertAnchor | null = null;
  private asertLoadedAt = 0;
  private asertLoading = false;
  private powLimitBits: number | null = null;
  private retargetHeaders = new Map<number, { time: number, bits: number }>();
  private retargetFor = 0;        // the retarget height those blocks serve
  private retargetLoadedAt = 0;
  private retargetLoading = false;
  private nodeAsertHeight = 0;    // easynet-4.2: getblockchaininfo's ecx_asert_height (0: none scheduled)
  private nodeAsertLoadedAt = 0;
  private nodeAsertLoading = false;

  /** easynet: the ASERT anchor: ASERT_ANCHOR_HEIGHT when set, else the block before the node's ecx_asert_height
   *  (0: no ASERT). */
  private anchorHeight(): number {
    if (config.MEMPOOL.ASERT_ANCHOR_HEIGHT > 0) {
      return config.MEMPOOL.ASERT_ANCHOR_HEIGHT;
    }
    return this.nodeAsertHeight > 0 ? this.nodeAsertHeight - 1 : 0;
  }

  /** easynet-4.2: the node's ecx_asert_height (getblockchaininfo; absent before the ASERT release), again every
   *  10 minutes, so a node upgrade or a changed height is picked up without a restart. @asyncSafe */
  private async $loadNodeAsertHeight(): Promise<void> {
    if (this.nodeAsertLoading || config.MEMPOOL.ASERT_ANCHOR_HEIGHT > 0) {
      return;
    }
    this.nodeAsertLoading = true;
    try {
      const info: any = await bitcoinClient.getBlockchainInfo();
      const height = Number(info?.ecx_asert_height);
      const before = this.nodeAsertHeight;
      this.nodeAsertHeight = Number.isInteger(height) && height > 1 ? height : 0;
      this.nodeAsertLoadedAt = Date.now();
      if (this.nodeAsertHeight !== before) {
        logger.info(this.nodeAsertHeight ? `ASERT from block ${this.nodeAsertHeight} (the node's ecx_asert_height)` : 'The node schedules no ASERT');
      }
    } catch (e) {
      logger.warn(`ecx_asert_height: cannot read getblockchaininfo (${e instanceof Error ? e.message : e})`);
    } finally {
      this.nodeAsertLoading = false;
    }
  }

  /** Reads the node's ASERT height when it was never read or is 10 minutes old; awaits only the first read. */
  private async $refreshNodeAsertHeight(wait: boolean): Promise<void> {
    if (config.MEMPOOL.ASERT_ANCHOR_HEIGHT > 0 || Date.now() - this.nodeAsertLoadedAt <= 600_000) {
      return;
    }
    const load = this.$loadNodeAsertHeight();
    if (wait && this.nodeAsertLoadedAt === 0) {
      await load;
    }
  }

  /** easynet: the 288-block rule, once the proof-of-work limit is known; null when RETARGET288_HEIGHT is 0. */
  private retargetRule(): Retarget288Rule | null {
    const height = config.MEMPOOL.RETARGET288_HEIGHT;
    if (height <= 0 || this.powLimitBits === null) {
      return null;
    }
    return { height, forkBits: config.MEMPOOL.RETARGET288_FORK_BITS, powLimitBits: this.powLimitBits };
  }

  /** easynet: the blocks the next 288-block retarget reads (the block it measures from, the window's first block and
   *  the block before it) from the node; again when the retarget height moves or after 10 minutes (a reorg). @asyncSafe */
  private async $loadRetargetHeaders(rule: Retarget288Rule, retargetHeight: number, tipHeight: number): Promise<void> {
    if (this.retargetLoading) {
      return;
    }
    this.retargetLoading = true;
    try {
      const heights = new Set([retargetWindowStart(rule, retargetHeight), retargetHeight - RETARGET_INTERVAL,
        retargetHeight - RETARGET_INTERVAL - 1]);
      const headers = new Map<number, { time: number, bits: number }>();
      for (const height of heights) {
        if (height >= 0 && height <= tipHeight) {
          const block = await bitcoinApi.$getBlock(await bitcoinApi.$getBlockHash(height));
          headers.set(height, { time: block.timestamp, bits: block.bits });
        }
      }
      this.retargetHeaders = headers;
      this.retargetFor = retargetHeight;
      this.retargetLoadedAt = Date.now();
    } catch (e) {
      logger.warn(`288-block retarget ${retargetHeight}: cannot read its blocks from the node (${e instanceof Error ? e.message : e})`);
    } finally {
      this.retargetLoading = false;
    }
  }

  /** easynet: the proof-of-work limit (ASERT_POW_LIMIT_BITS, else the genesis block's bits: right only while genesis
   *  sits at the limit) and, for a height above 0, the ASERT anchor block and its parent from the node; again every
   *  10 minutes, so a reorg across the anchor or a chain reset is picked up. @asyncSafe */
  private async $loadAsertAnchor(height: number): Promise<void> {
    if (this.asertLoading) {
      return;
    }
    this.asertLoading = true;
    try {
      this.powLimitBits = config.MEMPOOL.ASERT_POW_LIMIT_BITS
        || (await bitcoinApi.$getBlock(await bitcoinApi.$getBlockHash(0))).bits;
      if (height <= 0) {
        return; // only the proof-of-work limit: the anchor is not mined yet
      }
      const hash = await bitcoinApi.$getBlockHash(height);
      const anchor = await bitcoinApi.$getBlock(hash);
      const parent = await bitcoinApi.$getBlock(anchor.previousblockhash);
      this.asertAnchor = { height, hash, bits: anchor.bits, parentTime: parent.timestamp, powLimitBits: this.powLimitBits };
      this.asertLoadedAt = Date.now();
    } catch (e) {
      logger.warn(`ASERT anchor ${height}: cannot read it from the node (${e instanceof Error ? e.message : e})`);
    } finally {
      this.asertLoading = false;
    }
  }

  /**
   * easynet: the last `count` blocks for the ASERT page (plus `extra` earlier ones, for the hashrate windows), from the
   * explorer's database, with each block's interval and, above the anchor, ASERT's expected bits and schedule offset
   * (from the 288-block rule's height: that rule's bits and the offset within its window).
   * @asyncUnsafe
   */
  public async $getAsertBlocks(count: number, extra: number): Promise<{
    tipHeight: number, anchorHeight: number, halfLife: number, powLimitBits: number | null, anchor: AsertAnchor | null,
    retarget288Height: number, retarget288ForkBits: number, blocks: AsertBlock[],
  }> {
    await this.$refreshNodeAsertHeight(true);
    const anchorHeight = this.anchorHeight();
    const tipHeight = blocks.getCurrentBlockHeight();
    const anchorExists = anchorHeight > 0 && tipHeight >= anchorHeight;
    if (this.powLimitBits === null || (anchorExists && this.asertAnchor?.height !== anchorHeight)) {
      await this.$loadAsertAnchor(anchorExists ? anchorHeight : 0);
    }
    const anchor = anchorExists && this.asertAnchor?.height === anchorHeight ? this.asertAnchor : null;
    const rule = this.retargetRule();
    const from = Math.max(0, tipHeight - count - extra + 1);
    // a retarget reads back to the previous window's last block
    const lookback = rule && tipHeight >= rule.height ? RETARGET_INTERVAL + 1 : 0;
    const [rows]: any[] = await DB.query(
      `SELECT blocks.height, blocks.hash, UNIX_TIMESTAMP(blocks.blockTimestamp) AS time, blocks.bits, blocks.difficulty,
              blocks.tx_count AS txCount, pools.name AS pool
         FROM blocks LEFT JOIN pools ON pools.id = blocks.pool_id
        WHERE blocks.stale = 0 AND blocks.height BETWEEN ? AND ?
        ORDER BY blocks.height`, [Math.max(0, from - 1 - lookback), tipHeight]);
    const byHeight = new Map<number, { time: number, bits: number }>();
    for (const r of rows) {
      byHeight.set(Number(r.height), { time: Number(r.time), bits: Number(r.bits) });
    }
    const headerAt: HeaderAt = (h) => byHeight.get(h);
    const out: AsertBlock[] = [];
    let prev: any = null;
    for (const r of rows) {
      const height = Number(r.height);
      const time = Number(r.time);
      const parent = prev && Number(prev.height) === height - 1 ? prev : null;
      // the rule's figures hold from genesis on when no ASERT runs before it (blocks before its height keep their
      // parent's bits); easynet-4.2: up to the anchor, then ASERT
      const which = difficultyRuleAt(height, anchorHeight, config.MEMPOOL.RETARGET288_HEIGHT);
      const retarget = rule !== null && height > 0 && which === 'r288';
      const above = which === 'asert' && anchor !== null && height > anchor.height;
      let expectedBits: number | null = null;
      let windowOffset: number | null = null;
      if (retarget) {
        expectedBits = retarget288Bits(rule, height, headerAt);
        // the window this block is in, measured by the next multiple of 288 above it
        const start = retargetWindowStart(rule, (Math.floor(height / RETARGET_INTERVAL) + 1) * RETARGET_INTERVAL);
        const startBlock = byHeight.get(start);
        windowOffset = startBlock && height >= rule.height ? time - startBlock.time - 600 * (height - start) : null;
      } else if (above && parent) {
        expectedBits = asertBits(anchor, height, Number(parent.time), config.MEMPOOL.ASERT_HALF_LIFE);
      }
      if (height >= from) {
        out.push({
          height, hash: r.hash, time,
          interval: parent ? time - Number(parent.time) : null,
          bits: Number(r.bits),
          difficulty: Number(r.difficulty),
          expectedBits,
          scheduleOffset: above ? time - anchor.parentTime - 600 * (height - anchor.height + 1) : null,
          windowOffset,
          txCount: Number(r.txCount),
          pool: r.pool ?? null,
        });
      }
      prev = r;
    }
    return {
      tipHeight, anchorHeight, halfLife: config.MEMPOOL.ASERT_HALF_LIFE, powLimitBits: this.powLimitBits, anchor,
      retarget288Height: config.MEMPOOL.RETARGET288_HEIGHT, retarget288ForkBits: config.MEMPOOL.RETARGET288_FORK_BITS, blocks: out,
    };
  }

  public getDifficultyAdjustment(): IDifficultyAdjustment | null {
    const DATime = blocks.getLastDifficultyAdjustmentTime();
    const previousRetarget = blocks.getPreviousDifficultyRetarget();
    const blockHeight = blocks.getCurrentBlockHeight();
    const blocksCache = blocks.getBlocks();
    const latestBlock = blocksCache[blocksCache.length - 1];
    if (!latestBlock) {
      return null;
    }
    const nowSeconds = Math.floor(new Date().getTime() / 1000);
    const quarterEpochBlockTime = blocks.getQuarterEpochBlockTime();
    void this.$refreshNodeAsertHeight(false);
    const anchorHeight = this.anchorHeight();
    const retargetHeight = config.MEMPOOL.RETARGET288_HEIGHT;
    // easynet-4 and 4.2: the 288-block rule from its height and nothing before it but genesis's bits (4.2: up to the
    // anchor, then ASERT)
    const retargetOnly = retarget288FromGenesis(anchorHeight, retargetHeight);
    const nextRule = difficultyRuleAt(latestBlock.height + 1, anchorHeight, retargetHeight);

    // easynet: no 20-minute rule for blocks above the ASERT anchor (nor at all on easynet-4), so no capped block times
    // or "due now" offset there
    const da: IDifficultyAdjustment = calcDifficultyAdjustment(
      DATime, quarterEpochBlockTime, nowSeconds, blockHeight, previousRetarget,
      config.MEMPOOL.NETWORK, latestBlock.timestamp,
      config.MEMPOOL.NETWORK === 'testnet' && !retargetOnly && !(anchorHeight > 0 && blockHeight >= anchorHeight),
    );
    da.asertHeight = anchorHeight > 0 ? anchorHeight + 1 : 0;
    const recent = blocksCache.map((b) => ({ height: b.height, timestamp: b.timestamp }));
    // easynet: from the 288-block rule's height (on easynet-4 from genesis) the difficulty changes every 288 blocks: the
    // next retarget and the window so far instead of mempool's 2016-block estimate
    if (nextRule === 'r288') {
      const rule = this.retargetRule();
      if (!rule) {
        void this.$loadAsertAnchor(0); // the proof-of-work limit
        return da;
      }
      const next = Math.ceil((latestBlock.height + 1) / RETARGET_INTERVAL) * RETARGET_INTERVAL;
      if (this.retargetFor !== next || Date.now() - this.retargetLoadedAt > 600_000) {
        void this.$loadRetargetHeaders(rule, next, latestBlock.height);
      }
      if (this.retargetFor === next) {
        const tip = { height: latestBlock.height, timestamp: latestBlock.timestamp, bits: latestBlock.bits };
        da.retarget = calcRetarget288(rule, tip,
          (h) => h === tip.height ? { time: tip.timestamp, bits: tip.bits } : this.retargetHeaders.get(h), recent, retargetOnly,
          retargetOnly && anchorHeight > 0 ? anchorHeight + 1 : 0);
      }
      return da;
    }
    // easynet: above the ASERT anchor the difficulty is set every block; say so instead of a 2016-block estimate
    if (nextRule === 'asert') {
      if (!this.asertAnchor || this.asertAnchor.height !== anchorHeight || Date.now() - this.asertLoadedAt > 600_000) {
        // the anchor and its parent are usually among the recent blocks (always with the anchor as the tip, when the
        // next block is ASERT's first): take them from there at once, else read them from the node for the next call
        const anchorBlock = blocksCache.find((b) => b.height === anchorHeight);
        const parentBlock = blocksCache.find((b) => b.height === anchorHeight - 1);
        const powLimitBits = this.powLimitBits ?? (config.MEMPOOL.ASERT_POW_LIMIT_BITS || null);
        if (anchorBlock && parentBlock && powLimitBits !== null && anchorBlock.previousblockhash === parentBlock.id) {
          this.powLimitBits = powLimitBits;
          this.asertAnchor = { height: anchorHeight, hash: anchorBlock.id, bits: anchorBlock.bits, parentTime: parentBlock.timestamp, powLimitBits };
          this.asertLoadedAt = Date.now();
        } else {
          void this.$loadAsertAnchor(anchorHeight);
        }
      }
      if (this.asertAnchor?.height === anchorHeight) {
        da.asert = calcAsert(this.asertAnchor, config.MEMPOOL.ASERT_HALF_LIFE, recent, retargetOnly ? 0 : retargetHeight);
      }
    }
    return da;
  }
}

export default new DifficultyAdjustmentApi();
