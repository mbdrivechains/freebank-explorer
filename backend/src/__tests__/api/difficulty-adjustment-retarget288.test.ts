import {
  bitsFromTarget, calcRetarget288, dampedBits, difficultyFromBits, retarget288Bits, retargetWindowStart, targetFromBits,
  HeaderAt, Retarget288Rule, RETARGET_TIMESPAN,
} from '../../api/difficulty-adjustment';

// easynet-3.2: eCash mainnet's 288-block rule from block 4032 (D-2026-10-27-1), as the node computes it. The cases are
// the node's own (ecash/easynet branch easynet-daa288, src/test/pow_tests.cpp easynet_288_block_rule_after_asert), and
// a chain of uneven windows is replayed against `nodeNextBits` below, a line-by-line copy of pow.cpp's
// GetNextWorkRequired + CalculateNextWorkRequired for heights from the fork on (easynet: interval 288 there,
// enforce_BIP94 on, no 20-minute rule past the ASERT anchor).
const FORK = 4032;
const FORK_BITS = 0x1d00b395;
const POW_LIMIT_BITS = 0x1e00ffff;
const SPACING = 600;
const WINDOW = 288 * SPACING;
const rule: Retarget288Rule = { height: FORK, forkBits: FORK_BITS, powLimitBits: POW_LIMIT_BITS };
const powLimit = targetFromBits(POW_LIMIT_BITS);
const NORMAL_BITS = 0x1d00b446; // easynet's next bits on 2026-10-27, an ASERT value

type Header = { time: number, bits: number };

function nodeNextBits(chain: Header[], height: number, fork = FORK): number {
  const pindexLast = height - 1;
  const interval = height >= fork ? 288 : 2016;
  if ((pindexLast + 1) % interval !== 0) {
    return chain[pindexLast].bits; // past the ASERT anchor: no 20-minute rule
  }
  let nHeightFirst = pindexLast - (interval - 1);
  if (fork > 0 && pindexLast + 1 > fork) {
    nHeightFirst = Math.max(nHeightFirst - 1, fork);
  }
  const nFirstBlockTime = chain[nHeightFirst].time;
  const ecashDaa = pindexLast + 1 >= fork;
  const targetTimespan = ecashDaa ? interval * SPACING : 14 * 24 * 60 * 60;
  let nActualTimespan = chain[pindexLast].time - nFirstBlockTime;
  if (nActualTimespan < targetTimespan / 4) {
    nActualTimespan = targetTimespan / 4;
  }
  if (nActualTimespan > targetTimespan * 4) {
    nActualTimespan = targetTimespan * 4;
  }
  let bnNew = targetFromBits(chain[pindexLast - (interval - 1)].bits); // enforce_BIP94
  bnNew = ecashDaa ? bnNew * BigInt(6 * targetTimespan + nActualTimespan) / BigInt(7 * targetTimespan)
    : bnNew * BigInt(nActualTimespan) / BigInt(targetTimespan);
  if (pindexLast + 1 === fork) {
    bnNew = targetFromBits(FORK_BITS);
  }
  if (bnNew > powLimit) {
    bnNew = powLimit;
  }
  return bitsFromTarget(bnNew);
}

/** An on-schedule chain up to `length - 1`: ASERT's bits below the fork, the rule's from it. */
function makeChain(length: number, interval = (h: number) => SPACING): Header[] {
  const chain: Header[] = [];
  for (let h = 0; h < length; h++) {
    const time = h ? chain[h - 1].time + interval(h) : 1_790_000_000;
    chain.push({ time, bits: h < FORK ? NORMAL_BITS : 0 });
    if (h >= FORK) {
      chain[h].bits = nodeNextBits(chain, h);
    }
  }
  return chain;
}
const lookup = (chain: Header[]): HeaderAt => (h) => chain[h];
const ratio = (bits: number, base: number) => Number(targetFromBits(bits) * 1_000_000n / targetFromBits(base)) / 1_000_000;

