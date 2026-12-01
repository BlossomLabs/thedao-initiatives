import VideoPlayer from "~/components/ui/VideoPlayer";

const VIDEOS = [
  // 14 MB
  { label: "1080p WEBM", cid: "bafybeia4e22smdnjxaspzd2i6ef6p4dv5yx7eq6i6yz6b2fkibyloj3pee" },
  // 5 MB
  { label: "720p MP4", cid: "bafybeidsxxaxcmweah6sghw4nioao3erqc7qzqmaluwvzvzuoo54dappci" },
];

/** The explainer video of the vote and its backers, above the round box. */
export default function VoteVideo() {
  return (
    <VideoPlayer
      videos={VIDEOS}
      poster="/video/blossom-backers.webp"
      label="How a donation changes the vote"
    />
  );
}
