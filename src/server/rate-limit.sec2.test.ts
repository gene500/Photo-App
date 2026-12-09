import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { clientIp, ipKey } from "./rate-limit";

/**
 * SEC2 round 2 (T27-2): the per-address limiter key cannot be bypassed by writing the same client address another way.
 * Every textual form of one IPv6 /64 (full, zero-padded, upper case, compressed, dotted tail, bracketed with a port, with
 * a zone id, with whitespace) gives one key; every form of one IPv4 address (leading zeros, a port, IPv4-mapped in dotted
 * or hex form, NAT64) gives one key; two different /64s or two different IPv4 addresses never share one.
 */
const CONFIG = { numRuns: 2000, seed: 20261207 };

const group = fc.integer({ min: 0, max: 0xffff });
const v6 = fc.array(group, { minLength: 8, maxLength: 8 });
const v4 = fc.array(fc.integer({ min: 0, max: 255 }), { minLength: 4, maxLength: 4 });

const hex = (n: number) => n.toString(16);
function compress(groups: string[]): string {
  // Longest run of zero groups (length >= 1), replaced by "::".
  let best = -1, bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (/^0+$/.test(groups[i]!)) {
      let j = i;
      while (j < 8 && /^0+$/.test(groups[j]!)) j++;
      if (j - i > bestLen) { best = i; bestLen = j - i; }
      i = j;
    } else i++;
  }
  if (best < 0) return groups.join(":");
  return `${groups.slice(0, best).join(":")}::${groups.slice(best + bestLen).join(":")}`;
}

function v6Forms(g: number[], pick: { upper: boolean; pad: boolean; compress: boolean; dotted: boolean; wrap: number }): string {
  let parts = g.map((n) => (pick.pad ? n.toString(16).padStart(4, "0") : hex(n)));
  if (pick.upper) parts = parts.map((p) => p.toUpperCase());
  let text: string;
  if (pick.dotted) {
    const tail = `${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`;
    const head = parts.slice(0, 6);
    // Compress inside the first six groups only ("x" placeholders are never zero), then put the dotted tail in their place.
    text = pick.compress ? `${compress([...head, "x", "x"]).slice(0, -3)}${tail}` : `${head.join(":")}:${tail}`;
  } else text = pick.compress ? compress(parts) : parts.join(":");
  switch (pick.wrap) {
    case 1: return `[${text}]`;
    case 2: return `[${text}]:443`;
    case 3: return `${text}%eth0`;
    case 4: return `  ${text}\t`;
    default: return text;
  }
}
const picks = fc.record({ upper: fc.boolean(), pad: fc.boolean(), compress: fc.boolean(), dotted: fc.boolean(), wrap: fc.integer({ min: 0, max: 4 }) });

describe("SEC2 address key properties", () => {
  it("every textual form of one IPv6 address gives the same key, the key of its /64", () => {
    fc.assert(fc.property(v6, picks, picks, (g, a, b) => {
      // Skip the IPv4-mapped and NAT64 ranges here (they key on the IPv4 address; tested below).
      fc.pre(!(g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) && !(g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)));
      const ka = ipKey(v6Forms(g, a));
      const kb = ipKey(v6Forms(g, b));
      expect(ka).toBe(kb);
      expect(ka).toBe(`${g.slice(0, 4).map(hex).join(":")}::/64`);
    }), CONFIG);
  });

  it("two addresses in different /64s never share a key; two in the same /64 always do", () => {
    fc.assert(fc.property(v6, v6, picks, (g, h, p) => {
      const same = g.slice(0, 4).every((x, i) => x === h[i]);
      const mapped = (x: number[]) => (x.slice(0, 5).every((y) => y === 0) && x[5] === 0xffff) || (x[0] === 0x64 && x[1] === 0xff9b && x.slice(2, 6).every((y) => y === 0));
      fc.pre(!mapped(g) && !mapped(h));
      expect(ipKey(v6Forms(g, p)) === ipKey(v6Forms(h, p))).toBe(same);
    }), CONFIG);
  });

  it("every textual form of one IPv4 address gives the same key", () => {
    fc.assert(fc.property(v4, fc.integer({ min: 0, max: 9 }), (o, form) => {
      const plain = o.join(".");
      const hexTail = `${hex((o[0]! << 8) | o[1]!)}:${hex((o[2]! << 8) | o[3]!)}`;
      const forms = [
        plain,
        o.map((n) => String(n).padStart(3, "0")).join("."),
        `${plain}:8080`,
        `::ffff:${plain}`,
        `::FFFF:${plain}`,
        `::ffff:${hexTail}`,
        `0:0:0:0:0:ffff:${plain}`,
        `64:ff9b::${plain}`,
        `[::ffff:${plain}]:443`,
        ` ${plain} `,
      ];
      expect(ipKey(forms[form]!)).toBe(plain);
    }), CONFIG);
  });

  it("different IPv4 addresses never share a key", () => {
    fc.assert(fc.property(v4, v4, (a, b) => {
      fc.pre(a.join(".") !== b.join("."));
      expect(ipKey(a.join("."))).not.toBe(ipKey(b.join(".")));
    }), CONFIG);
  });

  it("clientIp with a trusted proxy keys on the right-most entry: anything the client prepends changes nothing", () => {
    fc.assert(fc.property(v4, fc.array(fc.string({ maxLength: 20 }).filter((s) => !s.includes(",")), { maxLength: 5 }), (o, junk) => {
      const real = o.join(".");
      const h = new Headers({ "x-forwarded-for": [...junk, real].join(", ") });
      expect(clientIp(h)).toBe(real);
    }), CONFIG);
  });
});