describe('easynet 288-block rule', () => {
  test('the fork block carries the fork bits, on time or hours late, whatever the last ASERT window took', () => {
    const chain = makeChain(FORK);
    expect(retarget288Bits(rule, FORK, lookup(chain))).toEqual(FORK_BITS);
    chain[FORK - 1].time += 3 * 60 * 60;
    expect(retarget288Bits(rule, FORK, lookup(chain))).toEqual(FORK_BITS);
    chain[FORK - 288].time -= 10 * WINDOW;
    expect(retarget288Bits(rule, FORK, lookup(chain))).toEqual(FORK_BITS);
  });

  test('between retargets the parent\'s bits hold, however late the block (no 20-minute rule)', () => {
    const chain = makeChain(FORK + 288);
    for (const h of [FORK + 1, FORK + 2, FORK + 287]) {
      chain[h - 1].time += 2 * 60 * 60;
      expect(retarget288Bits(rule, h, lookup(chain))).toEqual(FORK_BITS);
      expect(retarget288Bits(rule, h, lookup(chain))).not.toEqual(POW_LIMIT_BITS);
    }
  });

  test('the first retarget measures from the fork block itself (287 intervals); both clamps', () => {
    const chain = makeChain(FORK + 288);
    const r1 = FORK + 288;
    expect(retargetWindowStart(rule, r1)).toEqual(FORK);
    expect(retarget288Bits(rule, r1, lookup(chain))).toEqual(dampedBits(FORK_BITS, 287 * SPACING, POW_LIMIT_BITS));
    // a window four times too slow or more: the target rises by 10/7 (difficulty -30%)
    chain[FORK].time -= 10 * WINDOW;
    const slow = retarget288Bits(rule, r1, lookup(chain)) as number;
    expect(slow).toEqual(dampedBits(FORK_BITS, 4 * WINDOW, POW_LIMIT_BITS));
    expect(ratio(slow, FORK_BITS)).toBeGreaterThan(1.42);
    expect(ratio(slow, FORK_BITS)).toBeLessThan(1.43);
    // four times too fast or more: the target falls to 6.25/7 (difficulty +12%)
    chain[FORK].time = chain[r1 - 1].time - 1;
    const fast = retarget288Bits(rule, r1, lookup(chain)) as number;
    expect(fast).toEqual(dampedBits(FORK_BITS, WINDOW / 4, POW_LIMIT_BITS));
    expect(ratio(fast, FORK_BITS)).toBeGreaterThan(0.892);
    expect(ratio(fast, FORK_BITS)).toBeLessThan(0.893);
  });

  test('later retargets start at the previous window\'s last block: 288 intervals on time leave the target', () => {
    const chain = makeChain(FORK + 2 * 288);
    const r1 = FORK + 288;
    const r2 = FORK + 2 * 288;
    expect(retargetWindowStart(rule, r2)).toEqual(r1 - 1);
    // the on-schedule chain retargeted slightly harder at r1 (287 intervals against 288 x 600 s)
    const atR1 = chain[r1].bits;
    expect(retarget288Bits(rule, r2, lookup(chain))).toEqual(dampedBits(atR1, WINDOW, POW_LIMIT_BITS));
    expect(retarget288Bits(rule, r2, lookup(chain))).toEqual(atR1);
    // twice as slow: the target rises by 8/7
    for (let h = r1; h < r2; h++) {
      chain[h].time = chain[r1 - 1].time + (h - (r1 - 1)) * 2 * SPACING;
    }
    expect(retarget288Bits(rule, r2, lookup(chain))).toEqual(dampedBits(atR1, 2 * WINDOW, POW_LIMIT_BITS));
    expect(ratio(retarget288Bits(rule, r2, lookup(chain)) as number, atR1)).toBeCloseTo(8 / 7, 3);
  });

  test('a chain of uneven windows: every block from the fork gets the node\'s bits', () => {
    // per window: 10-minute, 20-minute, 3-minute, 2-hour, 20-second blocks, then jitter with timestamps that go back
    const paces = [600, 1200, 180, 7200, 20];
    const chain = makeChain(FORK + 7 * 288 + 1, (h) => {
      const w = Math.floor((h - FORK) / 288);
      if (h < FORK || w < 0) {
        return SPACING;
      }
      return w < paces.length ? paces[w] : [900, -300, 1500, 60, 2400][h % 5];
    });
    let changes = 0;
    for (let h = FORK; h < chain.length; h++) {
      expect([h, retarget288Bits(rule, h, lookup(chain))]).toEqual([h, chain[h].bits]);
      if (chain[h].bits !== chain[h - 1].bits) {
        changes++;
        expect(h % 288).toEqual(0); // only at retargets
      }
    }
    expect(changes).toBeGreaterThanOrEqual(7);
    // never more than +12% / -30% a step
    for (let h = FORK + 288; h < chain.length; h += 288) {
      const step = difficultyFromBits(chain[h].bits) / difficultyFromBits(chain[h - 1].bits);
      expect(step).toBeLessThan(1.1201);
      expect(step).toBeGreaterThan(0.6999);
    }
    // a missing block it reads: no answer rather than a wrong one
    expect(retarget288Bits(rule, FORK + 288, (h) => h === FORK ? undefined : chain[h])).toBeNull();
  });

  test('a retarget never goes past the proof-of-work limit', () => {
    const easy = bitsFromTarget(powLimit * 9n / 10n);
    expect(dampedBits(easy, 4 * WINDOW, POW_LIMIT_BITS)).toEqual(POW_LIMIT_BITS);
  });
});

