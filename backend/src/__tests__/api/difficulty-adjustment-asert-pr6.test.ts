import { asertBits, calcAsert, difficultyFromBits, AsertAnchor } from '../../api/difficulty-adjustment';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const fixture = require('./test-data/easynet-asert-pr6-regtest.json');

// easynet-4.2 (D-2026-12-10-2): eCash's ASERT (ecash-com/bitcoin PR #6, 796e0a9), which easynet ports from block 6,624.
// The blocks are from easynet's DEV rehearsal build (PR #6 + a test-only -regtestasertheight; ecash/easynet-asert-rehearsal,
// build/bin/bitcoind) on a private regtest chain with -regtestasertheight=110 (anchor 109), mined with setmocktime:
// 600 s blocks to the anchor, then 300 blocks 1 s apart (difficulty up), 40 at 600 s, 25 at 40,000 s (down to the
// proof-of-work limit, where the clamp holds it), 40 at 60 s and 30 at 600 s. Read with getblockheader:
// [height, time, bits, difficulty]. Every block from the ASERT height on must get the node's own bits.
const HEADERS = fixture.headers as [number, number, number, number][];
const ASERT_HEIGHT = fixture.ecx_asert_height as number;
const HALF_LIFE = 172800;
const REGTEST_POW_LIMIT_BITS = 0x207fffff;
const at = (h: number) => HEADERS[h];
const anchor: AsertAnchor = {
  height: ASERT_HEIGHT - 1, hash: '', bits: at(ASERT_HEIGHT - 1)[2], parentTime: at(ASERT_HEIGHT - 2)[1],
  powLimitBits: REGTEST_POW_LIMIT_BITS,
};
const sameDifficulty = (a: number | undefined, b: number): void => expect(Math.abs((a as number) / b - 1)).toBeLessThan(1e-14);

describe('easynet-4.2: eCash\'s ASERT (PR #6) against the node', () => {
  test('the fixture is the whole chain, and the series moves the difficulty both ways and hits the limit', () => {
    HEADERS.forEach((r, i) => expect(r[0]).toEqual(i));
    expect(ASERT_HEIGHT).toEqual(110);
    const bits = new Set(HEADERS.slice(ASERT_HEIGHT).map((r) => r[2]));
    expect(bits.size).toBeGreaterThan(200);
    expect(HEADERS.slice(ASERT_HEIGHT).some((r) => r[2] === REGTEST_POW_LIMIT_BITS)).toBe(true);
  });

  test('every block from the ASERT height on gets the node\'s bits', () => {
    let checked = 0;
    for (let h = ASERT_HEIGHT; h < HEADERS.length; h++) {
      expect(asertBits(anchor, h, at(h - 1)[1], HALF_LIFE)).toEqual(at(h)[2]);
      sameDifficulty(difficultyFromBits(at(h)[2]), at(h)[3]);
      checked++;
    }
    expect(checked).toEqual(HEADERS.length - ASERT_HEIGHT);
  });

  test('the first ASERT block keeps the anchor\'s bits when the anchor came on schedule', () => {
    expect(at(ASERT_HEIGHT - 1)[1] - at(ASERT_HEIGHT - 2)[1]).toEqual(600);
    expect(at(ASERT_HEIGHT)[2]).toEqual(anchor.bits);
  });

  test('the figures for each tip: the next block\'s bits are the node\'s, from the anchor itself on', () => {
    const recentTo = (tip: number) => HEADERS.slice(Math.max(0, tip - 9), tip + 1).map((r) => ({ height: r[0], timestamp: r[1] }));
    expect(calcAsert(anchor, HALF_LIFE, recentTo(ASERT_HEIGHT - 2))).toBeNull();
    for (let tip = ASERT_HEIGHT - 1; tip < HEADERS.length - 1; tip++) {
      const a = calcAsert(anchor, HALF_LIFE, recentTo(tip));
      expect(a?.nextBits).toEqual(at(tip + 1)[2]);
      sameDifficulty(a?.nextDifficulty, at(tip + 1)[3]);
      sameDifficulty(a?.tipDifficulty, at(tip)[3]);
      expect(a?.endHeight).toEqual(0);
    }
    const first = calcAsert(anchor, HALF_LIFE, recentTo(ASERT_HEIGHT - 1));
    expect(first?.scheduleOffset).toEqual(0); // the anchor came 600 s after its parent
    expect(first?.nextChange).toEqual(0);
  });
});
