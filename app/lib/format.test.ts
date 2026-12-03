import { describe, expect, it } from "vitest";
import {
  clock,
  dayTime,
  dt,
  nearTime,
  pct,
  shortAddr,
  shortDay,
  usd,
  usd2,
  usd3,
  usdGap,
  usdK,
  usdShort,
  usdShortUp,
  zoneName,
} from "./format";
import { parseUsd, toBaseUnits, tokenQty, transferCalldata } from "./donate";
import { avatarSrc, pfpDefaultIndex, presetUri } from "./avatar";

describe("format", () => {
  it("usd matches the jinja filter", () => {
    expect(usd(0)).toBe("$0");
    expect(usd(49.5)).toBe("$49.50");
    expect(usd(1000)).toBe("$1,000");
    expect(usd(236438.4)).toBe("$236,438");
    expect(usd(-5)).toBe("$0");
    expect(usd("junk")).toBe("$0");
  });
  it("shortAddr / dt / pct", () => {
    expect(shortAddr("0x839395e20bbB182fa440d08F850E6c7A8f6F0780")).toBe("0x8393…0780");
    expect(shortAddr("")).toBe("");
    expect(dt(1788953372)).toMatch(/^Sep [89], 2026$/);
    expect(pct(150938, 236438)).toBe(63.8);
    expect(pct(500, 100)).toBe(100);
    expect(pct(1, 0)).toBe(0);
  });
});

describe("usdK", () => {
  it("keeps up to three significant digits in thousands without trailing zeros", () => {
    expect(usdK(62_000)).toBe("$62k");
    expect(usdK(1_000)).toBe("$1k");
    expect(usdK(1_234)).toBe("$1.23k");
    expect(usdK(12_340)).toBe("$12.3k");
    expect(usdK(123_456)).toBe("$123k");
    expect(usdK(1_234_567)).toBe("$1230k");
    expect(usdK(8)).toBe("$0.008k");
    expect(usdK(0)).toBe("$0k");
  });
});

describe("donate math", () => {
  it("toBaseUnits", () => {
    expect(toBaseUnits("250", 6)).toBe(250_000_000n);
    expect(toBaseUnits("0.5", 18)).toBe(500_000_000_000_000_000n);
    expect(toBaseUnits("1.1234567", 6)).toBeNull();
    expect(toBaseUnits("0", 6)).toBeNull();
    expect(toBaseUnits("abc", 6)).toBeNull();
  });
  it("tokenQty / parseUsd", () => {
    expect(tokenQty(100, 1, 6)).toBe("100");
    expect(tokenQty(100, 2500, 18)).toBe("0.04");
    expect(tokenQty(50, 1.143, 6)).toBe("43.744532");
    expect(parseUsd("49.50")).toBe(49.5);
    expect(Number.isNaN(parseUsd("$5"))).toBe(true);
  });
  it("transferCalldata matches the API test vector", () => {
    const to = "0x839395e20bbB182fa440d08F850E6c7A8f6F0780";
    const expected = "0xa9059cbb" + "000000000000000000000000" + to.slice(2).toLowerCase() +
      (250_000_000).toString(16).padStart(64, "0");
    expect(transferCalldata(to, 250_000_000n)).toBe(expected);
    expect(transferCalldata(to, 250_000_000n)).toHaveLength(2 + 8 + 64 + 64);
  });
});

describe("avatars", () => {
  it("default index is deterministic and presets render", () => {
    const a = "0x839395e20bbB182fa440d08F850E6c7A8f6F0780";
    expect(pfpDefaultIndex(a)).toBe(pfpDefaultIndex(a.toLowerCase()));
    expect(pfpDefaultIndex(a)).toBeLessThan(10);
    expect(avatarSrc(a, "preset:3")).toBe(presetUri(3));
    expect(avatarSrc(a, "ipfs:x", "https://gw/ipfs/x")).toBe("https://gw/ipfs/x");
    expect(decodeURIComponent(presetUri(0))).toContain("<svg");
  });
});

describe("usdShort (list rows on phones)", () => {
  it("under a thousand: whole dollars", () => {
    expect(usdShort(0)).toBe("$0");
    expect(usdShort(9.97)).toBe("$10");
    expect(usdShort(274.04)).toBe("$274");
  });
  it("thousands as k: one decimal under 10k, none above", () => {
    expect(usdShort(1_108)).toBe("$1.1k");
    expect(usdShort(2_000)).toBe("$2k");
    expect(usdShort(37_500)).toBe("$38k");
    expect(usdShort(100_050)).toBe("$100k");
    expect(usdShort(999_400)).toBe("$999k");
  });
  it("millions as M, one decimal", () => {
    expect(usdShort(999_600)).toBe("$1M");
    expect(usdShort(1_250_000)).toBe("$1.3M");
    expect(usdShort(-5)).toBe("$0");
  });
});

describe("dates near now", () => {
  const at = Date.UTC(2026, 10, 1, 9, 5) / 1000;
  it('read as "Nov 1, 09:05": no weekday, no year, no time zone, 24-hour clock', () => {
    expect(dayTime(at, true)).toBe("Nov 1, 09:05");
    expect(shortDay(at, true)).toBe("Nov 1");
    expect(clock(Date.UTC(2026, 10, 1, 23, 0) / 1000, true)).toBe("23:00");
    expect(dayTime(at)).toMatch(/^[A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}$/);
  });
});