describe('easynet 288-block rule: the figures for the tip', () => {
  const recent = (chain: Header[], tip: number) => chain.slice(tip - 7, tip + 1).map((b, i) => ({ height: tip - 7 + i, timestamp: b.time }));
  const info = (chain: Header[], tip: number) =>
    calcRetarget288(rule, { height: tip, timestamp: chain[tip].time, bits: chain[tip].bits }, lookup(chain), recent(chain, tip));

  test('before the fork block: nothing; with the fork block next: its fixed difficulty', () => {
    const chain = makeChain(FORK);
    expect(info(chain, FORK - 2)).toBeNull();
    const r = info(chain, FORK - 1);
    expect(r?.nextBits).toEqual(FORK_BITS);
    expect(r?.retargetHeight).toEqual(FORK);
    expect(r?.remainingBlocks).toEqual(1);
    expect(r?.windowStart).toBeNull();
    expect(r?.projectedChange).toBeCloseTo((difficultyFromBits(FORK_BITS) / difficultyFromBits(NORMAL_BITS) - 1) * 100, 10);
    expect(r?.nextChange).toEqual(r?.projectedChange);
  });

  test('in the first window: the fork block\'s change, and the retarget at the window\'s pace', () => {
    const chain = makeChain(FORK + 101, (h) => h > FORK ? 1200 : SPACING);
    const r = info(chain, FORK + 100);
    expect(r?.nextBits).toEqual(FORK_BITS);
    expect(r?.nextChange).toEqual(0);
    expect(r?.retargetHeight).toEqual(FORK + 288);
    expect(r?.remainingBlocks).toEqual(188);
    expect(r?.windowStart).toEqual(FORK);
    expect(r?.windowIntervals).toEqual(287);
    expect(r?.minedIntervals).toEqual(100);
    expect(r?.elapsed).toEqual(100 * 1200);
    const projected = dampedBits(FORK_BITS, 287 * 1200, POW_LIMIT_BITS);
    expect(r?.projectedChange).toBeCloseTo((difficultyFromBits(projected) / difficultyFromBits(FORK_BITS) - 1) * 100, 10);
    expect(r?.projectedChange).toBeLessThan(-12);  // 20-minute blocks: 7T / (6T + 1.99T) - 1, about -12.4%
    expect(r?.projectedChange).toBeGreaterThan(-13);
    expect(r?.previousRetargetHeight).toEqual(FORK);
    expect(r?.previousChange).toBeCloseTo((difficultyFromBits(FORK_BITS) / difficultyFromBits(NORMAL_BITS) - 1) * 100, 10);
    expect(r?.timeAvg).toEqual(1200 * 1000);
    expect(r?.timeAvgBlocks).toEqual(100);
    expect(r?.estimatedRetargetTime).toEqual((chain[FORK + 100].time + 188 * 1200) * 1000);
  });

  test('with the retarget block next the projection is exact; just after it a new window starts', () => {
    const chain = makeChain(FORK + 290, (h) => h > FORK ? 900 : SPACING);
    const last = info(chain, FORK + 287);
    expect(last?.nextBits).toEqual(chain[FORK + 288].bits);
    expect(last?.remainingBlocks).toEqual(1);
    expect(last?.projectedChange).toEqual(last?.nextChange);
    expect(last?.nextChange).toBeLessThan(0);
    const after = info(chain, FORK + 288);
    expect(after?.retargetHeight).toEqual(FORK + 576);
    expect(after?.windowStart).toEqual(FORK + 287);
    expect(after?.windowIntervals).toEqual(288);
    expect(after?.minedIntervals).toEqual(1);
    expect(after?.previousRetargetHeight).toEqual(FORK + 288);
    expect(after?.previousChange).toBeCloseTo(last?.nextChange as number, 10);
    // a young window: the average block time comes from the recent run instead
    expect(after?.timeAvgBlocks).toEqual(7);
  });

  test('a block it needs not loaded yet: nothing rather than a guess', () => {
    const chain = makeChain(FORK + 288);
    expect(calcRetarget288(rule, { height: FORK + 287, timestamp: chain[FORK + 287].time, bits: chain[FORK + 287].bits },
      (h) => h === FORK + 287 ? chain[h] : undefined, [])).toBeNull();
    expect(RETARGET_TIMESPAN).toEqual(172800);
  });
});

