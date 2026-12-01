/** On IPFS. Its host is the CSP's `media-src` (`api/lib/site-headers.ts`). */
const IPFS = "https://ipfs.blossom.software/ipfs/";
/** 1080p WebM, 14 MB. */
const LARGE = `${IPFS}bafybeia4e22smdnjxaspzd2i6ef6p4dv5yx7eq6i6yz6b2fkibyloj3pee`;
/** 720p MP4, 5 MB: phones, and browsers without WebM. */
const SMALL = `${IPFS}bafybeidsxxaxcmweah6sghw4nioao3erqc7qzqmaluwvzvzuoo54dappci`;

/** The explainer video of the vote and its backers, above the round box. Only its poster
 * loads until it is played. The browser takes the first source it can play. */
export default function VoteVideo() {
  return (
    <video
      controls
      playsInline
      preload="none"
      poster="/video/blossom-backers.webp"
      aria-label="How a donation changes the vote"
      className="block aspect-video w-full rounded-2xl border border-white/[.09] bg-black/40"
    >
      <source media="(max-width: 767.98px)" src={SMALL} type="video/mp4" />
      <source src={LARGE} type="video/webm" />
      <source src={SMALL} type="video/mp4" />
    </video>
  );
}
