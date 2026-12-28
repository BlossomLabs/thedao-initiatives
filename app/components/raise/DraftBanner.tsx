import { TriangleAlert } from "lucide-react";

/** Over a raise waiting for approval: what is still open, in its own words, if it says. */
export default function DraftBanner({ text }: { text: string }) {
  return (
    <div className="review-banner" role="note" aria-label="In review">
      <TriangleAlert aria-hidden="true" className="review-banner-icon" />
      <div>
        <strong className="text-[#ffe9b8]">In review. Not approved yet.</strong>
        {text && <p>{text}</p>}
      </div>
    </div>
  );
}
