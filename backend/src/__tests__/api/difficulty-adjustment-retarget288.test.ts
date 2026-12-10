import {
  asertBits, bitsFromTarget, calcAsert, calcRetarget288, dampedBits, difficultyFromBits, difficultyRuleAt, retarget288Bits,
  retarget288FromGenesis, retargetWindowStart, targetFromBits, AsertAnchor, HeaderAt, Retarget288Rule, RETARGET_TIMESPAN,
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

// easynet-4.2 (D-2026-12-10-2): eCash's ASERT (PR #6) replaces the 288-block rule at the node's ecx_asert_height
// (6,624 planned). `pr6Bits` is a line-by-line copy of PR #6's CalculateASERTTarget (ecash/easynet-asert 8d3b24027d,
// src/pow.cpp): the mantissa product, the 256-half-life bounds and the clamp to the FULL powLimit (easynet's
// 2^232 - 1, not its compact form), so it checks asertBits independently.
const EASYNET_POW_LIMIT = (1n << 232n) - 1n;
function pr6Bits(anchorBits: number, timeDiff: number, heightDiff: number): number {
  const anchorTarget = targetFromBits(anchorBits);
  const halfLife = 2n * 24n * 60n * 60n;
  const radix = 1n << 16n;
  const expected = 600n * (BigInt(heightDiff) + 1n);
  const td = BigInt(timeDiff);
  if (td >= expected + 256n * halfLife) {
    return bitsFromTarget(EASYNET_POW_LIMIT);
  }
  if (td <= expected - 256n * halfLife) {
    return bitsFromTarget(1n);
  }
  const exponent = (td - expected) * radix / halfLife; // BigInt division truncates toward zero, as C++
  const frac = BigInt.asUintN(16, exponent);
  const factor = radix + ((195766423245049n * frac + 971821376n * frac * frac + 5127n * frac * frac * frac + (1n << 47n)) >> 48n);
  const anchorShift = Math.max(0, anchorTarget.toString(2).length - 23);
  const mantissa = anchorTarget >> BigInt(anchorShift);
  let target = mantissa * factor;
  const shift = Number(exponent >> 16n) + anchorShift - 16;
  if (shift < 0) {
    target >>= BigInt(-shift);
  } else {
    if (shift >= 256 || target > (EASYNET_POW_LIMIT >> BigInt(shift))) {
      return bitsFromTarget(EASYNET_POW_LIMIT);
    }
    target <<= BigInt(shift);
  }
  return bitsFromTarget(target < 1n ? 1n : target > EASYNET_POW_LIMIT ? EASYNET_POW_LIMIT : target);
}

describe('easynet-4.2: the 288-block rule from block 288, then eCash\'s ASERT', () => {
  const FORK4 = 288;
  const GENESIS_BITS = 0x1d03943d;
  const rule4: Retarget288Rule = { height: FORK4, forkBits: FORK_BITS, powLimitBits: POW_LIMIT_BITS };
  // ASERT_H is the node's ecx_asert_height; easynet's real one is 6,624 = 23 x 288: here 1,152 = 4 x 288 (the rule
  // would also retarget there) and 1,000 (inside a window)
  const build = (asertHeight: number, length: number, pace: (h: number) => number): Header[] => {
    const chain: Header[] = [{ time: 1_793_250_719, bits: GENESIS_BITS }];
    for (let h = 1; h < length; h++) {
      chain.push({ time: chain[h - 1].time + pace(h), bits: 0 });
      chain[h].bits = h < asertHeight ? nodeNextBits(chain, h, FORK4)
        : pr6Bits(chain[asertHeight - 1].bits, chain[h - 1].time - chain[asertHeight - 2].time, (h - 1) - (asertHeight - 1));
    }
    return chain;
  };
  // the rule's windows uneven; under ASERT fast blocks, slow ones, a 40-day stall (to the proof-of-work limit), then on time
  const pace = (h: number) => h < 288 ? 120 : h < 576 ? 1500 : h < 864 ? 240 : h < 1152 ? (h % 7 === 0 ? 2400 : 450)
    : h < 1300 ? 30 : h < 1400 ? 3000 : h === 1400 ? 40 * 86400 : 600;
  const anchorOf = (chain: Header[], asertHeight: number): AsertAnchor => ({
    height: asertHeight - 1, hash: '', bits: chain[asertHeight - 1].bits, parentTime: chain[asertHeight - 2].time,
    powLimitBits: POW_LIMIT_BITS,
  });
  const recentTo = (chain: Header[], tip: number) =>
    chain.slice(Math.max(0, tip - 9), tip + 1).map((c, i) => ({ height: Math.max(0, tip - 9) + i, timestamp: c.time }));
  const tipOf = (chain: Header[], tip: number) => ({ height: tip, timestamp: chain[tip].time, bits: chain[tip].bits });

  test('which rule sets each block, in both orders', () => {
    // easynet-4.2: the rule from genesis up to the anchor, ASERT above it
    expect([1, 287, 288, 6336, 6623].map((h) => difficultyRuleAt(h, 6623, 288))).toEqual(['r288', 'r288', 'r288', 'r288', 'r288']);
    expect([6624, 6625, 100000].map((h) => difficultyRuleAt(h, 6623, 288))).toEqual(['asert', 'asert', 'asert']);
    expect(retarget288FromGenesis(6623, 288)).toBe(true);
    // easynet-4: the rule from genesis, no ASERT
    expect([1, 288, 6624].map((h) => difficultyRuleAt(h, 0, 288))).toEqual(['r288', 'r288', 'r288']);
    expect(retarget288FromGenesis(0, 288)).toBe(true);
    // easynet-3.2: the 2016-block rule to the anchor, ASERT, then the rule from 4032
    expect([2016, 2017, 4031, 4032].map((h) => difficultyRuleAt(h, 2016, 4032))).toEqual(['pre', 'asert', 'asert', 'r288']);
    expect(retarget288FromGenesis(2016, 4032)).toBe(false);
    // ASERT alone, and neither
    expect([2016, 2017].map((h) => difficultyRuleAt(h, 2016, 0))).toEqual(['pre', 'asert']);
    expect(difficultyRuleAt(5, 0, 0)).toEqual('pre');
  });

  test('asertBits equals PR #6\'s own arithmetic, easynet\'s full powLimit included', () => {
    const anchorBits = [0x1d00b395, 0x1d03943d, 0x1e00ffff, 0x1c0fffff, 0x1b04b2f0];
    const offsets = [-60 * 86400, -3 * 86400, -172800, -86401, -600, -1, 0, 1, 599, 600, 86400, 172800, 9 * 86400, 60 * 86400, 600 * 86400];
    for (const bits of anchorBits) {
      const anchor: AsertAnchor = { height: 6623, hash: '', bits, parentTime: 1_800_000_000, powLimitBits: POW_LIMIT_BITS };
      for (const heightDiff of [0, 1, 287, 5000]) {
        for (const off of offsets) {
          const timeDiff = 600 * (heightDiff + 1) + off;
          expect(asertBits(anchor, 6624 + heightDiff, anchor.parentTime + timeDiff, 172800)).toEqual(pr6Bits(bits, timeDiff, heightDiff));
        }
      }
    }
  });

  for (const ASERT_H of [1152, 1000]) {
    test(`ASERT from ${ASERT_H}: every block's bits come from the rule that sets it`, () => {
      const chain = build(ASERT_H, 1600, pace);
      const anchor = anchorOf(chain, ASERT_H);
      let limitHit = false;
      for (let h = 1; h < chain.length; h++) {
        const which = difficultyRuleAt(h, ASERT_H - 1, FORK4);
        expect(which).toEqual(h < ASERT_H ? 'r288' : 'asert');
        const bits = which === 'r288' ? retarget288Bits(rule4, h, lookup(chain)) : asertBits(anchor, h, chain[h - 1].time, 172800);
        expect(bits).toEqual(chain[h].bits);
        limitHit = limitHit || chain[h].bits === POW_LIMIT_BITS;
      }
      expect(limitHit).toBe(true); // the stall reached the clamp
      // the anchor's bits are the rule's: the rule's last retarget before it changed them
      expect(chain[864].bits).not.toEqual(chain[863].bits);
    });

    test(`ASERT from ${ASERT_H}: the figures for each tip switch from the rule to ASERT at the anchor`, () => {
      const chain = build(ASERT_H, 1600, pace);
      const anchor = anchorOf(chain, ASERT_H);
      const end = ASERT_H;
      // a window the rule finishes: its retarget as before
      const early = calcRetarget288(rule4, tipOf(chain, 800), lookup(chain), recentTo(chain, 800), true, end);
      expect(early?.retargetHeight).toEqual(864);
      expect(early?.endHeight).toEqual(0);
      expect(early?.projectedChange).not.toBeNull();
      // the window ASERT cuts short: no retarget, ASERT's first block instead
      const last = calcRetarget288(rule4, tipOf(chain, ASERT_H - 50), lookup(chain), recentTo(chain, ASERT_H - 50), true, end);
      expect(last?.retargetHeight).toEqual(ASERT_H);
      expect(last?.remainingBlocks).toEqual(50);
      expect(last?.endHeight).toEqual(ASERT_H);
      expect(last?.projectedChange).toBeNull();
      expect(last?.nextBits).toEqual(chain[ASERT_H - 49].bits);
      expect(last?.windowStart).toEqual(retargetWindowStart(rule4, Math.ceil((ASERT_H - 49) / 288) * 288));
      const beforeAnchor = calcRetarget288(rule4, tipOf(chain, ASERT_H - 2), lookup(chain), recentTo(chain, ASERT_H - 2), true, end);
      expect(beforeAnchor?.nextBits).toEqual(chain[ASERT_H - 1].bits);
      expect(beforeAnchor?.remainingBlocks).toEqual(2);
      // from the anchor on the rule has no figures; ASERT's next block is the node's
      expect(calcRetarget288(rule4, tipOf(chain, ASERT_H - 1), lookup(chain), recentTo(chain, ASERT_H - 1), true, end)).toBeNull();
      const atAnchor = calcAsert(anchor, 172800, recentTo(chain, ASERT_H - 1), 0);
      expect(atAnchor?.nextBits).toEqual(chain[ASERT_H].bits);
      expect(atAnchor?.tipDifficulty).toEqual(difficultyFromBits(chain[ASERT_H - 1].bits));
      expect(atAnchor?.endHeight).toEqual(0);
      for (let tip = ASERT_H; tip < chain.length - 1; tip++) {
        const a = calcAsert(anchor, 172800, recentTo(chain, tip), 0);
        expect(a?.nextBits).toEqual(chain[tip + 1].bits);
        expect(a?.tipDifficulty).toEqual(difficultyFromBits(chain[tip].bits));
      }
    });
  }
});
