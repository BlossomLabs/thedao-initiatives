import { expect, it } from "vitest";
import { parseThumbnail, parseVideos, videoLines, videoSources } from "./videos";

const V1 = "bafybeia4e22smdnjxaspzd2i6ef6p4dv5yx7eq6i6yz6b2fkibyloj3pee";
const V0 = "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWKPbdG";

it("reads one video per line, with or without the bullet's space", () => {
  expect(parseVideos(`- 1080p WEBM ${V1}\r\n-720p MP4 ${V0}\n\n`)).toEqual([
    { label: "1080p WEBM", cid: V1 },
    { label: "720p MP4", cid: V0 },
  ]);
  expect(parseVideos("")).toEqual([]);
});

it("reads an ipfs:// or a gateway link as its CID", () => {
  for (const ref of [V1, `ipfs://${V1}`, `https://gateway.pinata.cloud/ipfs/${V1}`]) {
    expect(parseVideos(`720p MP4 ${ref}`)).toEqual([{ label: "720p MP4", cid: V1 }]);
  }
});

it("what it writes it reads back", () => {
  const videos = [{ label: "1080p WEBM", cid: V1 }, { label: "720p MP4", cid: V0 }];
  expect(videoLines(videos)).toEqual([`- 1080p WEBM ${V1}`, `- 720p MP4 ${V0}`]);
  expect(parseVideos(videoLines(videos).join("\n"))).toEqual(videos);
});

it.each([
  ["no CID", "- 1080p WEBM"],
  ["no name", `- ${V1}`],
  ["a cut CID", `- 720p ${V0.slice(0, 30)}`],
  ["another site's link", "- 720p https://example.org/video.mp4"],
])("refuses %s", (_, line) => {
  expect(() => parseVideos(line)).toThrow(/each line is a name and an IPFS CID/);
});

it("refuses a long name, the same file twice, and too many", () => {
  expect(() => parseVideos(`${"x".repeat(41)} ${V1}`)).toThrow(/at most 40 characters/);
  expect(() => parseVideos(`a ${V1}\nb ${V1}`)).toThrow(/listed twice/);
  const many = [..."abcdefghi"].map((c) => `${c} ${V1.slice(0, -1)}${c}`).join("\n");
  expect(() => parseVideos(many)).toThrow(/at most 8/);
});

it("the thumbnail is a CID, or none", () => {
  for (const ref of [V1, ` ${V1} `, `ipfs://${V1}`, `https://gateway.pinata.cloud/ipfs/${V1}`]) {
    expect(parseThumbnail(ref)).toBe(V1);
  }
  expect(parseThumbnail(" ")).toBe("");
  for (const bad of ["cover.jpg", "https://example.org/cover.jpg", `a ${V1}`]) {
    expect(() => parseThumbnail(bad)).toThrow(/Video thumbnail: an IPFS CID/);
  }
});

it("a player's sources: the smallest for phones, then the largest first", () => {
  const url = (cid: string) => `https://ipfs.blossom.software/ipfs/${cid}`;
  const small = { label: "720p MP4", cid: V0 };
  const large = { label: "1080p WEBM", cid: V1 };
  const expected = [
    { src: url(V0), type: "video/mp4", phone: true },
    { src: url(V1), type: "video/webm" },
    { src: url(V0), type: "video/mp4" },
  ];
  expect(videoSources([large, small])).toEqual(expected);
  expect(videoSources([small, large])).toEqual(expected);
  // One file, or a name that says nothing: played as it is.
  expect(videoSources([{ label: "Trailer", cid: V1 }])).toEqual([{ src: url(V1) }]);
  expect(videoSources([])).toEqual([]);
  // One size in two formats: phones get the MP4.
  expect(videoSources([{ label: "WebM", cid: V1 }, { label: "MP4", cid: V0 }])[0])
    .toEqual({ src: url(V0), type: "video/mp4", phone: true });
});