// easynet-4 (D-2026-10-29-5): no ASERT, genesis at 0.28 kept by blocks 1-287, the fork block at 288, the rule after it.
describe('easynet-4: the 288-block rule from block 288, no ASERT', () => {
  const FORK4 = 288;
  const GENESIS_BITS = 0x1d03943d;
  const rule4: Retarget288Rule = { height: FORK4, forkBits: FORK_BITS, powLimitBits: POW_LIMIT_BITS };
  // two-minute blocks to the fork, then uneven windows (slow, fast, on time)
  const pace = (h: number) => h < FORK4 ? 120 : h < 576 ? 1500 : h < 864 ? 240 : h % 7 === 0 ? 2400 : 450;
  const chain: Header[] = [{ time: 1_793_250_719, bits: GENESIS_BITS }];
  for (let h = 1; h < 1500; h++) {
    chain.push({ time: chain[h - 1].time + pace(h), bits: 0 });
    chain[h].bits = nodeNextBits(chain, h, FORK4);
  }

  test('every block\'s bits equal the node\'s: genesis\'s to 287, the fork bits at 288, retargets at 576, 864, ...', () => {
    for (let h = 1; h < chain.length; h++) {
      expect(retarget288Bits(rule4, h, lookup(chain))).toEqual(chain[h].bits);
    }
    expect(chain[287].bits).toEqual(GENESIS_BITS);
    expect(chain[288].bits).toEqual(FORK_BITS);
    expect(chain[576].bits).not.toEqual(FORK_BITS);
    expect(chain[864].bits).not.toEqual(chain[576].bits);
  });

  test('from genesis the next retarget is the fork block, at a fixed difficulty', () => {
    const at = (tipHeight: number) => calcRetarget288(rule4,
      { height: tipHeight, timestamp: chain[tipHeight].time, bits: chain[tipHeight].bits }, lookup(chain),
      chain.slice(Math.max(0, tipHeight - 9), tipHeight + 1).map((c, i) => ({ height: Math.max(0, tipHeight - 9) + i, timestamp: c.time })),
      true);
    const g = at(0);
    expect(g).not.toBeNull();
    expect(g?.nextBits).toEqual(GENESIS_BITS);
    expect(g?.nextChange).toEqual(0);
    expect(g?.retargetHeight).toEqual(288);
    expect(g?.remainingBlocks).toEqual(288);
    expect(g?.windowStart).toBeNull();
    expect(g?.previousRetargetHeight).toBeNull();
    // the fork block's difficulty is fixed, so its change is known from genesis on
    expect(g?.forkDifficulty).toEqual(difficultyFromBits(FORK_BITS));
    expect(g?.projectedChange).toBeCloseTo((difficultyFromBits(FORK_BITS) / difficultyFromBits(GENESIS_BITS) - 1) * 100, 9);
    const last = at(287);
    expect(last?.nextBits).toEqual(FORK_BITS);
    expect(last?.windowStart).toBeNull();
    expect(last?.projectedChange).toBeCloseTo((difficultyFromBits(FORK_BITS) / difficultyFromBits(GENESIS_BITS) - 1) * 100, 9);
    const after = at(300);
    expect(after?.retargetHeight).toEqual(576);
    expect(after?.windowStart).toEqual(288);
    expect(after?.windowIntervals).toEqual(287);
    expect(after?.minedIntervals).toEqual(12);
    expect(after?.previousRetargetHeight).toEqual(288);
    expect(at(575)?.nextBits).toEqual(chain[576].bits);
  });
});