describe("the reader's time zone", () => {
  const winter = Date.UTC(2026, 11, 3, 16, 0) / 1000;
  const summer = Date.UTC(2026, 6, 3, 16, 0) / 1000;
  it("US zones by their generic name: ET, CT, MT, PT", () => {
    expect(zoneName(winter, "America/New_York")).toBe("ET");
    expect(zoneName(summer, "America/New_York")).toBe("ET");
    expect(zoneName(winter, "America/Chicago")).toBe("CT");
    expect(zoneName(winter, "America/Los_Angeles")).toBe("PT");
  });
  it("Europe's with summer time: CET/CEST, GMT/BST, WET/WEST, EET/EEST", () => {
    expect(zoneName(winter, "Europe/Madrid")).toBe("CET");
    expect(zoneName(summer, "Europe/Madrid")).toBe("CEST");
    expect(zoneName(winter, "Europe/London")).toBe("GMT");
    expect(zoneName(summer, "Europe/London")).toBe("BST");
    expect(zoneName(summer, "Europe/Lisbon")).toBe("WEST");
    expect(zoneName(winter, "Europe/Athens")).toBe("EET");
  });
  it("elsewhere, or where a name means two places, the offset", () => {
    expect(zoneName(winter, "Asia/Tokyo")).toBe("UTC+9");
    expect(zoneName(winter, "Asia/Kolkata")).toBe("UTC+5:30");
    expect(zoneName(winter, "America/Sao_Paulo")).toBe("UTC-3");
    expect(zoneName(winter, "America/Mexico_City")).toBe("UTC-6"); // not "CST"
    expect(zoneName(winter, "Asia/Dubai")).toBe("UTC+4"); // not "GST"
    expect(zoneName(winter, "UTC")).toBe("UTC");
  });
});

describe("a time near now", () => {
  const now = Date.UTC(2026, 11, 3, 12, 0) / 1000;
  const tail = / at \d{2}:\d{2} (UTC|[A-Z]{2,4})[+-]?[\d:]*$/;
  it("today, tomorrow and yesterday by name, lower case", () => {
    expect(nearTime(now, now)).toMatch(new RegExp("^today" + tail.source));
    expect(nearTime(now + 86_400, now)).toMatch(new RegExp("^tomorrow" + tail.source));
    expect(nearTime(now - 86_400, now)).toMatch(new RegExp("^yesterday" + tail.source));
  });
  it("further off, the date", () => {
    expect(nearTime(now + 3 * 86_400, now)).toMatch(/^[A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2} \S+$/);
  });
  it("with seconds, for a short window", () => {
    expect(nearTime(now + 52, now, true)).toMatch(/^today at \d{2}:\d{2}:52 /);
  });
});

describe("usdShortUp (a missing amount, never read as less)", () => {
  it("rounds up at every size", () => {
    expect(usdShortUp(41_200)).toBe("$42k");
    expect(usdShortUp(950.2)).toBe("$951");
    expect(usdShortUp(1_234_500)).toBe("$1.3M");
    expect(usdShortUp(1_200_000)).toBe("$1.2M");
  });
});

describe("usd2", () => {
  it("says money to two digits, always in thousands or millions", () => {
    expect(usd2(290, true)).toBe("$0.3k");
    expect(usd2(1_523, true)).toBe("$1.6k");
    expect(usd2(9_000, true)).toBe("$9k");
    expect(usd2(11_210, true)).toBe("$12k");
    expect(usd2(123_456, true)).toBe("$130k");
    expect(usd2(1_234_567, true)).toBe("$1.3M");
  });

  it("rounds a missing amount up and a lead down, whole amounts as they are", () => {
    expect(usd2(9_950, true)).toBe("$10k");
    expect(usd2(4_000, false)).toBe("$4k");
    expect(usd2(12_345, false)).toBe("$12k");
    expect(usd2(736_999, false)).toBe("$730k");
    expect(usd2(0, true)).toBe("$0k");
  });
});

describe("usd3", () => {
  it("says money to three digits, always in thousands or millions", () => {
    expect(usd3(290, true)).toBe("$0.3k");
    expect(usd3(1_523, true)).toBe("$1.53k");
    expect(usd3(11_210, true)).toBe("$11.3k");
    expect(usd3(1_234_567, true)).toBe("$1.24M");
  });

  it("rounds to the $1k between $100k and $1M, up or down", () => {
    expect(usd3(141_460, true)).toBe("$142k");
    expect(usd3(999_001, true)).toBe("$1M");
    expect(usd3(141_460, false)).toBe("$141k");
    expect(usd3(0, true)).toBe("$0k");
  });
});

describe("usdGap", () => {
  it("rounds a gap up: two digits under $100k, three from there (#151)", () => {
    expect(usdGap(7_210)).toBe("$7.3k");
    expect(usdGap(11_210)).toBe("$12k");
    expect(usdGap(99_400)).toBe("$100k");
    expect(usdGap(141_460)).toBe("$142k");
    expect(usdGap(150_000)).toBe("$150k");
    expect(usdGap(1_234_567)).toBe("$1.24M");
  });
});
